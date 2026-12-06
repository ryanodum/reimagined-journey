import { randomUUID, createHash, createHmac } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { authorize, authorizeNamed, type TrustedPolicyContext } from '../../policy/src/index.ts';
import {
  bookRail,
  BookError,
  type BookObject,
  type DirectoryEntry,
  type ObjectKind,
  type RemoteAck,
  type RemotePosting,
  type RemoteAccounts,
} from '../../connectors/src/accounting.ts';
import {
  allow,
  authorizerPolicy,
  connected,
  connectorDecision,
  getConn,
  readyRail,
  uuid,
  workspace,
  workspaceTarget,
  fail,
  type Conn,
  AccountingError,
} from './accounting-access.ts';
type Item = {
  id: string;
  kind: ObjectKind;
  local: string;
  sequence: string;
  version: string;
  attempts: number;
};
const itemsFields =
  'id,entity_type AS kind,local_id AS local,sequence::text,local_version AS version,attempt_count AS attempts';
function source(p: TrustedPolicyContext, kind: ObjectKind, id: string) {
  const target = { id, tenantId: p.account.id },
    req = { operation: 'read' as const, surface: 'api' as const, target };
  if (kind === 'customer') return allow(authorize(p, { ...req, featureId: 'OPS001' }));
  if (kind === 'invoice')
    return allow(authorizeNamed(p, 'accountingInvoiceSource', { ...req, featureId: 'OPS001' }));
  if (kind === 'item')
    return allow(
      authorizeNamed(p, 'accountingItemSource', { ...req, featureId: 'OPS124', target: workspaceTarget(p) }),
    );
  return allow(authorize(p, { ...req, featureId: 'FIN-072', target: workspaceTarget(p) }));
}
const visible = (x: unknown): string =>
  typeof x === 'string' && x.trim().length
    ? x.trim()
    : fail('INVALID_INPUT', 'A nonempty account mapping is required.');
export async function accountingDashboard(db: PoolClient, p: TrustedPolicyContext) {
  workspace(p);
  const t = p.account.id;
  const links = (
    await db.query(
      `SELECT c.id,c.provider,c.account_ref AS account,c.profile,c.legacy_migrated_at AS "legacyMigratedAt",c.country,c.sync_on AS "syncOn",c.credential_ref='simulator:books' AS simulation,c.remote_settings AS config,c.initial_import_at IS NOT NULL AS imported,c.payroll_enabled AS payroll
 FROM accounting_connections c WHERE c.tenant_id=$1 AND c.active AND c.authorized_by IS NOT NULL ORDER BY provider`,
      [t],
    )
  ).rows;
  const queue = (
    await db.query(
      `SELECT s.id,s.connection_id AS "connectionId",s.entity_type AS kind,s.local_id AS "localId",s.state,s.external_ref AS "externalId",s.error_code AS code,s.message,s.updated_at AS updated,s.attempt_count AS attempts FROM accounting_sync_items s JOIN accounting_connections c ON(c.tenant_id,c.id)=(s.tenant_id,s.connection_id) WHERE s.tenant_id=$1 AND c.active AND c.authorized_by IS NOT NULL ORDER BY s.sequence DESC LIMIT 250`,
      [t],
    )
  ).rows;
  const candidates = (
    await db.query(
      `SELECT id,connection_id AS "connectionId",kind,external_ref AS remote,data->>'name' AS name,candidate_ids AS matches FROM accounting_import_candidates i WHERE tenant_id=$1 AND resolved_at IS NULL ORDER BY kind,data->>'name'`,
      [t],
    )
  ).rows;
  return { connections: links, queue, candidates };
}
export async function configureBooks(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    connectionId: string;
    syncOn: string;
    accounts: { name: string; reference: string }[];
    payrollEnabled?: boolean;
  },
) {
  workspace(p, true);
  const c = await getConn(db, p.account.id, i.connectionId),
    t = c.tenant;
  if (
    !['creation', 'sent'].includes(i.syncOn) ||
    (c.provider === 'xero' && (i.syncOn !== 'creation' || i.payrollEnabled))
  )
    fail('INVALID_INPUT', 'Choose a supported accounting trigger.');
  const config = { ...c.config };
  for (const m of i.accounts) {
    if (
      ![
        'revenue',
        'serviceItem',
        'receivable',
        'clearing',
        'bank',
        'fees',
        'tips',
        'deposit',
        'taxCode',
        'loan',
      ].includes(m.name) ||
      m.reference.length > 100
    )
      fail('INVALID_INPUT', 'Invalid account mapping.');
    config[m.name as keyof RemoteAccounts] = visible(m.reference);
  }
  await db.query(
    'UPDATE accounting_connections SET sync_on=$3,remote_settings=$4,payroll_enabled=$5 WHERE tenant_id=$1 AND id=$2',
    [t, c.id, i.syncOn, config, i.payrollEnabled ?? false],
  );
  return true;
}
async function mapObject(db: PoolClient, c: Conn, kind: string, id: string) {
  return (
    await db.query<RemoteAck & { sequence: string }>(
      'SELECT external_id AS id,external_version AS version,last_sequence::text AS sequence FROM accounting_mappings WHERE tenant_id=$1 AND connection_id=$2 AND entity_type=$3 AND local_id=$4',
      [c.tenant, c.id, kind, id],
    )
  ).rows[0];
}
async function mapped(db: PoolClient, c: Conn, kind: string, id: string, ack: RemoteAck, seq: string) {
  await db.query(
    `INSERT INTO accounting_mappings(tenant_id,connection_id,entity_type,local_id,external_id,external_version,last_synced_at,last_sequence) VALUES($1,$2,$3,$4,$5,$6,now(),$7)
 ON CONFLICT(tenant_id,connection_id,entity_type,local_id) DO UPDATE SET external_id=excluded.external_id,external_version=excluded.external_version,last_synced_at=now(),last_sequence=excluded.last_sequence WHERE accounting_mappings.last_sequence<=excluded.last_sequence`,
    [c.tenant, c.id, kind, id, ack.id, ack.version, seq],
  );
}
export async function importDirectory(db: PoolClient, p: TrustedPolicyContext, id: string) {
  const c = await getConn(db, p.account.id, id);
  workspace(p, true);
  if (c.provider !== 'qbo') fail('INVALID_INPUT', 'Xero does not support initial import.');
  const ctx = connected({ ...p, transaction: db }, c);
  connectorDecision(ctx, 'FIN-082', 'write', source(ctx, 'item', c.id));
  if (c.imported) return { count: 0, alreadyImported: true };
  const rail = bookRail(c.credential === 'simulator:books'),
    auth = await readyRail(db, c);
  let count = 0;
  for (const kind of ['customer', 'item'] as const) {
    for (const row of await rail.directory(db, auth, kind)) {
      const list =
        kind === 'customer'
          ? 'SELECT id FROM clients WHERE tenant_id=$1 AND merged_into IS NULL AND lower(btrim(display_name))=lower(btrim($2))'
          : 'SELECT id FROM catalog_items WHERE tenant_id=$1 AND archived_at IS NULL AND lower(btrim(name))=lower(btrim($2))';
      const matches = (await db.query(list, [c.tenant, row.name])).rows.map((x) => x.id);
      for (const match of matches) source(ctx, kind, match);
      await db.query(
        'INSERT INTO accounting_import_candidates(tenant_id,connection_id,kind,external_ref,data,candidate_ids) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
        [c.tenant, c.id, kind, row.id, row, matches],
      );
      count++;
    }
  }
  await db.query('UPDATE accounting_connections SET initial_import_at=now() WHERE tenant_id=$1 AND id=$2', [
    c.tenant,
    c.id,
  ]);
  return { count, alreadyImported: false };
}
export async function resolveImport(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { candidateId: string; localId?: string | null },
) {
  workspace(p, true);
  const row = (
    await db.query('SELECT * FROM accounting_import_candidates WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
      p.account.id,
      uuid(i.candidateId),
    ])
  ).rows[0];
  if (!row) fail('NOT_FOUND', 'Directory candidate unavailable.');
  const c = await getConn(db, p.account.id, row.connection_id),
    r = row.data as DirectoryEntry,
    ctx = connected({ ...p, transaction: db }, c);
  connectorDecision(ctx, 'FIN-082', 'write', source(ctx, 'item', c.id));
  if (row.local_id) {
    if (i.localId && i.localId !== row.local_id)
      fail('CONFLICT', 'The candidate already has a different mapping.');
    return row.local_id as string;
  }
  let local = i.localId ? uuid(i.localId) : null;
  if (local) source(ctx, r.kind, local);
  if (local && !row.candidate_ids.includes(local)) fail('INVALID_INPUT', 'Select a matching local record.');
  if (!local && row.candidate_ids.length) fail('CONFLICT', 'Resolve the existing match before importing.');
  if (!local) {
    local = randomUUID();
    if (r.kind === 'customer') {
      allow(
        authorizeNamed(ctx, 'createClient', {
          featureId: 'OPS001',
          operation: 'write',
          surface: 'api',
          target: { id: local, tenantId: c.tenant, ownerId: p.principal.memberId },
        }),
      );
      await db.query(
        "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'company',$3,$4)",
        [c.tenant, local, r.name, p.principal.memberId],
      );
      if (r.email) {
        const contact = (
          await db.query(
            'INSERT INTO contacts(tenant_id,client_id,display_name) VALUES($1,$2,$3) RETURNING id',
            [c.tenant, local, r.name],
          )
        ).rows[0].id;
        await db.query(
          "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
          [c.tenant, contact, r.email.toLowerCase()],
        );
      }
    } else {
      await db.query(
        "INSERT INTO catalog_items(tenant_id,id,kind,name,currency,unit_cost_minor,unit_price_minor) SELECT id,$2,'service',$3,currency,0,$4 FROM tenants WHERE id=$1",
        [c.tenant, local, r.name, r.priceMinor],
      );
    }
  }
  await mapped(db, c, r.kind, local, { id: r.id, version: r.version }, '0');
  await db.query(
    'UPDATE accounting_import_candidates SET local_id=$3,resolved_at=now() WHERE tenant_id=$1 AND id=$2',
    [c.tenant, i.candidateId, local],
  );
  return local;
}
export async function backfill(db: PoolClient, p: TrustedPolicyContext, id: string, from: string) {
  workspace(p, true);
  const c = await getConn(db, p.account.id, id);
  if (c.provider !== 'qbo') fail('INVALID_INPUT', 'Xero does not support historical backfill.');
  if (!/^\d{4}-\d\d-\d\d$/.test(from)) fail('INVALID_INPUT', 'Enter an ISO start date.');
  const ctx = connected({ ...p, transaction: db }, c);
  connectorDecision(ctx, 'FIN-084', 'write', source(ctx, 'item', c.id));
  const inserted = await db.query(
    `INSERT INTO accounting_sync_items(tenant_id,connection_id,entity_type,local_id,local_version,direction,state,reason)
 SELECT $1,$2,kind,id,version,'outbound','queued','backfill' FROM (
 SELECT 'invoice' kind,id,COALESCE(issue_entry_id::text,revision::text) version FROM invoices WHERE tenant_id=$1 AND issued_on>=$3 AND state IN('issued','paid')
 UNION ALL SELECT 'payment',id,posted_entry_id::text FROM payments WHERE tenant_id=$1 AND received_at>=$3::date
 UNION ALL SELECT 'payout',id,entry_id::text FROM payouts WHERE tenant_id=$1 AND arrival_on>=$3 AND state='paid' AND entry_id IS NOT NULL
 UNION ALL SELECT 'refund',id,entry_id::text FROM refunds WHERE tenant_id=$1 AND requested_at>=$3::date AND state='settled' AND entry_id IS NOT NULL) objects
 ON CONFLICT DO NOTHING`,
    [c.tenant, c.id, from],
  );
  await db.query(
    'UPDATE accounting_connections SET historical_from=least(COALESCE(historical_from,$3),$3::date) WHERE tenant_id=$1 AND id=$2',
    [c.tenant, c.id, from],
  );
  return inserted.rowCount ?? 0;
}
export async function retrySync(db: PoolClient, p: TrustedPolicyContext, id: string) {
  workspace(p, true);
  const t = p.account.id,
    r = (
      await db.query(
        'SELECT connection_id,state,error_code FROM accounting_sync_items WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [t, uuid(id)],
      )
    ).rows[0];
  if (!r) fail('NOT_FOUND', 'Sync item unavailable.');
  await getConn(db, t, r.connection_id);
  if (r.error_code === 'legacy_refund_review')
    fail('CONFLICT', 'Reconcile this pre-upgrade refund directly in Xero. Its earlier remote writes cannot be identified safely.');
  if (!['dead_letter', 'retry', 'manual', 'queued'].includes(r.state)) return false;
  await db.query(
    "UPDATE accounting_sync_items SET state='queued',retry_at=NULL,error_code=NULL,message=NULL WHERE tenant_id=$1 AND id=$2",
    [t, id],
  );
  return true;
}
export async function simExternal(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    connectionId: string;
    kind: 'customer' | 'item';
    externalId: string;
    name: string;
    priceMinor?: string;
    validationError?: string | null;
  },
) {
  workspace(p, true);
  const c = await getConn(db, p.account.id, i.connectionId);
  if (c.credential !== 'simulator:books' || process.env.NODE_ENV === 'production')
    fail('FORBIDDEN', 'Simulator controls are unavailable.');
  if (
    !['customer', 'item'].includes(i.kind) ||
    !i.externalId.trim() ||
    i.externalId.length > 100 ||
    !i.name.trim() ||
    i.name.length > 180
  )
    fail('INVALID_INPUT', 'Invalid external directory entry.');
  await db.query(
    `INSERT INTO accounting_sim_objects(tenant_id,connection_id,entity,external_ref,data,fail_next) VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT(tenant_id,connection_id,entity,external_ref) DO UPDATE SET data=excluded.data,fail_next=excluded.fail_next,remote_version=accounting_sim_objects.remote_version+1`,
    [
      c.tenant,
      c.id,
      i.kind,
      i.externalId,
      { title: i.name, priceMinor: i.priceMinor ?? '0' },
      i.validationError?.slice(0, 200) || null,
    ],
  );
  return true;
}
export async function remoteObjects(db: PoolClient, p: TrustedPolicyContext, id: string) {
  workspace(p);
  const c = await getConn(db, p.account.id, id);
  if (c.credential !== 'simulator:books' || process.env.NODE_ENV === 'production')
    fail('FORBIDDEN', 'Local remote book inspect is unavailable.');
  return (
    await db.query(
      'SELECT entity AS kind,external_ref AS id,data,remote_version AS version FROM accounting_sim_objects WHERE tenant_id=$1 AND connection_id=$2 ORDER BY entity,external_ref',
      [c.tenant, c.id],
    )
  ).rows;
}
async function row(db: PoolClient, sql: string, t: string, id: string) {
  const r = (await db.query(sql, [t, id])).rows[0];
  if (!r) throw new BookError('validation', 'The local accounting source is unavailable.');
  return r;
}
const base = (kind: ObjectKind, id: string, title: string, currency: string, day: string): BookObject => ({
  kind,
  id,
  title,
  currency,
  day,
});
async function buildDocs(
  db: PoolClient,
  c: Conn,
  j: Item,
  ensure: (kind: 'customer' | 'invoice', id: string) => Promise<string>,
): Promise<{ docs: BookObject[]; warnings: string[] }> {
  const t = c.tenant,
    id = j.local,
    warnings: string[] = [],
    docs: BookObject[] = [];
  if (j.kind === 'customer') {
    const r = await row(
      db,
      `SELECT c.display_name,t.currency, to_char(current_date,'YYYY-MM-DD') AS day,(SELECT cm.normalized_value FROM contacts ct JOIN contact_methods cm ON(cm.tenant_id,cm.contact_id)=(ct.tenant_id,ct.id) WHERE ct.tenant_id=c.tenant_id AND ct.client_id=c.id AND cm.kind='email' ORDER BY cm.is_primary DESC,cm.id LIMIT 1) email FROM clients c JOIN tenants t ON t.id=c.tenant_id WHERE c.tenant_id=$1 AND c.id=$2 AND c.merged_into IS NULL`,
      t,
      id,
    );
    docs.push({ ...base(j.kind, id, r.display_name, r.currency, r.day), email: r.email ?? undefined });
  } else if (j.kind === 'item') {
    const r = await row(
      db,
      "SELECT name,kind,currency,unit_price_minor::text price,to_char(current_date,'YYYY-MM-DD') AS day FROM catalog_items WHERE tenant_id=$1 AND id=$2 AND archived_at IS NULL",
      t,
      id,
    );
    docs.push({ ...base(j.kind, id, r.name, r.currency, r.day), priceMinor: r.price, catalogType: r.kind });
  } else if (j.kind === 'invoice') {
    const r = await row(
      db,
      "SELECT *,to_char(issued_on,'YYYY-MM-DD') AS day,to_char(due_on,'YYYY-MM-DD') due FROM invoices WHERE tenant_id=$1 AND id=$2 AND issue_entry_id IS NOT NULL AND state IN('issued','paid','written_off','void')",
      t,
      id,
    );
    if (j.version.startsWith('void/')) {
      if (r.state !== 'void') throw new BookError('manual','The queued void differs from the current invoice.');
      docs.push({...base('invoice',id,r.number,r.currency,r.day), lifecycle:'void',totalMinor:'0'});
      return {docs,warnings};
    }
    const lines = (
      await db.query(
        'SELECT description,quantity::text,unit_price_minor::text AS "unitMinor",net_minor::text AS "amountMinor",taxable FROM invoice_lines WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY sequence',
        [t, id],
      )
    ).rows;
    if (!lines.length) throw new BookError('validation', 'Invoice has no accounting detail.');
    docs.push({
      ...base(j.kind, id, r.number, r.currency, r.day),
      customer: await ensure('customer', r.client_id),
      dueDay: r.due ?? r.day,
      discountMinor: r.discount_minor,
      taxMinor: r.tax_minor,
      totalMinor: r.total_minor,
      lines: lines as BookObject['lines'],
    });
  } else if (j.kind === 'payment') {
    const r = await row(
      db,
      `SELECT p.*,to_char(j.effective_on,'YYYY-MM-DD') AS day,
    EXISTS(SELECT FROM client_credits cc WHERE cc.tenant_id=p.tenant_id AND cc.payment_id=p.id AND kind='deposit') deposit
    FROM payments p JOIN journal_entries j ON(j.tenant_id,j.id)=(p.tenant_id,p.posted_entry_id) WHERE p.tenant_id=$1 AND p.id=$2`,
      t,
      id,
    );
    const customer = await ensure('customer', r.client_id);
    const allocations = (
      await db.query(
        'SELECT id,invoice_id,amount_minor::text amount FROM payment_allocations WHERE tenant_id=$1 AND payment_id=$2 ORDER BY id',
        [t, id],
      )
    ).rows;
    if (r.deposit) {
      if (c.provider === 'qbo')
        docs.push({
          ...base('deposit', id, 'Customer deposit', r.currency, r.day),
          customer,
          principalMinor: r.principal_minor,
          postings: [
            { account: 'clearing', amountMinor: r.principal_minor },
            { account: 'deposit', amountMinor: '-' + r.principal_minor },
          ],
        });
      else warnings.push('Apply the customer deposit through Xero prepayment reconciliation.');
    } else {
      for (const a of allocations)
        docs.push({
          ...base(
            'payment',
            allocations.length === 1 ? id : a.id,
            'Payment ' + id.slice(0, 8),
            r.currency,
            r.day,
          ),
          invoice: await ensure('invoice', a.invoice_id),
          customer,
          principalMinor: a.amount,
        });
      if (allocations.reduce((s, a) => s + BigInt(a.amount), 0n) < BigInt(r.principal_minor))
        warnings.push('Unallocated overpayment needs manual reconciliation.');
    }
    if (BigInt(r.tip_minor) > 0n) {
      if (c.provider === 'xero')
        warnings.push('Tip ' + r.tip_minor + ' minor units requires manual reconciliation in Xero.');
      else
        docs.push({
          ...base('tip', id, 'Customer tip', r.currency, r.day),
          customer,
          tipMinor: r.tip_minor,
          postings: [
            { account: 'clearing', amountMinor: r.tip_minor },
            { account: 'tips', amountMinor: '-' + r.tip_minor },
          ],
        });
    }
  } else if (j.kind === 'refund') {
    const r = await row(
      db,
      `SELECT r.*,p.client_id,p.currency,to_char(j.effective_on,'YYYY-MM-DD') AS day FROM refunds r JOIN journal_entries j ON(j.tenant_id,j.id)=(r.tenant_id,r.entry_id) JOIN payments p ON(p.tenant_id,p.id)=(r.tenant_id,r.payment_id) WHERE r.tenant_id=$1 AND r.id=$2 AND r.state='settled'`,
      t,
      id,
    );
    const postings: RemotePosting[] = [];
    if (BigInt(r.principal_minor) > 0n)
      postings.push({ account: r.credit_id ? 'deposit' : 'receivable', amountMinor: r.principal_minor });
    if (BigInt(r.tip_minor) > 0n) postings.push({ account: 'tips', amountMinor: r.tip_minor });
    postings.push({
      account: 'clearing',
      amountMinor: String(-(BigInt(r.principal_minor) + BigInt(r.tip_minor))),
    });
    if (c.provider === 'xero' && BigInt(r.tip_minor) > 0n)
      warnings.push('Refunded tip requires manual reconciliation.');
    if (BigInt(r.principal_minor) > 0n || c.provider === 'qbo')
      docs.push({
        ...base('refund', id, 'Refund ' + id.slice(0, 8), r.currency, r.day),
        customer: await ensure('customer', r.client_id),
        principalMinor: r.principal_minor,
        tipMinor: r.tip_minor,
        postings,
      });
  } else if (j.kind === 'fee' || j.kind === 'payout') {
    const fee = j.kind === 'fee',
      r = await row(
        db,
        fee
          ? "SELECT f.amount_minor::text amount,f.currency,to_char(j.effective_on,'YYYY-MM-DD') AS day FROM processor_fees f JOIN journal_entries j ON(j.tenant_id,j.id)=(f.tenant_id,f.entry_id) WHERE f.tenant_id=$1 AND f.id=$2"
          : "SELECT p.net_minor::text amount,p.currency,to_char(j.effective_on,'YYYY-MM-DD') AS day FROM payouts p JOIN journal_entries j ON(j.tenant_id,j.id)=(p.tenant_id,p.entry_id) WHERE p.tenant_id=$1 AND p.id=$2 AND p.state='paid'",
        t,
        id,
      );
    if (c.provider === 'xero') warnings.push('Match the ' + j.kind + ' in Xero bank reconciliation.');
    else
      docs.push({
        ...base(j.kind, id, fee ? 'Processing fee' : 'Processor payout', r.currency, r.day),
        totalMinor: r.amount,
        postings: [
          { account: fee ? 'fees' : 'bank', amountMinor: r.amount },
          { account: 'clearing', amountMinor: String(-BigInt(r.amount)) },
        ],
      });
  } else if (j.kind === 'repayment') {
    const r = await row(
      db,
      `SELECT f.principal_minor,f.fee_minor,o.currency,to_char(j.effective_on,'YYYY-MM-DD') AS day FROM funding_repayments f JOIN funding_offers o ON(o.tenant_id,o.id)=(f.tenant_id,f.offer_id) JOIN journal_entries j ON(j.tenant_id,j.id)=(f.tenant_id,f.entry_id) WHERE f.tenant_id=$1 AND f.id=$2 AND j.posted`,
      t,
      id,
    );
    const total = BigInt(r.principal_minor) + BigInt(r.fee_minor);
    if (c.provider === 'xero') warnings.push('Match the Capital repayment in Xero bank reconciliation.');
    else
      docs.push({
        ...base('repayment', id, 'Capital repayment', r.currency, r.day),
        totalMinor: String(total),
        postings: [
          { account: 'loan', amountMinor: r.principal_minor },
          { account: 'fees', amountMinor: r.fee_minor },
          { account: 'clearing', amountMinor: String(-total) },
        ].filter((x) => BigInt(x.amountMinor) !== 0n) as RemotePosting[],
      });
  } else if (j.kind === 'deposit_application') {
    const r = (await db.query(
      `SELECT ca.*,j.id AS journal,to_char(j.effective_on,'YYYY-MM-DD') AS day
       FROM credit_applications ca JOIN journal_entries j ON j.tenant_id=ca.tenant_id
       AND j.id IN(ca.entry_id,ca.release_entry_id) AND j.posted
       WHERE ca.tenant_id=$1 AND ca.id=$2 AND j.id::text=$3`,[t,id,j.version]
    )).rows[0];
    if (!r) throw new BookError('manual','The queued deposit change does not identify a posted journal.');
    const release = r.journal === r.release_entry_id;
    const n = release ? -BigInt(r.amount_minor) : BigInt(r.amount_minor);
    if (c.provider === 'xero') warnings.push('Reconcile the applied prepayment in Xero.');
    else
      docs.push({
        ...base(j.kind, r.journal, release ? 'Released deposit' : 'Applied deposit', r.currency, r.day),
        customer: await ensure('customer', r.client_id),
        principalMinor: n.toString(),
        postings: [
          { account: 'deposit', amountMinor: String(n) },
          { account: 'receivable', amountMinor: String(-n) },
        ],
      });
  }
  return { docs, warnings };
}
export async function drainAccounting(pool: Pool, tenant: string): Promise<boolean> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const job = (
      await db.query<Item & { connection_id: string }>(
        `SELECT ${itemsFields},connection_id FROM accounting_sync_items s WHERE tenant_id=$1 AND direction='outbound' AND state IN('queued','retry')
   AND coalesce(retry_at,'-infinity')<=now() AND EXISTS(SELECT FROM accounting_connections c WHERE (c.tenant_id,c.id)=(s.tenant_id,s.connection_id) AND c.active AND c.authorized_by IS NOT NULL)
   ORDER BY sequence FOR UPDATE SKIP LOCKED LIMIT 1`,
        [tenant],
      )
    ).rows[0];
    if (!job) {
      await db.query('COMMIT');
      return false;
    }
    // Serialize writes to the same remote organization. Provider idempotency keys survive a lost acknowledgment or database rollback.
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [job.connection_id]);
    const c = await getConn(db, tenant, job.connection_id);
    try {
      const processor = !!(
        await db.query('SELECT FROM payment_gateways WHERE tenant_id=$1 AND enabled', [tenant])
      ).rowCount;
      const p = connected(await authorizerPolicy(db, c), c, processor),
        auth = await readyRail(db, c),
        rail = bookRail(c.credential === 'simulator:books');
      async function publish(item: Item) {
        const primary = source(p, item.kind, item.local),
          feature = c.provider === 'xero' ? 'FIN-089' : c.profile === 'legacy' ? 'FIN-087' : 'FIN-083';
        connectorDecision(p, feature, 'write', primary, item.id);
        const mappedAlready = await mapObject(db, c, item.kind, item.local);
        if (mappedAlready && BigInt(mappedAlready.sequence) > BigInt(item.sequence))
          return { remote: mappedAlready.id, warnings: ['Superseded by a later local revision.'] };
        const prerequisite = async (kind: 'customer' | 'invoice', id: string): Promise<string> => {
          source(p, kind, id);
          const prev = await mapObject(db, c, kind, id);
          if (prev) return prev.id;
          if (kind === 'invoice' && c.provider === 'xero') {
            const eligible = (
              await db.query(
                "SELECT FROM accounting_sync_items WHERE tenant_id=$1 AND connection_id=$2 AND entity_type='invoice' AND local_id=$3",
                [tenant, c.id, id],
              )
            ).rowCount;
            if (!eligible)
              throw new BookError('manual', 'Historical Xero invoices require a manual payment match.');
          }
          const children = await buildDocs(db, c, { ...item, kind, local: id }, prerequisite),
            doc = children.docs[0];
          if (!doc) throw new BookError('validation', 'Missing accounting dependency.');
          const ack = await rail.send(db, auth, doc, c.config, 'd-' + id);
          await mapped(db, c, kind, id, ack, '0');
          return ack.id;
        };
        const { docs, warnings } = await buildDocs(db, c, item, prerequisite);
        let remote: string | null = null;
        for (const doc of docs) {
          const prev = await mapObject(db, c, doc.kind, doc.id),
            key = createHash('sha256')
              .update(item.id + '/' + doc.kind + '/' + doc.id)
              .digest('hex')
              .slice(0, 48);
          if (doc.lifecycle==='void' && !prev) {
            const pending = (await db.query(
              `SELECT FROM accounting_sync_items WHERE tenant_id=$1 AND connection_id=$2 AND entity_type='invoice' AND local_id=$3
               AND direction='outbound' AND local_version NOT LIKE 'void/%' AND state IN('queued','retry')`,[tenant,c.id,doc.id]
            )).rowCount;
            throw new BookError(pending ? 'temporary' : 'manual',pending ? 'Waiting for the original invoice export.' : 'Reconcile the unmapped provider invoice before voiding.');
          }
          const ack = await rail.send(db, auth, doc, c.config, key, prev);
          await mapped(db, c, doc.kind, doc.id, ack, item.sequence);
          remote ??= ack.id;
        }
        return { remote, warnings };
      }
      const result = await publish(job);
      await db.query(
        `UPDATE accounting_sync_items SET state=$3,external_ref=$4,message=$5,error_code=NULL,attempt_count=attempt_count+1,completed_at=now(),updated_at=now() WHERE tenant_id=$1 AND id=$2`,
        [
          tenant,
          job.id,
          result.warnings.length ? (result.remote ? 'warning' : 'manual') : 'sent',
          result.remote,
          result.warnings.join(' ') || null,
        ],
      );
    } catch (e) {
      if (!(e instanceof BookError) && !(e instanceof AccountingError)) throw e;
      const temporary = e instanceof BookError && e.code === 'temporary' && job.attempts < 7;
      await db.query(
        `UPDATE accounting_sync_items SET state=$3,error_code=$4,message=$5,attempt_count=attempt_count+1,retry_at=CASE WHEN $3='retry' THEN now()+make_interval(secs=>least(3600,5*power(2,attempt_count)::int)) END,updated_at=now() WHERE tenant_id=$1 AND id=$2`,
        [
          tenant,
          job.id,
          temporary ? 'retry' : e.code === 'manual' || job.version.startsWith('void/') ? 'manual' : 'dead_letter',
          e.code,
          e.message.slice(0, 240),
        ],
      );
    }
    await db.query('COMMIT');
    return true;
  } catch (e) {
    try {
      await db.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw e;
  } finally {
    db.release(discard);
  }
}
export async function syncCallback(db: PoolClient, c: Conn, ref: string, itemId: string, sequence: string) {
  const item = (
    await db.query(
      'SELECT s.sequence::text,s.external_ref,s.state,COALESCE(m.last_sequence,0)::text AS latest FROM accounting_sync_items s LEFT JOIN accounting_mappings m ON(m.tenant_id,m.connection_id,m.entity_type,m.local_id)=(s.tenant_id,s.connection_id,s.entity_type,s.local_id) WHERE s.tenant_id=$1 AND s.connection_id=$2 AND s.id=$3',
      [c.tenant, c.id, uuid(itemId)],
    )
  ).rows[0];
  // Provider edits are informational. Even a valid acknowledgment cannot rewrite CRM or move a newer delivery backward.
  const current =
    !!item &&
    item.sequence === sequence &&
    BigInt(sequence) >= BigInt(item.latest) &&
    ['sent', 'warning'].includes(item.state);
  const receipt = await db.query<{applied:boolean}>(
    "INSERT INTO accounting_callbacks(tenant_id,connection_id,event_ref,event_kind,applied) VALUES($1,$2,$3,'outbound_acknowledgment',$4) ON CONFLICT DO NOTHING RETURNING applied",
    [c.tenant, c.id, ref, current],
  );
  if (receipt.rows[0]) return receipt.rows[0].applied;
  // A duplicate can arrive after a later export advanced the mapping. Return
  // the immutable decision previously made for this provider event.
  return (await db.query<{applied:boolean}>(
    'SELECT applied FROM accounting_callbacks WHERE tenant_id=$1 AND connection_id=$2 AND event_ref=$3',
    [c.tenant,c.id,ref],
  )).rows[0]!.applied;
}

/** Deliver simulator acknowledgments across the same signed HTTP boundary used by the external books. */
export async function drainBookCallback(
  pool: Pool,
  t: string,
  origin: string,
  transport: typeof fetch = fetch,
) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const next = (
      await db.query(
        `SELECT j.id,j.sequence::text,c.id AS connection,c.callback_key
   FROM accounting_sync_items j JOIN accounting_connections c ON(c.tenant_id,c.id)=(j.tenant_id,j.connection_id)
   WHERE j.tenant_id=$1 AND c.active AND c.credential_ref='simulator:books' AND j.state IN('sent','warning') AND j.external_ref IS NOT NULL
   AND NOT EXISTS(SELECT FROM accounting_callbacks a WHERE a.tenant_id=j.tenant_id AND a.connection_id=j.connection_id AND a.event_ref='sim-'||j.id::text)
   ORDER BY j.sequence LIMIT 1`,
        [t],
      )
    ).rows[0];
    if (!next) {
      await db.query('COMMIT');
      return false;
    }
    const lease = (
      await db.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired', [
        'books/ack/' + next.id,
      ])
    ).rows[0].acquired;
    if (!lease) {
      await db.query('ROLLBACK');
      return false;
    }
    const body = JSON.stringify({ eventId: 'sim-' + next.id, itemId: next.id, sequence: next.sequence });
    const r = await transport(new URL('/v1/accounting/' + t + '/' + next.connection + '/webhook', origin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fsm-books-signature': createHmac('sha256', next.callback_key).update(body).digest('base64'),
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error('Accounting callback was not accepted.');
    await db.query('COMMIT');
    return true;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}

export async function providerStatus(db: PoolClient, p: TrustedPolicyContext, provider: 'qbo' | 'xero') {
  const t = p.account.id,
    linked = (
      await db.query(
        'SELECT id FROM accounting_connections WHERE tenant_id=$1 AND provider=$2 AND active AND authorized_by IS NOT NULL',
        [t, provider],
      )
    ).rows[0];
  if (!linked) fail('NOT_FOUND', 'Connected accounting organization unavailable.');
  const c = await getConn(db, t, linked.id),
    processor = !!(await db.query('SELECT FROM payment_gateways WHERE tenant_id=$1 AND enabled', [t]))
      .rowCount;
  const ctx = connected(p, c, processor);
  connectorDecision(
    ctx,
    provider === 'qbo' ? 'FIN-085' : 'FIN-089',
    'read',
    source(ctx, provider === 'qbo' ? 'payment' : 'item', c.id),
  );
  const view = await accountingDashboard(db, p);
  return {
    ...view,
    connections: view.connections.filter((r) => r.id === c.id),
    queue: view.queue.filter((r) => r.connectionId === c.id),
    candidates: view.candidates.filter((r) => r.connectionId === c.id),
  };
}

export async function migrateLegacyQuickBooks(db: PoolClient, p: TrustedPolicyContext, id: string) {
  workspace(p, true);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [uuid(id)]);
  const c = await getConn(db, p.account.id, id);
  const stored = (await db.query(
    'SELECT country,legacy_migrated_at FROM accounting_connections WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
    [c.tenant, c.id]
  )).rows[0];
  if (stored.legacy_migrated_at) return true;
  if (c.provider !== 'qbo' || c.profile !== 'legacy')
    fail('CONFLICT', 'Select an existing legacy QuickBooks connection.');
  const ctx = connected(p, c);
  connectorDecision(ctx, 'FIN-087', 'write', source(ctx, 'item', c.id));
  if (![p.account.country, stored.country].every(country => ['US', 'CA'].includes(country)))
    fail('CONFLICT', 'Current QuickBooks sync is available in the United States and Canada.');
  // Older mappings may have no sequence watermark. Only previously acknowledged
  // work for the same remote object establishes a safe watermark for cutover.
  await db.query(
    `UPDATE accounting_mappings m SET last_sequence=done.sequence
     FROM (SELECT entity_type,local_id,external_ref,max(sequence) AS sequence FROM accounting_sync_items
       WHERE tenant_id=$1 AND connection_id=$2 AND direction='outbound' AND state IN ('sent','warning')
       GROUP BY entity_type,local_id,external_ref) done
     WHERE m.tenant_id=$1 AND m.connection_id=$2 AND (m.entity_type,m.local_id,m.external_id) =
       (done.entity_type,done.local_id,done.external_ref) AND m.last_sequence < done.sequence`, [c.tenant,c.id]
  );
  await db.query(
    "UPDATE accounting_connections SET profile='current',legacy_migrated_at=now(),legacy_migrated_by=$3 WHERE tenant_id=$1 AND id=$2",
    [c.tenant, c.id, p.principal.memberId]
  );
  return true;
}
