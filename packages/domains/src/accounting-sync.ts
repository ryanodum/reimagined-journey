import { providerSession, sessionTransaction } from './provider-session.ts';
import { isRecordedPaymentMethod } from '../../contracts/src/recorded-payments.ts';
import { randomUUID, createHash, createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { authorize, authorizeNamed, type TrustedPolicyContext } from '../../policy/src/index.ts';
import {
  bookRail,
  qboEnvironment,
  type BookConnection,
  injectSimulatedBookChange,
  BookError,
  type BookObject,
  type DirectoryEntry,
  type ObjectKind,
  type RemoteChange,
  type RemoteAck,
  type RemotePosting,
  type RemoteAccounts,
} from '../../connectors/src/accounting.ts';
import {
  allow,
  authorizerPolicy,
  connected,
  checkAuthorization,
  connectorDecision,
  getConn,
  readyRail,
  uuid,
  workspace,
  workspaceTarget,
  fail,
  type Conn,
  type AccountingTransaction,
  AccountingError,
} from './accounting-access.ts';
import { readInvoiceMoney } from './financial-invoices.ts';
import { WorkError } from './workforce-access.ts';
import { recordInvoicePayment } from './financial-payments.ts';
import { recurringTransaction } from './recurring-transaction.ts';
type Item = {
  id: string;
  kind: ObjectKind;
  local: string;
  sequence: string;
  version: string;
  attempts: number;
};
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
const qboInvoiceTaxWarning = `c.active AND c.authorized_by IS NOT NULL AND c.provider='qbo' AND m.entity_type='invoice'
  AND (m.synced_snapshot#>>'{invoiceEvidence,taxDiscrepancyMinor}' <> '0'
    OR m.synced_snapshot#>>'{invoiceEvidence,taxVerification}' = 'unverified')`;

// Identify what the user reviewed. Payment updates and provider sync tokens do not change a tax warning.
function taxWarningVersion(snapshot: 'm.synced_snapshot' | 'excluded.synced_snapshot') {
  return `jsonb_build_array(${snapshot}->>'currency', ${snapshot}->>'taxMinor',
    ${snapshot}#>>'{invoiceEvidence,taxDiscrepancyMinor}', ${snapshot}#>>'{invoiceEvidence,taxVerification}',
    (${snapshot}#>>'{invoiceEvidence,remoteTotalMinor}') IS NULL)::text`;
}

export async function accountingDashboard(db: PoolClient, p: TrustedPolicyContext) {
  workspace(p);
  const t = p.account.id;
  const links = (
    await db.query(
      `SELECT c.id,c.provider,c.account_ref AS account,c.profile,c.legacy_migrated_at AS "legacyMigratedAt",c.country,c.sync_direction AS "syncDirection",c.last_pull_cursor AS "lastPullCursor",c.last_pull_at AS "lastPullAt",c.sync_on AS "syncOn",c.credential_ref='simulator:books' AS simulation,c.remote_settings AS config,c.initial_import_at IS NOT NULL AS imported,c.payroll_enabled AS payroll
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
  const conflicts = (await db.query(`SELECT f.id,f.connection_id AS "connectionId",f.entity_type AS kind,f.external_ref AS "externalRef",
    f.conflict_reason AS reason,f.local_snapshot AS "localSnapshot",f.remote_snapshot AS "remoteSnapshot"
    FROM accounting_sync_conflicts f JOIN accounting_connections c ON(c.tenant_id,c.id)=(f.tenant_id,f.connection_id)
    WHERE f.tenant_id=$1 AND c.active AND f.state='open' ORDER BY f.created_at,f.id`,[t])).rows;
  const taxWarnings = (await db.query(`SELECT m.id AS "mappingId", ${taxWarningVersion('m.synced_snapshot')} AS "warningVersion",
    m.connection_id AS "connectionId",m.local_id AS "invoiceId",
    m.external_id AS "externalId",m.synced_snapshot->>'title' AS number,m.synced_snapshot->>'currency' AS currency,
    m.synced_snapshot->>'taxMinor' AS "localTaxMinor",m.synced_snapshot#>>'{invoiceEvidence,remoteTaxMinor}' AS "remoteTaxMinor",
    m.synced_snapshot#>>'{invoiceEvidence,remoteTotalMinor}' AS "remoteTotalMinor",
    m.synced_snapshot#>>'{invoiceEvidence,taxDiscrepancyMinor}' AS "taxDiscrepancyMinor",
    m.synced_snapshot#>>'{invoiceEvidence,taxVerification}' AS "taxVerification"
    FROM accounting_mappings m JOIN accounting_connections c ON (c.tenant_id,c.id)=(m.tenant_id,m.connection_id)
    WHERE m.tenant_id=$1 AND ${qboInvoiceTaxWarning} AND m.synced_snapshot->>'taxWarningDismissedAt' IS NULL
    ORDER BY m.last_synced_at DESC NULLS LAST, m.id LIMIT 50`, [t])).rows;
  const connections = links.map(c => {
    let environment: ReturnType<typeof qboEnvironment> | null = null;
    let environmentError: string | null = null;
    if (c.provider === 'qbo' && !c.simulation) {
      try {
        environment = qboEnvironment();
      } catch (error) {
        if (!(error instanceof BookError) || error.code !== 'validation') throw error;
        environmentError = error.message;
      }
    }
    return { ...c, environment, environmentError };
  });
  return { connections, queue, candidates, conflicts, taxWarnings };
}
export async function dismissAccountingTaxWarning(
  db: PoolClient, p: TrustedPolicyContext, input: { mappingId: string; warningVersion: string },
) {
  workspace(p, true);
  if (!p.principal.memberId || (p.principal.role !== 'owner' && p.principal.role !== 'admin'))
    fail('FORBIDDEN', 'Only an owner or administrator can dismiss tax warnings.');
  const result = await db.query(`UPDATE accounting_mappings AS m
    SET synced_snapshot = CASE WHEN m.synced_snapshot->>'taxWarningDismissedAt' IS NULL
      THEN m.synced_snapshot || jsonb_build_object('taxWarningDismissedAt', now(), 'taxWarningDismissedBy', $3::uuid)
      ELSE m.synced_snapshot END
    FROM accounting_connections c WHERE (c.tenant_id,c.id)=(m.tenant_id,m.connection_id)
      AND m.tenant_id=$1 AND m.id=$2 AND ${qboInvoiceTaxWarning} AND ${taxWarningVersion('m.synced_snapshot')}=$4`,
    [p.account.id, uuid(input.mappingId), p.principal.memberId, input.warningVersion]);
  if (!result.rowCount) fail('NOT_FOUND', 'Refresh to see the current tax warnings.');
  return true;
}

export async function configureBooks(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    connectionId: string;
    syncOn?: string;
    syncDirection?: 'one_way_push' | 'two_way';
    accounts?: { name: string; reference: string }[];
    payrollEnabled?: boolean;
  },
) {
  workspace(p, true);
  const c = await getConn(db, p.account.id, i.connectionId),
    t = c.tenant;
  if (
    (i.syncDirection != null && !['two_way', 'one_way_push'].includes(i.syncDirection)) ||
    !['creation', 'sent'].includes(i.syncOn ?? c.syncOn) ||
    (c.provider === 'xero' && ((i.syncOn ?? c.syncOn) !== 'creation' || i.payrollEnabled))
  )
    fail('INVALID_INPUT', 'Choose a supported accounting trigger.');
  const config = { ...c.config };
  for (const m of i.accounts ?? []) {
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
        'exemptTaxCode',
        'loan',
      ].includes(m.name) ||
      m.reference.length > 100
    )
      fail('INVALID_INPUT', 'Invalid account mapping.');
    if (m.name === 'exemptTaxCode' && !m.reference.trim()) delete config.exemptTaxCode;
    else config[m.name as keyof RemoteAccounts] = visible(m.reference);
  }
  await db.query(
    'UPDATE accounting_connections SET sync_on=coalesce($3,sync_on),remote_settings=$4,payroll_enabled=coalesce($5,payroll_enabled),sync_direction=coalesce($6,sync_direction) WHERE tenant_id=$1 AND id=$2',
    [t, c.id, i.syncOn, config, i.payrollEnabled, i.syncDirection],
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
async function mapped(
  db: PoolClient,
  c: Conn,
  kind: string,
  id: string,
  ack: RemoteAck,
  seq: string,
  doc?: BookObject,
) {
  await db.query(
    `INSERT INTO accounting_mappings AS m (tenant_id,connection_id,entity_type,local_id,external_id,external_version,last_synced_at,last_sequence,synced_snapshot) VALUES($1,$2,$3,$4,$5,$6,now(),$7,$8)
 ON CONFLICT(tenant_id,connection_id,entity_type,local_id) DO UPDATE SET external_id=excluded.external_id,
 external_version=excluded.external_version,last_synced_at=now(),last_sequence=excluded.last_sequence,
 synced_snapshot=CASE WHEN m.synced_snapshot->>'taxWarningDismissedAt' IS NOT NULL
   AND ${taxWarningVersion('m.synced_snapshot')} = ${taxWarningVersion('excluded.synced_snapshot')}
   THEN excluded.synced_snapshot || jsonb_build_object('taxWarningDismissedAt', m.synced_snapshot->'taxWarningDismissedAt',
     'taxWarningDismissedBy', m.synced_snapshot->'taxWarningDismissedBy')
   ELSE excluded.synced_snapshot END
 WHERE m.last_sequence<=excluded.last_sequence`,
    [
      c.tenant,
      c.id,
      kind,
      id,
      ack.id,
      ack.version,
      seq,
      doc ? { ...doc, invoiceEvidence: ack.invoiceEvidence } : null,
    ],
  );
}
// Each page commits independently, so recheck the initiating session and current grants
// under the tenant lock before applying provider data.
async function pagePolicy(db: PoolClient, p: TrustedPolicyContext, connection: Conn) {
  const member = p.principal.memberId;
  if (!member) return fail('FORBIDDEN', 'Accounting access expired.');
  await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [connection.tenant]);
  const { audit } = (await db.query("SELECT nullif(current_setting('fsm.audit_session',true),'') AS audit")).rows[0];
  if (audit && !(await db.query(`SELECT FROM access_sessions WHERE tenant_id=$1 AND member_id=$2 AND id=$3
    AND revoked_at IS NULL AND expires_at>clock_timestamp()`, [connection.tenant, member, audit])).rowCount)
    return fail('FORBIDDEN', 'Accounting session expired.');
  const live = await getConn(db, connection.tenant, connection.id);
  checkAuthorization(live, connection);
  const current = await authorizerPolicy(db, { ...live, authorizer: member });
  const policy = { ...current, transport: p.transport };
  workspace(policy, true);
  return policy;
}

// A long import or pull can outlive an access token. Release the provider session
// between pages so renewing for the next page never retains its checkout or lease.
async function withBookPage<T>(pool: Pool, run: AccountingTransaction, prepared: Conn,
  work: (db: PoolClient, p: TrustedPolicyContext, c: Conn, token: BookConnection) => Promise<T>) {
  const token = await readyRail(pool, prepared);
  return run((caller, p) => providerSession(caller, p.account.id, prepared.id, async db => {
    workspace(p, true);
    const current = await getConn(db, p.account.id, prepared.id);
    checkAuthorization(current, prepared);
    return work(db, p, current, token);
  }, pool));
}

export async function importDirectory(pool: Pool, run: AccountingTransaction, id: string) {
  function authorizeImport(p: TrustedPolicyContext, c: Conn) {
    if (c.provider !== 'qbo') return fail('INVALID_INPUT', 'Xero does not support initial import.');
    const ctx = connected(p, c);
    connectorDecision(ctx, 'FIN-082', 'write', source(ctx, 'item', c.id));
    return ctx;
  }
  const prepared = await run(async (db, p) => {
    workspace(p, true);
    const c = await getConn(db, p.account.id, id);
    authorizeImport(p, c);
    return c;
  });
  if (prepared.imported) return { count: 0, alreadyImported: true };
  const rail = bookRail(prepared.credential === 'simulator:books');
  let count = 0;
  for (const kind of ['customer', 'item'] as const) {
    for (let offset=0; ; offset+=500) {
      const size = await withBookPage(pool,run,prepared,async (db,p,c,token) => {
        authorizeImport(p,c);
        if (c.imported) return null;
        const rows = await rail.directory(db, token, kind, offset);
        await sessionTransaction(db, async () => {
          const ctx = authorizeImport(await pagePolicy(db, p, c),c);
          const list = kind === 'customer'
            ? 'SELECT id FROM clients WHERE tenant_id=$1 AND merged_into IS NULL AND lower(btrim(display_name))=lower(btrim($2))'
            : 'SELECT id FROM catalog_items WHERE tenant_id=$1 AND archived_at IS NULL AND lower(btrim(name))=lower(btrim($2))';
          for (const row of rows) {
            const matches = (await db.query(list, [c.tenant, row.name])).rows.map(x => x.id);
            for (const match of matches) source(ctx, kind, match);
            await db.query(
              'INSERT INTO accounting_import_candidates(tenant_id,connection_id,kind,external_ref,data,candidate_ids) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
              [c.tenant,c.id,kind,row.id,row,matches],
            );
          }
          if (kind === 'item' && rows.length < 500)
            await db.query('UPDATE accounting_connections SET initial_import_at=now() WHERE tenant_id=$1 AND id=$2',[c.tenant,c.id]);
        });
        return rows.length;
      });
      if (size === null) return {count,alreadyImported:true};
      count += size;
      if (size < 500) break;
    }
  }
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
  await mapped(db, c, r.kind, local, { id: r.id, version: r.version }, '0', {
    kind:r.kind,id:local,title:r.name,email:r.email?.toLowerCase(),priceMinor:r.priceMinor,day:'',currency:''
  });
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
    kind: RemoteChange['kind'];
    invoiceRef?: string;
    amountMinor?: string;
    currency?: string;
    day?: string;
    email?: string;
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
    !['customer', 'item', 'payment', 'invoice', 'refund'].includes(i.kind) ||
    !i.externalId.trim() ||
    i.externalId.length > 100 ||
    !i.name.trim() ||
    i.name.length > 180
  )
    fail('INVALID_INPUT', 'Invalid external directory entry.');
  await injectSimulatedBookChange(
    db,
    { id: c.id, tenant: c.tenant, provider: c.provider, account: c.account, access: '', syncDirection: c.syncDirection },
    {
      kind: i.kind,
      id: i.externalId,
      title: i.name,
      priceMinor: i.priceMinor ?? '0',
      email: i.email,
      invoiceRef: i.invoiceRef,
      amountMinor: i.amountMinor,
      currency: i.currency,
      day: i.day,
    },
    i.validationError,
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
      "SELECT *,to_char(issued_on,'YYYY-MM-DD') AS day,to_char(due_on,'YYYY-MM-DD') due FROM invoices WHERE tenant_id=$1 AND id=$2 AND issue_entry_id IS NOT NULL AND state IN('issued','paid','written_off','void','reverted')",
      t,
      id,
    );
    if (j.version.startsWith('void/')) {
      if (!['void','reverted'].includes(r.state)) throw new BookError('manual','The queued void differs from the current invoice.');
      docs.push({...base('invoice',id,r.number,r.currency,r.day), lifecycle:'void',totalMinor:'0'});
      return {docs,warnings};
    }
    const lines = (
      await db.query(
        `SELECT l.description,l.quantity::text,l.unit_price_minor::text AS "unitMinor",l.net_minor::text AS "amountMinor",
         l.taxable,m.external_id AS "itemRef" FROM invoice_lines l LEFT JOIN accounting_mappings m
         ON m.tenant_id=l.tenant_id AND m.connection_id=$3 AND m.entity_type='item' AND m.local_id=l.catalog_item_id
         WHERE l.tenant_id=$1 AND l.invoice_id=$2 ORDER BY l.sequence`,
        [t, id, c.id],
      )
    ).rows;
    if (!lines.length) throw new BookError('validation', 'Invoice has no accounting detail.');
    docs.push({
      ...base(j.kind, id, r.number, r.currency, r.day),
      country: c.country,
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
    const settlementAccount = isRecordedPaymentMethod(r.method) && !r.attempt_id ? 'bank' : 'clearing';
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
            { account: settlementAccount, amountMinor: r.principal_minor },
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
          settlementAccount,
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
            { account: settlementAccount, amountMinor: r.tip_minor },
            { account: 'tips', amountMinor: '-' + r.tip_minor },
          ],
        });
    }
  } else if (j.kind === 'refund') {
    const r = await row(
      db,
      `SELECT r.*,p.client_id,p.currency,to_char(j.effective_on,'YYYY-MM-DD') AS day,
        EXISTS(SELECT FROM offline_payment_reversals o WHERE (o.tenant_id,o.payment_id,o.entry_id)=(r.tenant_id,r.payment_id,r.entry_id)) offline,
        (SELECT count(*) FROM payment_allocations a WHERE (a.tenant_id,a.payment_id)=(r.tenant_id,r.payment_id)) allocations,
        (SELECT kind FROM client_credits cc WHERE (cc.tenant_id,cc.id)=(r.tenant_id,r.credit_id)) credit_kind FROM refunds r JOIN journal_entries j ON(j.tenant_id,j.id)=(r.tenant_id,r.entry_id) JOIN payments p ON(p.tenant_id,p.id)=(r.tenant_id,r.payment_id) WHERE r.tenant_id=$1 AND r.id=$2 AND r.state='settled'`,
      t,
      id,
    );
    if (r.offline) {
      if (await mapObject(db,c,'refund',id))
        throw new BookError('manual','Reconcile the previously exported refund before reversing the original payment.');
      // Reverse the original mapped receipt, including historical receipts posted to a different cash account.
      if (r.allocation_id) {
        const paymentKey = Number(r.allocations) === 1 ? r.payment_id : r.allocation_id;
        docs.push({ ...base('payment',paymentKey,'Reverse offline payment',r.currency,r.day), lifecycle:'void' });
      } else if (r.credit_kind === 'deposit' && c.provider === 'qbo') {
        docs.push({ ...base('deposit',r.payment_id,'Reverse offline deposit',r.currency,r.day), lifecycle:'void' });
      } else warnings.push('Reconcile the unapplied offline credit against its original receipt.');
      if (BigInt(r.tip_minor) > 0n) {
        if (c.provider === 'qbo') docs.push({ ...base('tip',r.payment_id,'Reverse offline tip',r.currency,r.day), lifecycle:'void' });
        else warnings.push('Reconcile the offline tip against its original receipt.');
      }
      return { docs, warnings };
    }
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
async function nextOutbound(db: PoolClient, tenant: string, connectionId?: string) {
  return (await db.query<Item & {connection_id: string}>(`
      SELECT s.id,s.connection_id,s.entity_type AS kind,s.local_id AS local,s.sequence::text,
      s.local_version AS version,s.attempt_count AS attempts FROM accounting_sync_items s JOIN accounting_connections c
      ON(c.tenant_id,c.id)=(s.tenant_id,s.connection_id) WHERE s.tenant_id=$1 AND s.entity_type<>'payroll_time'
      AND ($2::uuid IS NULL OR s.connection_id=$2)
      AND s.direction='outbound' AND s.state IN ('queued','retry') AND coalesce(s.retry_at,'-infinity')<=now()
      AND c.active AND c.authorized_by IS NOT NULL AND NOT EXISTS (SELECT FROM accounting_sync_conflicts f
      WHERE (f.tenant_id,f.connection_id,f.entity_type,f.local_id)=(s.tenant_id,s.connection_id,s.entity_type,s.local_id) AND f.state='open')
      ORDER BY s.sequence LIMIT 1`,[tenant,connectionId])).rows[0];
}

export async function drainAccounting(pool: Pool, tenant: string): Promise<boolean> {
  const candidate = await recurringTransaction(pool,tenant,async db => {
    const job = await nextOutbound(db,tenant);
    return job ? { job, connection: await getConn(db,tenant,job.connection_id) } : null;
  });
  if (!candidate) return false;
  async function recordFailure(db: PoolClient, job: Pick<Item,'attempts'|'version'|'id'>, e: unknown) {
    if (!(e instanceof BookError) && !(e instanceof AccountingError)) throw e;
    const temporary = e instanceof BookError && e.code === 'temporary' && job.attempts < 7;
    await db.query(
      `UPDATE accounting_sync_items SET state=$3,error_code=$4,message=$5,attempt_count=attempt_count+1,
       retry_at=CASE WHEN $3='retry' THEN now()+make_interval(secs=>least(3600,5*power(2,attempt_count)::int)) END,
       updated_at=now() WHERE tenant_id=$1 AND id=$2 AND state IN ('queued','retry') AND attempt_count=$6`,
      [tenant,job.id,temporary ? 'retry' : e.code === 'manual' || job.version.startsWith('void/') ? 'manual' : 'dead_letter',
       e.code,e.message.slice(0,240),job.attempts]);
  }
  let token: BookConnection;
  try {
    token = await readyRail(pool, candidate.connection);
  } catch (error) {
    await recurringTransaction(pool,tenant,db => recordFailure(db,candidate.job,error));
    return true;
  }
  return recurringTransaction(pool,tenant,caller =>
    providerSession(caller,tenant,candidate.connection.id,async db => {
      const job = await nextOutbound(db,tenant,candidate.connection.id);
      if (!job) return false;
      const c = await getConn(db, tenant, job.connection_id);
      try {
        checkAuthorization(c,candidate.connection);
        const processor = !!(
          await db.query('SELECT FROM payment_gateways WHERE tenant_id=$1 AND enabled', [tenant])
        ).rowCount;
        const p = connected(await authorizerPolicy(db, c), c, processor),
          auth = { ...token, syncDirection: c.syncDirection },
          rail = bookRail(c.credential === 'simulator:books');
        async function publish(item: Item) {
          const primary = source(p, item.kind, item.local),
            feature = c.provider === 'xero' ? 'FIN-089' : c.profile === 'legacy' ? 'FIN-087' : 'FIN-083';
          connectorDecision(p, feature, 'write', primary, item.id);
          const mappedAlready = await mapObject(db, c, item.kind, item.local);
          if (mappedAlready && BigInt(mappedAlready.sequence) > BigInt(item.sequence))
            return { remote: mappedAlready.id, warnings: ['Superseded by a later local revision.'] };
          // Build the complete dependency tree in one MVCC snapshot. References to
          // missing provider records are resolved after the read transaction ends.
          const dependencies = new Map<string, BookObject>();
          const { docs, warnings } = await sessionTransaction(db, async () => {
            const readDependency = async (kind: 'customer' | 'invoice', id: string): Promise<string> => {
              source(p, kind, id);
              const key = kind + '/' + id;
              if (dependencies.has(key)) return key;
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
              const children = await buildDocs(db, c, { ...item, kind, local: id }, readDependency),
                doc = children.docs[0];
              if (!doc) throw new BookError('validation', 'Missing accounting dependency.');
              dependencies.set(key, doc);
              return key;
            };
            return buildDocs(db, c, item, readDependency);
          }, true);
          const remoteIds = new Map<string, string>();
          function resolveReferences(doc: BookObject) {
            if (doc.customer) doc.customer = remoteIds.get(doc.customer) ?? doc.customer;
            if (doc.invoice) doc.invoice = remoteIds.get(doc.invoice) ?? doc.invoice;
          }
          for (const [key, doc] of dependencies) {
            resolveReferences(doc);
            const ack = await rail.send(db, auth, doc, c.config, 'd-' + doc.id);
            await mapped(db, c, doc.kind, doc.id, ack, '0', doc);
            remoteIds.set(key, ack.id);
          }
          let remote: string | null = null;
          for (const doc of docs) {
            resolveReferences(doc);
            const prev = await mapObject(db, c, doc.kind, doc.id),
              key = createHash('sha256')
                .update(item.id + '/' + doc.kind + '/' + doc.id)
                .digest('hex')
                .slice(0, 48);
            if (doc.lifecycle==='void' && !prev) {
              const pending = (await db.query(
                `SELECT FROM accounting_sync_items WHERE tenant_id=$1 AND connection_id=$2 AND entity_type=$4 AND local_id=CASE WHEN $4='payment' THEN
                   (SELECT payment_id FROM refunds WHERE tenant_id=$1 AND id=$3) ELSE $3::uuid END
                 AND direction='outbound' AND local_version NOT LIKE 'void/%' AND state IN('queued','retry')`,
                [tenant,c.id,item.local,item.kind === 'refund' ? 'payment' : 'invoice']
              )).rowCount;
              throw new BookError(pending ? 'temporary' : 'manual',pending ? 'Waiting for the original accounting export.' : 'Reconcile the unmapped original provider record before voiding.');
            }
            const ack = await rail.send(db, auth, doc, c.config, key, prev);
            await mapped(db, c, doc.kind, doc.id, ack, item.sequence, doc);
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
        await recordFailure(db,job,e);
      }
      return true;
    },pool));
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

async function reconcileChange(
  db: PoolClient,
  c: Conn,
  p: TrustedPolicyContext,
  r: RemoteChange,
  accept = false,
): Promise<'unchanged' | 'applied' | 'conflict'> {
  const t = c.tenant;
  const mapping = (
    await db.query(
      `SELECT local_id,external_version,synced_snapshot FROM accounting_mappings
    WHERE tenant_id=$1 AND connection_id=$2 AND entity_type=$3 AND external_id=$4 FOR UPDATE`,
      [t, c.id, r.kind, r.id],
    )
  ).rows[0];
  if (
    !accept &&
    (
      await db.query(
        `SELECT FROM accounting_sync_conflicts WHERE tenant_id=$1 AND connection_id=$2 AND entity_type=$3 AND external_ref=$4 AND state='resolved' AND remote_snapshot->>'version'=$5 LIMIT 1`,
        [t, c.id, r.kind, r.id, r.version],
      )
    ).rowCount
  )
    return 'unchanged';
  if (!accept && mapping?.external_version === r.version) return 'unchanged';
  let localId = mapping?.local_id as string | undefined;
  let local: Record<string, any> = {};
  const open = (
    await db.query(
      "SELECT conflict_reason FROM accounting_sync_conflicts WHERE tenant_id=$1 AND connection_id=$2 AND entity_type=$3 AND external_ref=$4 AND state='open'",
      [t, c.id, r.kind, r.id],
    )
  ).rows[0];
  let reason = r.inactive
    ? 'Provider record is inactive or voided'
    : !accept && open
      ? open.conflict_reason
      : '';
  const emailSql = `SELECT m.id,m.contact_id,m.normalized_value FROM contacts ct JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(ct.tenant_id,ct.id)
    WHERE ct.tenant_id=$1 AND ct.client_id=$2 AND m.kind='email' ORDER BY m.is_primary DESC,m.id LIMIT 1`;
  if (r.kind === 'customer' || r.kind === 'item') {
    if (
      !r.title?.trim() ||
      (r.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email)) ||
      (r.priceMinor != null && !/^\d+$/.test(r.priceMinor))
    )
      reason = 'Invalid directory fields';
    if (!localId && !reason) {
      const similar = (
        await db.query(
          r.kind === 'customer'
            ? 'SELECT id,display_name FROM clients WHERE tenant_id=$1 AND merged_into IS NULL AND lower(display_name)=lower($2)'
            : 'SELECT id,name FROM catalog_items WHERE tenant_id=$1 AND archived_at IS NULL AND lower(name)=lower($2)',
          [t, r.title],
        )
      ).rows;
      if (similar.length) {
        reason = 'Directory entry has a possible local match';
        local = { matches: similar };
      }
      if (accept && similar.length === 1) {
        localId = similar[0].id;
        reason = '';
      }
    }
    if (localId) {
      source(connected(p, c), r.kind, localId);
      local =
        (
          await db.query(
            r.kind === 'customer'
              ? 'SELECT *,display_name title FROM clients WHERE tenant_id=$1 AND id=$2 AND merged_into IS NULL FOR UPDATE'
              : 'SELECT *,name title,unit_price_minor::text AS "priceMinor" FROM catalog_items WHERE tenant_id=$1 AND id=$2 AND archived_at IS NULL FOR UPDATE',
            [t, localId],
          )
        ).rows[0] ?? {};
      if (!local.id) reason = 'Local record unavailable';
      if (r.kind === 'customer')
        local.email = (await db.query(emailSql, [t, localId])).rows[0]?.normalized_value;
      const base = mapping?.synced_snapshot;
      if (
        !reason &&
        !accept &&
        (!base ||
          ['title', ...(r.kind === 'customer' ? ['email'] : ['priceMinor'])].some(
            (k) => (base[k] ?? null) !== (local[k] ?? null),
          ))
      )
        reason = 'Local record changed since last sync';
    }
    if (!reason && !localId && r.title?.trim()) {
      localId = randomUUID();
      if (r.kind === 'customer') {
        allow(
          authorizeNamed(connected(p, c), 'createClient', {
            featureId: 'OPS001',
            operation: 'write',
            surface: 'api',
            target: { id: localId, tenantId: t, ownerId: p.principal.memberId },
          }),
        );
        await db.query(
          "INSERT INTO clients(tenant_id,id,display_name,kind,created_by) VALUES($1,$2,$3,'company',$4)",
          [t, localId, r.title, p.principal.memberId],
        );
      } else
        await db.query(
          "INSERT INTO catalog_items(tenant_id,id,name,kind,currency,unit_price_minor,unit_cost_minor) SELECT id,$2,$3,'service',currency,$4,0 FROM tenants WHERE id=$1",
          [t, localId, r.title, r.priceMinor ?? '0'],
        );
      reason = '';
    }
    if (!reason && localId) {
      if (r.kind === 'item')
        await db.query(
          'UPDATE catalog_items SET name=$3,unit_price_minor=coalesce($4,unit_price_minor) WHERE tenant_id=$1 AND id=$2',
          [t, localId, r.title, r.priceMinor],
        );
      else {
        await db.query(
          'UPDATE clients SET display_name=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2',
          [t, localId, r.title],
        );
        if (r.email && r.email.toLowerCase() !== local.email) {
          const email = (await db.query(emailSql, [t, localId])).rows[0];
          if (email) {
            await db.query('DELETE FROM contact_methods WHERE tenant_id=$1 AND id=$2', [t, email.id]);
            await db.query(
              `INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)
              ON CONFLICT(tenant_id,contact_id,kind,normalized_value) DO UPDATE SET is_primary=true`,
              [t, email.contact_id, r.email.toLowerCase()],
            );
            await db.query('UPDATE contacts SET revision=revision+1 WHERE tenant_id=$1 AND id=$2', [
              t,
              email.contact_id,
            ]);
          } else {
            const contact = (
              await db.query(
                'INSERT INTO contacts(tenant_id,client_id,display_name) VALUES($1,$2,$3) RETURNING id',
                [t, localId, r.title],
              )
            ).rows[0];
            await db.query(
              "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
              [t, contact.id, r.email.toLowerCase()],
            );
          }
        }
      }
    }
  } else if (r.kind === 'payment' && !localId) {
    local =
      (
        await db.query(
          `SELECT i.*,customer.external_id AS customer_ref FROM accounting_mappings m
      JOIN invoices i ON(i.tenant_id,i.id)=(m.tenant_id,m.local_id)
      LEFT JOIN accounting_mappings customer ON(customer.tenant_id,customer.connection_id,customer.entity_type,customer.local_id)=(i.tenant_id,m.connection_id,'customer',i.client_id)
      WHERE m.tenant_id=$1 AND m.connection_id=$2
      AND m.entity_type='invoice' AND m.external_id=$3 FOR UPDATE OF i`,
          [t, c.id, r.invoiceRef],
        )
      ).rows[0] ?? {};
    if (local.id) local.available = (await readInvoiceMoney(db, t, local.id)).availableMinor;
    if (
      !local.id ||
      !r.amountMinor ||
      !/^[1-9]\d*$/.test(r.amountMinor) ||
      (r.currency && local.currency !== r.currency) ||
      (r.customerRef && r.customerRef !== local.customer_ref) ||
      local.state !== 'issued' ||
      BigInt(r.amountMinor) > BigInt(local.available)
    )
      reason = 'Payment does not match an open invoice balance';
    if (!reason && r.amountMinor) {
      source(connected(p, c), 'payment', local.id);
      await db.query('SAVEPOINT incoming_payment');
      try {
        const paid = await recordInvoicePayment(db, {
          tenantId: t,
          invoiceId: local.id,
          amountMinor: r.amountMinor,
          method: 'other',
          receivedOn: r.day ?? new Date().toISOString().slice(0, 10),
          reference: c.provider + '/' + r.id,
          memberId: p.principal.memberId!,
          commandId: randomUUID(),
        });
        localId = paid.paymentId;
      } catch (error) {
        if (!(error instanceof WorkError) || !['CONFLICT', 'INVALID_INPUT'].includes(error.code)) throw error;
        await db.query('ROLLBACK TO SAVEPOINT incoming_payment');
        reason = error.message;
      }
      await db.query('RELEASE SAVEPOINT incoming_payment');
    }
  } else {
    const table = { invoice: 'invoices', payment: 'payments', refund: 'refunds' }[r.kind];
    if (localId)
      local =
        (await db.query('SELECT * FROM ' + table + ' WHERE tenant_id=$1 AND id=$2', [t, localId])).rows[0] ??
        {};
    if (r.kind === 'invoice' && local.id) {
      const {remoteTaxMinor, remoteTotalMinor, taxDiscrepancyMinor, taxVerification, ...billed}
        = mapping?.synced_snapshot?.invoiceEvidence ?? {};
      if (
        !reason &&
        r.invoiceEvidence &&
        isDeepStrictEqual(r.invoiceEvidence, billed)
      ) {
        await db.query(
          'UPDATE accounting_mappings SET external_version=$5,last_synced_at=now() WHERE tenant_id=$1 AND connection_id=$2 AND entity_type=$3 AND external_id=$4',
          [t, c.id, r.kind, r.id, r.version],
        );
        return 'unchanged';
      }
      local.lines = (
        await db.query('SELECT * FROM invoice_lines WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY sequence', [
          t,
          local.id,
        ])
      ).rows;
    }
    reason ||= 'Posted document requires ledger reconciliation';
  }
  if (reason) {
    if (accept) fail('CONFLICT', reason);
    await db.query(
      `INSERT INTO accounting_sync_conflicts(tenant_id,connection_id,entity_type,local_id,external_ref,conflict_reason,local_snapshot,remote_snapshot)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,connection_id,entity_type,external_ref) WHERE state='open'
      DO UPDATE SET local_id=excluded.local_id,local_snapshot=excluded.local_snapshot,remote_snapshot=excluded.remote_snapshot,conflict_reason=excluded.conflict_reason,updated_at=now()`,
      [t, c.id, r.kind, localId, r.id, reason, local, r],
    );
    return 'conflict';
  }
  const ack = await db.query(
    `UPDATE accounting_sync_items SET state='sent',external_ref=$5,completed_at=now(),message='Reconciled from provider'
    WHERE tenant_id=$1 AND connection_id=$2 AND entity_type=$3 AND local_id=$4 AND state IN ('queued','retry','manual') RETURNING sequence`,
    [t, c.id, r.kind, localId, r.id],
  );
  const sequence = ack.rows.reduce(
    (n, v) => (BigInt(v.sequence) > n ? BigInt(v.sequence) : n),
    BigInt((await mapObject(db, c, r.kind, localId!))?.sequence ?? 0),
  );
  await mapped(db, c, r.kind, localId!, r, String(sequence), {
    ...r,
    title: r.title ?? '',
    currency: r.currency ?? local.currency,
    day: r.day ?? '',
    email: r.email?.toLowerCase() ?? local.email,
    priceMinor: r.priceMinor ?? local.priceMinor,
  });
  return 'applied';
}
export async function pullAccountingChanges(pool: Pool, run: AccountingTransaction, connectionId: string) {
  const prepared = await run(async (db, p) => {
    workspace(p, true);
    return getConn(db, p.account.id, connectionId);
  });
  if (prepared.syncDirection === 'one_way_push') return { skipped: true, applied: 0, conflicts: 0 };
  let applied = 0,
    conflicts = 0;
  for (let n = 0; n < 12; n++) {
    const more = await withBookPage(pool, run, prepared, async (session, p, c, token) => {
      const settings = (
        await session.query(
          'SELECT sync_direction,last_pull_cursor FROM accounting_connections WHERE tenant_id=$1 AND id=$2',
          [c.tenant, c.id],
        )
      ).rows[0];
      if (settings.sync_direction === 'one_way_push') return null;
      const rail = bookRail(c.credential === 'simulator:books');
      const page = await rail.pullChanges(session, token, settings.last_pull_cursor, c.since, true);
      await sessionTransaction(session, async () => {
        const current = await pagePolicy(session, p, c);
        const active = (
          await session.query(
            `SELECT FROM accounting_connections WHERE tenant_id=$1 AND id=$2
          AND sync_direction='two_way' AND last_pull_cursor IS NOT DISTINCT FROM $3 FOR UPDATE`,
            [c.tenant, c.id, settings.last_pull_cursor],
          )
        ).rowCount;
        if (!active) throw new BookError('temporary', 'Connection changed during provider pull.');
        for (const change of page.changes) {
          const outcome = await reconcileChange(session, c, current, change);
          if (outcome === 'applied') applied++;
          if (outcome === 'conflict') conflicts++;
        }
        await session.query(
          `UPDATE accounting_connections SET last_pull_at=CASE WHEN $4 THEN NULL ELSE now() END,
          pull_retry_at=NULL,last_pull_cursor=$3 WHERE tenant_id=$1 AND id=$2`,
          [c.tenant, c.id, page.cursor, !!page.more],
        );
      });
      return !!page.more;
    });
    if (more === null) return { skipped: true, applied, conflicts };
    if (!more) break;
  }
  return { skipped: false, applied, conflicts };
}
export async function drainAccountingPull(pool: Pool, t: string) {
  const next = await recurringTransaction(
    pool,
    t,
    async (db) =>
      (
        await db.query(
          `SELECT id FROM accounting_connections WHERE tenant_id=$1 AND authorized_by IS NOT NULL AND active
      AND sync_direction='two_way' AND (last_pull_at IS NULL OR last_pull_at<=now()-interval '10 minutes') AND (pull_retry_at IS NULL OR pull_retry_at<=now())
      ORDER BY last_pull_at NULLS FIRST,id LIMIT 1`,
          [t],
        )
      ).rows[0],
  );
  if (!next) return false;
  try {
    const run: AccountingTransaction = (work) =>
      recurringTransaction(pool, t, async (db) =>
        work(db, await authorizerPolicy(db, await getConn(db, t, next.id))),
      );
    await pullAccountingChanges(pool, run, next.id);
    return true;
  } catch (error) {
    await recurringTransaction(pool, t, (db) =>
      db.query(
        "UPDATE accounting_connections SET pull_retry_at=now()+interval '10 minutes' WHERE tenant_id=$1 AND id=$2",
        [t, next.id],
      ),
    );
    throw error;
  }
}
export async function resolveAccountingConflict(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { conflictId: string; resolution: 'keep_local' | 'accept_remote' | 'dismissed' },
) {
  workspace(p, true);
  if (!['keep_local', 'accept_remote', 'dismissed'].includes(i.resolution))
    fail('INVALID_INPUT', 'Invalid resolution.');
  const t = p.account.id;
  const k = (
    await db.query('SELECT connection_id FROM accounting_sync_conflicts WHERE tenant_id=$1 AND id=$2', [
      t,
      uuid(i.conflictId),
    ])
  ).rows[0];
  if (!k) fail('NOT_FOUND', 'Conflict unavailable.');
  if (!(await db.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired',[k.connection_id])).rows[0].acquired) fail('CONFLICT','Accounting synchronization is in progress.');
  const c = await getConn(db, t, k.connection_id);
  const f = (
    await db.query('SELECT * FROM accounting_sync_conflicts WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
      t,
      i.conflictId,
    ])
  ).rows[0];
  if (f.state === 'resolved') return f.resolution === i.resolution;
  if (i.resolution === 'accept_remote') {
    const direction = (
      await db.query(
        'SELECT sync_direction FROM accounting_connections WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [t, c.id],
      )
    ).rows[0];
    if (direction.sync_direction !== 'two_way')
      fail('CONFLICT', 'Unlock two-way synchronization to accept remote edits.');
    await reconcileChange(db, c, p, f.remote_snapshot, true);
  }
  if (i.resolution === 'keep_local') {
    if (!f.local_id) fail('CONFLICT', 'A mapped local record is required.');
    await db.query(
      'UPDATE accounting_mappings SET external_version=$5 WHERE tenant_id=$1 AND connection_id=$2 AND entity_type=$3 AND external_id=$4',
      [t, c.id, f.entity_type, f.external_ref, f.remote_snapshot.version],
    );
    await db.query(
      `INSERT INTO accounting_sync_items(tenant_id,connection_id,entity_type,local_id,local_version,direction,state,reason)
      VALUES($1,$2,$3,$4,$5,'outbound','queued','keep_local') ON CONFLICT DO NOTHING`,
      [t, c.id, f.entity_type, f.local_id, 'resolution/' + f.id],
    );
  }
  await db.query(
    "UPDATE accounting_sync_conflicts SET state='resolved',resolution=$3,resolved_by=$4,resolved_at=now(),updated_at=now() WHERE tenant_id=$1 AND id=$2",
    [t, f.id, i.resolution, p.principal.memberId],
  );
  return true;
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
    taxWarnings: view.taxWarnings.filter(r => r.connectionId === c.id),
  };
}

export async function migrateLegacyQuickBooks(db: PoolClient, p: TrustedPolicyContext, id: string) {
  workspace(p, true);
  if (!(await db.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired',[uuid(id)])).rows[0].acquired) fail('CONFLICT','Accounting synchronization is in progress.');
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
