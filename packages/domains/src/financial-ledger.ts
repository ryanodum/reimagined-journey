import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { digest } from './intake-validation.ts';
import { bad, conflict, id, lost, day, note, type WorkContext } from './workforce-access.ts';
export { bad, conflict, id, lost, day, note };
export const fingerprint = (value: unknown) => digest(value);
export function money(input: string, positive = false) {
  if (typeof input !== 'string' || !/^\d{1,18}$/.test(input) || (positive && BigInt(input) <= 0n))
    return bad('Supply a positive amount in integer minor units.');
  return BigInt(input);
}
/** Acquire the CSV posting slot before locking a tenant or a session for authorization. */
export async function lockInvoiceImportSlot(db: PoolClient, tenantId: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('invoice-import/'||$1::text,0))", [tenantId]);
}
export async function financeTenant(db: PoolClient, t: string, receivedFunds = false) {
  const r = (
    await db.query(
      "SELECT currency,timezone,to_char(now() AT TIME ZONE timezone,'YYYY-MM-DD') AS today FROM tenants WHERE id=$1 AND id=fsm.tenant_id() AND ($2 OR access_state='open') FOR UPDATE",
      [id(t), receivedFunds]
    )
  ).rows[0];
  return r ?? lost('Billing workspace unavailable.');
}
export async function financialCommand<T>(
  db: PoolClient,
  c: WorkContext,
  name: string,
  input: { commandId: string },
  work: () => Promise<T>
) {
  const t = c.actor.tenantId,
    key = id(input.commandId),
    hash = digest({ name, input });
  await financeTenant(db, t);
  const old = (
    await db.query('SELECT member_id,hash,receipt FROM finance_commands WHERE tenant_id=$1 AND id=$2', [t, key])
  ).rows[0];
  if (old) {
    if (old.member_id !== c.actor.memberId || !old.hash.equals(hash))
      return conflict('Financial command key is already in use.');
    return old.receipt as T;
  }
  const result = await work();
  await db.query('INSERT INTO finance_commands(tenant_id,id,member_id,hash,receipt) VALUES($1,$2,$3,$4,$5)', [
    t,
    key,
    c.actor.memberId,
    hash,
    JSON.stringify(result),
  ]);
  return result;
}
const controls = {
  retainage_receivable: ['RETAR', 'Construction retainage receivable', 'asset'],
  accounts_receivable: ['AR', 'Accounts receivable', 'asset'],
  sales_revenue: ['SVCREV', 'Service revenue', 'income'],
  sales_discounts: ['SVCDISC', 'Sales discounts', 'income'],
  sales_tax_payable: ['STAX', 'Sales taxes payable', 'liability'],
  client_credit_liability: ['CLIENTCREDIT', 'Customer credits', 'liability'],
  processor_clearing: ['PROCESSOR', 'Processor clearing', 'asset'],
  cash_receipts: ['CASHRECEIPTS', 'Cash receipts', 'asset'],
  tips_payable: ['TIPS', 'Employee tips payable', 'liability'],
  processor_fees: ['PROCESSFEES', 'Processor fees', 'expense'],
  settlement_bank: ['SETTLEBANK', 'Settlement bank', 'asset'],
  disputed_funds: ['DISPUTED', 'Disputed funds', 'asset'],
  referral_incentives: ['REFINC', 'Referral incentives', 'expense'],
  opening_balance_equity: ['OPNEQ','Opening balance equity','equity'],
  capital_debt: ['CAPDEBT','Capital principal and fee payable','liability'],
  financing_expense: ['FINEXP','Financing expense','expense'],
  financing_deferred_fee: ['FINDEF','Deferred financing fee','asset'],
  treasury_cash: ['TREASURY','Treasury cash','asset'],
  card_spending: ['CARDSPEND','Spend card purchases','expense'],
  bad_debt_expense: ['BADDEBT', 'Uncollectible receivables', 'expense'],
} as const;
/** Install only the control accounts used by these lines, rejecting any inactive control. */
export async function invoiceControlAccounts(
  db: PoolClient, tenantId: string, roles: Set<keyof typeof controls>
) {
  const values = Array.from(roles, role => {
    const [code, name, kind] = controls[role];
    return { role, code, name, kind };
  });
  await db.query(
    `INSERT INTO chart_accounts(tenant_id,code,name,kind,control_role)
     SELECT $1,s.code,s.name,s.kind,s.role FROM jsonb_to_recordset($2) s(role text,code text,name text,kind text)
     ON CONFLICT(tenant_id,control_role) DO NOTHING`, [tenantId, JSON.stringify(values)]
  );
  const { rows } = await db.query<{ control_role: keyof typeof controls; id: string }>(
    'SELECT control_role,id FROM chart_accounts WHERE tenant_id=$1 AND control_role=ANY($2::text[]) AND active',
    [tenantId, [...roles]]
  );
  if (rows.length !== roles.size) return conflict('Control account is inactive.');
  return new Map(rows.map(row => [row.control_role, row.id]));
}
export interface Posting {
  account: keyof typeof controls;
  treasuryLedgerId?: string;
  amount: bigint;
  clientId?: string | null;
  jobId?: string | null;
}
export async function postJournal(
  db: PoolClient,
  i: {
    tenantId: string;
    key: string;
    document: string;
    event: string;
    date: string;
    currency: string;
    memo: string;
    actor?: string | null;
    lines: Posting[];
    reversalOf?: string | null;
    externalSettlement?: boolean;
    writeoffParentId?: string;
  }
) {
  const lines = i.lines.filter((l) => l.amount !== 0n);
  if (lines.length < 2 || lines.reduce((a, l) => a + l.amount, 0n) !== 0n)
    return bad('Posting does not balance.');
  const entry = randomUUID();
  const sourceDay = day(i.date);
  // The caller holds the tenant row lock also taken by a bookkeeping close.
  // An externally completed movement can cross several adjacent closed periods.
  const postingDay = i.externalSettlement
    ? (await db.query<{ day: string }>(
        `WITH candidates AS (
           SELECT $2::date AS candidate
           UNION ALL
           SELECT ends_on + 1 FROM book_periods
           WHERE tenant_id=$1 AND state='closed' AND ends_on >= $2::date
         )
         SELECT to_char(min(candidate), 'YYYY-MM-DD') AS day FROM candidates
         WHERE NOT EXISTS (
           SELECT FROM book_periods
           WHERE tenant_id=$1 AND state='closed' AND candidate BETWEEN starts_on AND ends_on
         )`,
        [i.tenantId, sourceDay],
      )).rows[0]!.day
    : sourceDay;
  await db.query(
    'INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by,reversal_of,source_effective_on,writeoff_parent_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [
      i.tenantId,
      entry,
      i.document,
      i.event,
      i.key,
      postingDay,
      i.currency,
      i.memo,
      i.actor ?? null,
      i.reversalOf ?? null,
      i.externalSettlement ? sourceDay : null,
      i.writeoffParentId ?? null,
    ]
  );
  for (const [n, l] of lines.entries()) {
    const [code, name, kind] = controls[l.account];
    if (l.treasuryLedgerId && l.account!=='treasury_cash') return bad('A treasury account can only replace a treasury cash posting.');
    if (!l.treasuryLedgerId) await db.query(
      'INSERT INTO chart_accounts(tenant_id,code,name,kind,control_role) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,control_role) DO NOTHING',
      [i.tenantId, code, name, kind, l.account]
    );
    const account = l.treasuryLedgerId ? (await db.query("SELECT a.id FROM chart_accounts a JOIN treasury_accounts t ON(t.tenant_id,t.ledger_account_id)=(a.tenant_id,a.id) WHERE a.tenant_id=$1 AND a.id=$2 AND a.kind='asset' AND a.active",[i.tenantId,l.treasuryLedgerId])).rows[0] : (
      await db.query('SELECT id FROM chart_accounts WHERE tenant_id=$1 AND control_role=$2 AND active', [
        i.tenantId,
        l.account,
      ])
    ).rows[0];
    if (!account) return conflict('Control account is inactive.');
    await db.query(
      'INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,job_id,debit_minor,credit_minor) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        i.tenantId,
        entry,
        n + 1,
        account.id,
        l.clientId ?? null,
        l.jobId ?? null,
        l.amount > 0n ? l.amount.toString() : '0',
        l.amount < 0n ? (-l.amount).toString() : '0',
      ]
    );
  }
  await db.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [i.tenantId, entry]);
  return entry;
}
export async function emitMoneyEvent(
  db: PoolClient,
  t: string,
  topic: string,
  type: string,
  aggregate: string,
  version: number,
  payload: object
) {
  await db.query(
    'INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [t, topic, type, aggregate, version, JSON.stringify(payload), randomUUID()]
  );
}
