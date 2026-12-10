import {applyDispute, simulatedDisputeMovements, knownDisputeMovements} from './processor-disputes.ts';
import type {DisputeMovement, DisputeState} from '../../connectors/src/settlements.ts';
import {pendingProcessorDebits} from './processor-funds.ts';
import { randomUUID, createHash, createHmac } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { authorize } from '../../policy/src/index.ts';
import type { Merchant } from '../../connectors/src/wallet.ts';
import {
  settlementRail, StripeSettlements, RefundRejected, type RefundOrder,
  simulateSettlement,
  type Settlement,
  type Part,
  type ProcessorEvent,
} from '../../connectors/src/settlements.ts';
import { postJournal, financeTenant, emitMoneyEvent, type Posting } from './financial-ledger.ts';
import { storePaymentReceipt } from './financial-receipts.ts';
import { allow, fail, uuid, workspaceTarget } from './accounting-access.ts';

export interface Gateway extends Merchant {
  key: Buffer;
  floor: string;
  enabled: boolean;
}
export async function getGateway(db: PoolClient, t: string, id?: string) {
  const r = (
    await db.query<Gateway>(
      'SELECT id,tenant_id AS "tenantId",provider,merchant_ref AS "merchantRef",credential_ref AS "credentialRef",country,settlement_callback_key AS key,refund_floor_minor::text AS floor,enabled FROM payment_gateways WHERE tenant_id=$1 AND provider=\'stripe_connect\' AND ' +
        (id ? 'id=$2' : 'enabled'),
      id ? [t, uuid(id)] : [t],
    )
  ).rows[0];
  if (!r) fail('NOT_FOUND', 'Payment processor unavailable.');
  return r;
}
function amount(v: string, zero = false) {
  if (typeof v !== 'string' || !/^\d{1,16}$/.test(v))
    fail('INVALID_INPUT', 'Use positive integer minor units.');
  const n = BigInt(v);
  if (n === 0n && !zero) fail('INVALID_INPUT', 'Amount must be positive.');
  return n;
}
async function financialPermission(
  db: PoolClient,
  p: TrustedPolicyContext,
  feature: string,
  write = false,
  actual?: { customer: string; id: string; balance: bigint; requested: bigint },
) {
  const active = !!(
    await db.query(
      "SELECT FROM payment_gateways WHERE tenant_id=$1 AND enabled AND provider='stripe_connect'",
      [p.account.id],
    )
  ).rowCount;
  return allow(processorDecision(p,feature,active,write,actual));
}
export function processorDecision(
  p: TrustedPolicyContext, feature: string, active:boolean, write:boolean,
  actual?: {customer:string;id:string;balance:bigint;requested:bigint},
) {
  const e = {
    ...p.evidence,
    processor: { active, capabilities: active ? ['online' as const] : [] },
    payment: {
      transitionAllowed: true,
      postedImmutable: true,
      refundAvailable: actual ? Number(actual.balance) : undefined,
      refundRequested: actual ? Number(actual.requested) : undefined,
    },
    transition: { expected: 'current', current: 'current', permitted: true },
  };
  return authorize(
      { ...p, evidence: e },
      {
        featureId: feature,
        surface: 'api',
        operation: write ? 'write' : 'read',
        target: actual
          ? { id: actual.id, tenantId: p.account.id, customerId: actual.customer }
          : workspaceTarget(p),
      },
    );
}
async function receipt(db: PoolClient, g: Gateway, intent: string) {
  const r = (
    await db.query(
      `SELECT p.*,p.id AS payment_id,a.gateway_id,o.gateway_id AS deposit_gateway,cc.id AS credit_id
  FROM payments p LEFT JOIN payment_attempts a ON(a.tenant_id,a.id)=(p.tenant_id,p.attempt_id) LEFT JOIN processor_deposit_orders o ON(o.tenant_id,o.payment_id)=(p.tenant_id,p.id)
  LEFT JOIN client_credits cc ON(cc.tenant_id,cc.payment_id)=(p.tenant_id,p.id) AND cc.kind='deposit'
  WHERE p.tenant_id=$1 AND (p.external_ref=$2 OR a.gateway_intent_ref=$2) AND COALESCE(a.gateway_id,o.gateway_id)=$3 FOR UPDATE OF p`,
      [g.tenantId, intent, g.id],
    )
  ).rows;
  if (r.length !== 1) fail('CONFLICT', 'The charge does not match exactly one captured tenant payment.');
  return r[0];
}
export async function depositOrder(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; clientId: string; quoteId?: string | null; amountMinor: string; currency: string },
) {
  const g = await getGateway(db, p.account.id);
  await financialPermission(db, p, 'FIN-072');
  const t = p.account.id,
    id = uuid(i.commandId),
    client = uuid(i.clientId),
    n = amount(i.amountMinor);
  const valid = (
    await db.query(
      'SELECT FROM clients c JOIN tenants t ON t.id=c.tenant_id WHERE c.tenant_id=$1 AND c.id=$2 AND c.merged_into IS NULL AND t.currency=$3 AND ($4::uuid IS NULL OR EXISTS(SELECT FROM quotes q WHERE q.tenant_id=c.tenant_id AND q.id=$4 AND q.client_id=c.id))',
      [t, client, i.currency, i.quoteId ? uuid(i.quoteId) : null],
    )
  ).rowCount;
  if (!valid) fail('NOT_FOUND', 'Deposit customer, quote or currency is unavailable.');
  const r = (
    await db.query(
      `INSERT INTO processor_deposit_orders(tenant_id,id,client_id,quote_id,amount_minor,currency,gateway_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
 ON CONFLICT(tenant_id,id) DO UPDATE SET id=excluded.id WHERE processor_deposit_orders.client_id=excluded.client_id AND processor_deposit_orders.gateway_id=excluded.gateway_id AND processor_deposit_orders.currency=excluded.currency AND processor_deposit_orders.amount_minor=excluded.amount_minor AND processor_deposit_orders.quote_id IS NOT DISTINCT FROM excluded.quote_id AND processor_deposit_orders.created_by=excluded.created_by RETURNING id`,
      [t, id, client, i.quoteId ?? null, n.toString(), i.currency, g.id, p.principal.memberId],
    )
  ).rows[0];
  if (!r) fail('CONFLICT', 'Deposit command already identifies different terms.');
  return {
    orderId: id,
    metadata: { fsm_tenant: t, fsm_deposit_order: id },
    amountMinor: i.amountMinor,
    currency: i.currency,
  };
}
export interface RefundInput {
  commandId: string;
  paymentId: string;
  principalMinor: string;
  tipMinor: string;
  allocationId?: string | null;
  creditId?: string | null;
}
type RunStaff = <T>(write: boolean, work: (db: PoolClient, p: TrustedPolicyContext) => Promise<T>) => Promise<T>;
type RefundResult = {id:string; state:string; reference:string|null; reason?:string};
type Submission = {gateway: Gateway; order: RefundOrder};

async function reserveRefund(db: PoolClient, p: TrustedPolicyContext, i: RefundInput,
  balance: {gatewayId:string; currency:string; funds:bigint} | null): Promise<RefundResult | Submission> {
  const t = p.account.id,
    key = uuid(i.commandId),
    pay = uuid(i.paymentId),
    principal = amount(i.principalMinor, true),
    tip = amount(i.tipMinor, true);
  await financeTenant(db, t);
  const old = (await db.query('SELECT * FROM refunds WHERE tenant_id=$1 AND id=$2', [t, key])).rows[0];
  const r = (
    await db.query(
      `SELECT p.*,COALESCE(a.gateway_id,o.gateway_id) AS gateway,COALESCE(a.gateway_intent_ref,p.external_ref) intent, (p.method IN('ach','us_bank_account') OR a.channel='ach' OR pm.type='us_bank_account') AS bank_debit FROM payments p LEFT JOIN payment_attempts a ON(a.tenant_id,a.id)=(p.tenant_id,p.attempt_id) LEFT JOIN payment_methods pm ON(pm.tenant_id,pm.id)=(a.tenant_id,a.method_id)
 LEFT JOIN processor_deposit_orders o ON(o.tenant_id,o.payment_id)=(p.tenant_id,p.id) WHERE p.tenant_id=$1 AND p.id=$2 AND COALESCE(a.gateway_id,o.gateway_id) IS NOT NULL FOR UPDATE OF p`,
      [t, pay],
    )
  ).rows[0];
  if (!r) fail('NOT_FOUND', 'Original processor capture unavailable.');
  const g = await getGateway(db, t, r.gateway);
  if (!g.enabled) fail('CONFLICT', 'The original gateway is disconnected.');
  const alloc = i.allocationId ? uuid(i.allocationId) : null,
    credit = i.creditId ? uuid(i.creditId) : null;
  if ((alloc && credit) || (principal > 0n && !alloc && !credit))
    fail('INVALID_INPUT', 'Select the original invoice allocation or remaining credit.');
  const prior = (
    await db.query(
      `SELECT coalesce(sum(principal_minor),0)::text principal,coalesce(sum(tip_minor),0)::text tip FROM refunds WHERE tenant_id=$1 AND payment_id=$2 AND id<>$3 AND state NOT IN('paused','failed')`,
      [t, pay, key],
    )
  ).rows[0];
  // Inquiries do not withhold principal. A live or lost chargeback commits these
  // funds independently of refund allocations, including on legacy settlements.
  const disputed = (await db.query<{amount:string}>(
    `SELECT coalesce(sum(amount_minor),0)::text amount FROM payment_disputes
     WHERE tenant_id=$1 AND payment_id=$2 AND state IN ('needs_response','submitted','lost')`, [t,pay]
  )).rows[0].amount;
  const available =
      BigInt(r.principal_minor) + BigInt(r.tip_minor) - BigInt(prior.principal) - BigInt(prior.tip) - BigInt(disputed),
    requested = principal + tip;
  const replay = old && old.state !== 'paused';
  const evidence = {id:pay, customer:r.client_id, balance:replay ? requested : available, requested};
  await financialPermission(db,p,'FIN-068',true,evidence);
  if (alloc) await financialPermission(db,p,'FIN-069',true,evidence);
  if (
    old &&
    (old.payment_id !== pay ||
      old.allocation_id !== alloc ||
      old.credit_id !== credit ||
      old.principal_minor !== principal.toString() ||
      old.tip_minor !== tip.toString())
  )
    fail('CONFLICT', 'Refund request ID already identifies different terms.');
  const submission = {gateway:g, order:{id:key,intent:r.intent,currency:r.currency,principal:String(principal),tip:String(tip),allocation:alloc}};
  if (old?.state === 'queued') {
    // Stripe can prune an idempotency key after 24 hours. Keep uncertain funds reserved for reconciliation.
    if (Date.now() - new Date(old.requested_at).getTime() > 23 * 3600000)
      fail('CONFLICT','Confirm this outstanding refund with the processor.');
    return submission;
  }
  if (old && old.state !== 'paused') return { id: old.id, state: old.state, reference: old.provider_ref };
  if (requested > available) fail('CONFLICT','Refund exceeds the remaining undisputed payment amount.');
  if (
    principal > BigInt(r.principal_minor) - BigInt(prior.principal) ||
    tip > BigInt(r.tip_minor) - BigInt(prior.tip)
  )
    fail('CONFLICT', 'Refund exceeds remaining principal or tip.');
  if (alloc || credit) {
    const remaining = (
      await db.query(
        alloc
          ? `SELECT a.amount_minor-coalesce((SELECT sum(principal_minor) FROM refunds WHERE tenant_id=a.tenant_id AND allocation_id=a.id AND id<>$4 AND state NOT IN('failed','paused')),0) available FROM payment_allocations a WHERE a.tenant_id=$1 AND a.payment_id=$2 AND a.id=$3`
          : `SELECT c.original_minor-coalesce((SELECT sum(amount_minor) FROM credit_applications WHERE tenant_id=c.tenant_id AND credit_id=c.id AND release_entry_id IS NULL),0)-coalesce((SELECT sum(principal_minor) FROM refunds WHERE tenant_id=c.tenant_id AND credit_id=c.id AND id<>$4 AND state NOT IN('paused','failed')),0) available FROM client_credits c WHERE c.tenant_id=$1 AND c.payment_id=$2 AND c.id=$3`,
        [t, pay, alloc ?? credit, key],
      )
    ).rows[0];
    if (!remaining || BigInt(remaining.available) < principal)
      fail('CONFLICT', 'Selected allocation or credit lacks refundable principal.');
  }
  if (balance && (balance.gatewayId !== g.id || balance.currency !== r.currency))
    fail('CONFLICT','The original gateway changed.');
  if (!balance && !g.credentialRef.startsWith('simulator:')) fail('CONFLICT','Refresh the processor balance and retry.');
  const funds = balance?.funds ?? await settlementRail(g).available(db, g, r.currency);
  const holds=await pendingProcessorDebits(db,g,r.currency,key);
  const reserved=holds.refunds+holds.outbound;
  const awaitingBankPayout=r.bank_debit===true && !(await db.query(
    `SELECT FROM payout_components pc JOIN payouts po ON(po.tenant_id,po.id)=(pc.tenant_id,pc.payout_id)
     WHERE pc.tenant_id=$1 AND pc.payment_id=$2 AND pc.kind='payment' AND po.gateway_id=$3 AND po.state='paid'`,
    [t,pay,g.id])).rowCount;
  const state = awaitingBankPayout || funds - reserved - requested < BigInt(g.floor) ? 'paused' : 'queued';
  await db.query(
    `INSERT INTO refunds(tenant_id,id,payment_id,allocation_id,credit_id,principal_minor,tip_minor,state,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,id) DO UPDATE SET state=excluded.state,requested_at=now()`,
    [t, key, pay, alloc, credit, principal.toString(), tip.toString(), state, 'refund/' + key],
  );
  if (state === 'paused') return { id: key, state, reference: null, reason:awaitingBankPayout?'awaiting_bank_deposit':'negative_balance' };
  return submission;
}
export async function requestProcessorRefund(run: RunStaff, i: RefundInput, stripe = new StripeSettlements()): Promise<RefundResult> {
  const source = await run(false, async (db,p) => {
    const {rows} = await db.query(`SELECT coalesce(a.gateway_id,o.gateway_id) gateway,p.currency,p.client_id FROM payments p
      LEFT JOIN payment_attempts a ON (a.tenant_id,a.id)=(p.tenant_id,p.attempt_id)
      LEFT JOIN processor_deposit_orders o ON (o.tenant_id,o.payment_id)=(p.tenant_id,p.id)
      WHERE p.tenant_id=$1 AND p.id=$2`,[p.account.id,uuid(i.paymentId)]);
    if (!rows[0]?.gateway) fail('NOT_FOUND','Original processor capture unavailable.');
    const gateway = await getGateway(db,p.account.id,rows[0].gateway);
    const requested = amount(i.principalMinor,true) + amount(i.tipMinor,true);
    await financialPermission(db,p,'FIN-068',true,{id:i.paymentId,customer:rows[0].client_id,balance:requested,requested});
    const prior = (await db.query('SELECT state FROM refunds WHERE tenant_id=$1 AND id=$2',[p.account.id,uuid(i.commandId)])).rows[0];
    return {gateway,currency:String(rows[0].currency),replay:!!prior && prior.state !== 'paused'};
  });
  const local = source.gateway.credentialRef.startsWith('simulator:');
  const balance = local || source.replay ? null : {gatewayId:source.gateway.id,currency:source.currency,
    funds:await stripe.available(null,source.gateway,source.currency)};
  const reserved = await run(true,(db,p) => reserveRefund(db,p,i,balance));
  if (!('order' in reserved)) return reserved;
  const {gateway, order} = reserved;
  async function record(db: PoolClient, reference:string|null) {
    const {rows} = await db.query(`UPDATE refunds SET provider_ref=$3,state=$4
      WHERE tenant_id=$1 AND id=$2 AND state='queued' RETURNING id,state,provider_ref AS reference`,
      [gateway.tenantId,order.id,reference,reference ? 'submitted' : 'failed']);
    const row = rows[0] ?? (await db.query('SELECT id,state,provider_ref AS reference FROM refunds WHERE tenant_id=$1 AND id=$2',
      [gateway.tenantId,order.id])).rows[0];
    if (!row || (reference && row.reference !== reference)) fail('CONFLICT','Processor refund reference changed.');
    return row as RefundResult;
  }
  if (local) return run(true,async db => record(db,await settlementRail(gateway).refund(db,gateway,order)));
  let reference: string;
  try {
    reference = await stripe.refund(null,gateway,order);
  } catch (error) {
    if (error instanceof RefundRejected) await run(true,db => record(db,null));
    throw error;
  }
  return run(true,db => record(db,reference));
}
export async function processFacts(db: PoolClient, g: Gateway, event: ProcessorEvent, verifiedFacts?: Settlement[]) {
  const t = g.tenantId;
  await financeTenant(db, t, true);
  const seen = (
    await db.query(
      'SELECT object_ref FROM processor_events WHERE tenant_id=$1 AND gateway_id=$2 AND provider_event=$3',
      [t, g.id, event.id],
    )
  ).rows[0];
  if (seen && seen.object_ref !== event.data.object.id)
    fail('CONFLICT', 'Processor event changed its object.');
  if (
    seen &&
    !(
      await db.query(
        "SELECT FROM payment_disputes WHERE tenant_id=$1 AND provider_ref=$2 AND ledger_basis='legacy'",
        [t, seen.object_ref],
      )
    ).rowCount
  )
    return false;
  const eventKey = seen ? 'upgrade/' + event.id : event.id;
  const facts = verifiedFacts ?? await settlementRail(g).facts(db, g, event);
  await recordFacts(db, g, { ...event, id: eventKey }, facts);
  return true;
}

async function recordFacts(db: PoolClient, g: Gateway, event: ProcessorEvent, facts: Settlement[]) {
  const t = g.tenantId;
  for (const fact of facts) await apply(db, g, fact, event.id);
  const disputeState = facts.find((fact) => fact.kind === 'dispute')?.state;
  await db.query(
    'INSERT INTO processor_events(tenant_id,gateway_id,provider_event,kind,object_ref,observed_dispute_state) VALUES($1,$2,$3,$4,$5,$6)',
    [t, g.id, event.id, event.type, event.data.object.id, disputeState ?? null],
  );
}
interface RefundRow {
  id:string; payment_id:string; principal_minor:string; tip_minor:string; allocation_id:string|null; credit_id:string|null; state:string;
}
async function settleRefund(db:PoolClient,g:Gateway,pay:{id:string;client_id:string},r:RefundRow,
  f:{day:string;currency:string},journalRef:string) {
  const t = g.tenantId;
  const invoice = r.allocation_id ? (await db.query(
    `SELECT i.id,i.state,i.revision,h.entry_id AS writeoff FROM payment_allocations a
     JOIN invoices i ON(i.tenant_id,i.id)=(a.tenant_id,a.invoice_id)
     LEFT JOIN invoice_changes h ON(h.tenant_id,h.invoice_id,h.revision)=(i.tenant_id,i.id,i.revision)
     AND h.new_state='written_off' WHERE a.tenant_id=$1 AND a.id=$2 FOR UPDATE OF i`,
    [t,r.allocation_id]
  )).rows[0] : null;
  const entry = await postJournal(db, {tenantId:t,key:'processor/' + g.id + '/payment.refunded/' + journalRef,
    document:'payment/' + pay.id,event:'payment.refunded',date:f.day,externalSettlement:true,currency:f.currency,
    memo:'payment refunded',lines:[
    {
      account: r.credit_id ? 'client_credit_liability' : 'accounts_receivable',
      amount: BigInt(r.principal_minor),
      clientId: pay.client_id,
    },
    { account: 'tips_payable', amount: BigInt(r.tip_minor), clientId: pay.client_id },
    { account: 'processor_clearing', amount: -(BigInt(r.principal_minor) + BigInt(r.tip_minor)) },
  ]});
  await db.query("UPDATE refunds SET state='settled',entry_id=$3 WHERE tenant_id=$1 AND id=$2", [
    t,
    r.id,
    entry,
  ]);
  if (invoice?.state === 'written_off' && BigInt(r.principal_minor) > 0n) {
    if (!invoice.writeoff) fail('CONFLICT','The written-off invoice lacks its original journal.');
    await postJournal(db, {
      tenantId:t, key:'writeoff-refund/'+r.id, document:'invoice/'+invoice.id,
      event:'invoice.writeoff_adjusted', date:f.day, externalSettlement:true, currency:f.currency,
      memo:'Maintain write-off after principal refund', writeoffParentId:invoice.writeoff,
      lines:[
        {account:'bad_debt_expense',amount:BigInt(r.principal_minor),clientId:pay.client_id},
        {account:'accounts_receivable',amount:-BigInt(r.principal_minor),clientId:pay.client_id}
      ]
    });
  }
  if (r.allocation_id) {
    const reopened = (
      await db.query(
        `UPDATE invoices i SET state='issued',revision=i.revision+1 FROM payment_allocations a
     WHERE a.tenant_id=$1 AND a.id=$2 AND (i.tenant_id,i.id)=(a.tenant_id,a.invoice_id)
       AND i.state='paid' AND invoice_unallocated(i.tenant_id,i.id)>0 RETURNING i.id,i.revision`,
        [t, r.allocation_id],
      )
    ).rows[0];
    if (reopened) {
      await db.query(
        `INSERT INTO invoice_changes(tenant_id,invoice_id,revision,reason,entry_id,previous_state,new_state)
       VALUES($1,$2,$3,'Payment refunded',$4,'paid','issued')`,
        [t, reopened.id, reopened.revision, entry],
      );
    }
  }
  await storePaymentReceipt(db, t, pay.id, r.id);
  // Both callbacks and refund reservations lock the source payment. Each settled partial refund
  // advances its payment's refund stream even when the invoice was already reopened.
  const { version } = (
    await db.query<{ version: number }>(
      "SELECT count(*)::int AS version FROM refunds WHERE tenant_id=$1 AND payment_id=$2 AND state='settled'",
      [t, pay.id],
    )
  ).rows[0]!;
  await emitMoneyEvent(db, t, 'payment.refunded', 'payment', pay.id, version, {
    paymentId: pay.id,
    refundId: r.id,
    journalId: entry,
  });
}

export async function adoptDashboardRefund(db:PoolClient, tenantId:string, gatewayId:string, refundRef:string,
  paymentIntentRef:string, amountMinor:string, currency:string, settledDay:string) {
  const total = amount(amountMinor);
  if (!/^re_[A-Za-z0-9]+$/.test(refundRef)) fail('INVALID_INPUT','Invalid processor refund reference.');
  await financeTenant(db,tenantId,true);
  const g = await getGateway(db,tenantId,gatewayId);
  const pay = await receipt(db,g,paymentIntentRef);
  if (pay.currency !== currency) fail('CONFLICT','Refund currency differs from the payment.');
  const prefix = 'dashboard/' + refundRef + '/';
  const existing = (await db.query<RefundRow>(`SELECT * FROM refunds WHERE tenant_id=$1
    AND (provider_ref=$2 OR starts_with(idempotency_key,$3)) ORDER BY provider_ref NULLS LAST,id`,[tenantId,refundRef,prefix])).rows;
  if (existing.length) {
    if (existing.some(r => r.payment_id !== pay.id) ||
        existing.reduce((sum,r) => sum + BigInt(r.principal_minor) + BigInt(r.tip_minor),0n) !== total)
      fail('CONFLICT','Refund differs from the original payment or amount.');
    for (const r of existing) if (r.state !== 'settled') await settleRefund(db,g,pay,r,{currency,day:settledDay},refundRef);
    return {refundId:existing[0].id};
  }
  const used = (await db.query(`SELECT coalesce(sum(tip_minor),0) tip,coalesce(sum(principal_minor),0) principal
    FROM refunds WHERE tenant_id=$1 AND payment_id=$2 AND state NOT IN ('failed','paused')`,[tenantId,pay.id])).rows[0];
  const principal = BigInt(pay.principal_minor) - BigInt(used.principal);
  const tips = BigInt(pay.tip_minor) - BigInt(used.tip);
  if (total > principal + tips) fail('CONFLICT','Refund exceeds the remaining capture.');
  const sources = (await db.query<{allocation:string|null;credit:string|null;available:string}>(`
    WITH used AS (SELECT allocation_id,credit_id,sum(principal_minor) n FROM refunds WHERE tenant_id=$1 AND payment_id=$2
      AND state NOT IN ('failed','paused') GROUP BY allocation_id,credit_id),
    slices AS (
      SELECT a.id allocation,NULL::uuid credit,a.amount_minor original,a.amount_minor-coalesce(u.n,0) available
      FROM payment_allocations a LEFT JOIN used u ON u.allocation_id=a.id WHERE a.tenant_id=$1 AND a.payment_id=$2
      UNION ALL SELECT NULL,c.id,c.original_minor,c.original_minor-coalesce(u.n,0)-coalesce((SELECT sum(amount_minor)
        FROM credit_applications ca WHERE ca.tenant_id=$1 AND ca.credit_id=c.id AND ca.release_entry_id IS NULL),0)
      FROM client_credits c LEFT JOIN used u ON u.credit_id=c.id WHERE c.tenant_id=$1 AND c.payment_id=$2)
    SELECT allocation,credit,available FROM slices UNION ALL
    SELECT NULL,NULL,$3::bigint-coalesce(sum(original),0)-coalesce((SELECT n FROM used WHERE allocation_id IS NULL AND credit_id IS NULL),0)
      FROM slices ORDER BY allocation NULLS LAST,credit NULLS LAST`,[tenantId,pay.id,pay.principal_minor])).rows;
  const slices: {allocation:string|null;credit:string|null;principal:bigint;tip:bigint}[] = [];
  let remaining = total;
  for (const source of sources) {
    const available = BigInt(source.available);
    if (remaining === 0n || available <= 0n) continue;
    const n = remaining < available ? remaining : available;
    slices.push({...source,principal:n,tip:0n});
    remaining -= n;
  }
  if (remaining > tips) fail('CONFLICT','Refund exceeds refundable allocations and unapplied credit.');
  if (!slices.length) slices.push({allocation:null,credit:null,principal:0n,tip:0n});
  slices[0].tip = remaining;
  let refundId = '';
  for (const [index,slice] of slices.entries()) {
    const r = (await db.query<RefundRow>(`INSERT INTO refunds(tenant_id,payment_id,allocation_id,credit_id,principal_minor,
      tip_minor,state,provider_ref,idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,'submitted',$7,$8) RETURNING *`,
      [tenantId,pay.id,slice.allocation,slice.credit,String(slice.principal),String(slice.tip),index ? null : refundRef,prefix+index])).rows[0];
    if (!index) refundId = r.id;
    await settleRefund(db,g,pay,r,{currency,day:settledDay},index ? refundRef+'/'+index : refundRef);
  }
  return {refundId};
}
async function apply(db: PoolClient, g: Gateway, f: Settlement, eventId: string) {
  const t = g.tenantId,
    post = (event: string, doc: string, lines: Posting[]) =>
      postJournal(db, {
        tenantId: t,
        key: 'processor/' + g.id + '/' + event + '/' + f.id,
        document: doc,
        event,
        date: f.day,
        externalSettlement: true,
        currency: f.currency,
        memo: event.replaceAll('.', ' '),
        lines,
      });
  if (f.kind === 'deposit') {
    const o = (
      await db.query(
        'SELECT * FROM processor_deposit_orders WHERE tenant_id=$1 AND id=$2 AND gateway_id=$3 FOR UPDATE',
        [t, uuid(f.orderId), g.id],
      )
    ).rows[0];
    if (!o || o.amount_minor !== f.gross || o.currency !== f.currency)
      fail('CONFLICT', 'Deposit receipt differs from its authorized customer or amount.');
    if (o.payment_id) {
      const old = await receipt(db, g, f.intent);
      if (old.payment_id !== o.payment_id)
        fail('CONFLICT', 'Deposit order already has another captured payment.');
      return;
    }
    const pay = randomUUID(),
      credit = randomUUID(),
      d = { clientId: o.client_id },
      n = amount(f.gross),
      entry = await post('deposit.captured', 'credit/' + credit, [
        { ...d, account: 'processor_clearing', amount: n },
        { ...d, account: 'client_credit_liability', amount: -n },
      ]);
    await db.query(
      "INSERT INTO payments(tenant_id,id,client_id,currency,principal_minor,method,external_ref,posted_entry_id,received_at) VALUES($1,$2,$3,$4,$5,'card',$6,$7,$8::date)",
      [t, pay, o.client_id, o.currency, n.toString(), f.intent, entry, f.day],
    );
    await db.query(
      "INSERT INTO client_credits(tenant_id,id,client_id,payment_id,quote_id,kind,currency,original_minor,entry_id) VALUES($1,$2,$3,$4,$5,'deposit',$6,$7,$8)",
      [t, credit, o.client_id, pay, o.quote_id, f.currency, n.toString(), entry],
    );
    await db.query(
      'UPDATE processor_deposit_orders SET payment_id=$3,credit_id=$4 WHERE tenant_id=$1 AND id=$2',
      [t, o.id, pay, credit],
    );
    await storePaymentReceipt(db, t, pay);
    return;
  }
  if (f.kind === 'payout') {
    if(f.order){const {postInstantPayout}=await import('./payment-payouts.ts');return postInstantPayout(db,g,f);}
    const existing = (
      await db.query(
        'SELECT state,net_minor FROM payouts WHERE tenant_id=$1 AND gateway_id=$2 AND provider_ref=$3',
        [t, g.id, f.id],
      )
    ).rows[0];
    if (existing?.state === 'paid') {
      if (existing.net_minor !== f.net) fail('CONFLICT', 'Payout amount changed.');
      return;
    }
    const parts: {
        kind: string;
        payment: string | null;
        refund: string | null;
        amount: bigint;
        ref: string;
      }[] = [],
      bank = BigInt(f.net);
    let instant = 0n;
    for (const pt of f.parts) {
      const n = BigInt(pt.gross),
        fee = BigInt(pt.fee);
      if (pt.kind === 'charge') {
        const pay = await receipt(db, g, pt.source);
        if (pay.currency !== f.currency || BigInt(pay.principal_minor) + BigInt(pay.tip_minor) !== n)
          fail('CONFLICT', 'Payout charge differs from captured principal and tip.');
        parts.push({
          kind: 'payment',
          payment: pay.id,
          refund: null,
          amount: BigInt(pay.principal_minor),
          ref: pt.balanceRef,
        });
        if (BigInt(pay.tip_minor))
          parts.push({
            kind: 'tip',
            payment: pay.id,
            refund: null,
            amount: BigInt(pay.tip_minor),
            ref: pt.balanceRef,
          });
        if (fee) {
          await apply(db, g, {
            kind: 'fee',
            id: pt.balanceRef,
            intent: pt.source,
            amount: fee.toString(),
            currency: f.currency,
            day: f.day,
          },eventId);
          parts.push({
            kind: 'processor_fee',
            payment: pay.id,
            refund: null,
            amount: -fee,
            ref: pt.balanceRef,
          });
        }
      } else if (pt.kind === 'refund') {
        if (pt.refund) await apply(db,g,pt.refund,eventId);
        else if (pt.paymentIntentRef) await adoptDashboardRefund(db,t,g.id,pt.source,pt.paymentIntentRef,String(-n),f.currency,f.day);
        const rows = (await db.query<RefundRow>(`SELECT r.* FROM refunds r JOIN payments p ON(p.tenant_id,p.id)=(r.tenant_id,r.payment_id)
          LEFT JOIN payment_attempts a ON(a.tenant_id,a.id)=(p.tenant_id,p.attempt_id)
          LEFT JOIN processor_deposit_orders o ON(o.tenant_id,o.payment_id)=(p.tenant_id,p.id)
          WHERE r.tenant_id=$1 AND (r.provider_ref=$2 OR starts_with(r.idempotency_key,'dashboard/' || $2 || '/'))
          AND r.state='settled' AND coalesce(a.gateway_id,o.gateway_id)=$3 AND p.currency=$4`,[t,pt.source,g.id,f.currency])).rows;
        if (!rows.length || fee || rows.reduce((sum,r) => sum - BigInt(r.principal_minor) - BigInt(r.tip_minor),0n) !== n)
          fail('CONFLICT','Payout refund differs from its settled allocation.');
        for (const r of rows) parts.push({kind:'refund',payment:r.payment_id,refund:r.id,
          amount:-(BigInt(r.principal_minor)+BigInt(r.tip_minor)),ref:pt.balanceRef});
      } else if (pt.kind === 'instant_fee') {
        instant += -(n - fee);
        parts.push({ kind: 'instant_fee', payment: null, refund: null, amount: n - fee, ref: pt.balanceRef });
      } else if (pt.kind === 'dispute') {
        const dp = (
          await db.query(
            `SELECT d.payment_id FROM payment_disputes d JOIN processor_dispute_movements m
             ON(m.tenant_id,m.dispute_id)=(d.tenant_id,d.id) WHERE d.tenant_id=$1 AND d.provider_ref=$2
             AND m.gateway_id=$3 AND m.provider_ref=$4 AND m.gross_minor=$5 AND m.fee_minor=$6`,
            [t, pt.source,g.id,pt.balanceRef,pt.gross,pt.fee],
          )
        ).rows[0];
        if (!dp)
          fail('CONFLICT', 'Dispute payout lacks a matching dispute.');
        parts.push({
          kind: 'dispute',
          payment: dp.payment_id,
          refund: null,
          amount: n - fee,
          ref: pt.balanceRef,
        });
      } else if (pt.kind === 'repayment') {
        const matches = (
          await db.query(
            `SELECT r.id,r.principal_minor,r.fee_minor FROM funding_repayments r JOIN funding_offers o ON(o.tenant_id,o.id)=(r.tenant_id,r.offer_id) JOIN journal_entries j ON(j.tenant_id,j.id)=(r.tenant_id,r.entry_id) WHERE r.tenant_id=$1 AND r.provider_ref=$2 AND o.provider='capital' AND o.accepted_at IS NOT NULL AND o.currency=$3 AND j.currency=$3 AND j.posted`,
            [t, pt.source, f.currency],
          )
        ).rows;
        if (
          matches.length !== 1 ||
          n >= 0n ||
          fee !== 0n ||
          -n !== BigInt(matches[0].principal_minor) + BigInt(matches[0].fee_minor)
        )
          fail('CONFLICT', 'Capital repayment differs from its posted contract allocation.');
        parts.push({ kind: 'repayment', payment: null, refund: null, amount: n, ref: pt.balanceRef });
      } else
        fail(
          'CONFLICT',
          'The processor adjustment requires a corresponding posted settlement before payout.',
        );
    }
    if (parts.reduce((a, x) => a + x.amount, 0n) !== bank || !parts.some(part => part.amount !== 0n))
      fail('CONFLICT', 'Payout components do not reconcile to the bank amount.');
    if (
      (
        await db.query(
          'SELECT FROM payout_components WHERE tenant_id=$1 AND provider_balance_ref=ANY($2::text[])',
          [t, parts.map((pt) => pt.ref)],
        )
      ).rowCount
    )
      fail('CONFLICT', 'A balance transaction already belongs to another payout.');
    const id = randomUUID(),
      entry = await post('payout.paid', 'payout/' + id, [
        { account: 'settlement_bank', amount: bank },
        { account: 'processor_fees', amount: instant },
        // For a zero movement, show the offsetting gross clearing entries from the settlement.
        ...(bank === 0n && instant === 0n
          ? parts.filter(part => part.amount !== 0n).map(part => ({account:'processor_clearing' as const,amount:-part.amount}))
          : [{account:'processor_clearing' as const,amount:-(bank + instant)}]),
      ]);
    await db.query(
      "INSERT INTO payouts(tenant_id,id,gateway_id,provider_ref,speed,currency,net_minor,instant_fee_minor,arrival_on,state,entry_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'paid',$10)",
      [t, id, g.id, f.id, f.speed, f.currency, bank.toString(), instant.toString(), f.day, entry],
    );
    for (const pt of parts)
      await db.query(
        'INSERT INTO payout_components(tenant_id,payout_id,payment_id,refund_id,kind,amount_minor,provider_balance_ref) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [t, id, pt.payment, pt.refund, pt.kind, pt.amount.toString(), pt.ref],
      );
    await emitMoneyEvent(db, t, 'payout.paid', 'payout', id, 1, {
      payoutId: id,
      netMinor: f.net,
      currency: f.currency,
      journalId: entry,
    });
    return;
  }
  if (f.kind === 'refund' && f.unlinked) {
    await adoptDashboardRefund(db,t,g.id,f.refundRef,f.paymentIntentRef,f.amountMinor,f.currency,f.day);
    return;
  }
  const pay = await receipt(db, g, f.intent);
  if (pay.currency !== f.currency) fail('CONFLICT', 'Processor currency differs from the original payment.');
  if (f.kind === 'fee') {
    const old = (
      await db.query(
        'SELECT amount_minor,payment_id FROM processor_fees WHERE tenant_id=$1 AND gateway_id=$2 AND provider_ref=$3',
        [t, g.id, f.id],
      )
    ).rows[0];
    if (old) {
      if (old.payment_id !== pay.id || old.amount_minor !== f.amount)
        fail('CONFLICT', 'Fee differs from the recorded amount.');
      return;
    }
    const n = amount(f.amount),
      entry = await post('processor.fee', 'payment/' + pay.id, [
        { account: 'processor_fees', amount: n },
        { account: 'processor_clearing', amount: -n },
      ]);
    await db.query(
      'INSERT INTO processor_fees(tenant_id,gateway_id,payment_id,provider_ref,amount_minor,currency,entry_id,charged_on) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [t, g.id, pay.id, f.id, f.amount, f.currency, entry, f.day],
    );
    return;
  }
  if (f.kind === 'refund') {
    const r = (
      await db.query(
        'SELECT * FROM refunds WHERE tenant_id=$1 AND payment_id=$2 AND id=$3 AND (provider_ref=$4 OR (state=\'queued\' AND provider_ref IS NULL)) FOR UPDATE',
        [t, pay.id, uuid(f.request ?? ''), f.id],
      )
    ).rows[0];
    if (
      !r ||
      r.principal_minor !== f.principal ||
      r.tip_minor !== f.tip ||
      r.allocation_id !== f.allocation ||
      BigInt(f.amount) !== BigInt(f.principal) + BigInt(f.tip)
    )
      fail('CONFLICT', 'Refund differs from the reserved allocation.');
    if (r.state === 'settled') return;
    if (!r.provider_ref) await db.query('UPDATE refunds SET provider_ref=$3 WHERE tenant_id=$1 AND id=$2',[t,r.id,f.id]);
    await settleRefund(db,g,pay,r,f,f.id);
    return;
  }
  await applyDispute(db,g,f,pay,eventId);
}
export async function reconciliation(db: PoolClient, p: TrustedPolicyContext) {
  await financialPermission(db, p, 'FIN-072');
  const t = p.account.id;
  const payments = (
    await db.query(
      `SELECT p.id,p.client_id AS "clientId",p.principal_minor::text principal,p.tip_minor::text tip,p.currency,p.external_ref AS reference,
 coalesce((SELECT sum(amount_minor) FROM processor_fees f WHERE f.tenant_id=p.tenant_id AND f.payment_id=p.id),0)::text fee,
 coalesce((SELECT sum(principal_minor+tip_minor) FROM refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND state='settled'),0)::text refunded,
 coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'number',i.number,'availableMinor',(a.amount_minor-coalesce((SELECT sum(r.principal_minor) FROM refunds r WHERE r.tenant_id=a.tenant_id AND r.allocation_id=a.id AND r.state NOT IN('failed','paused')),0))::text) ORDER BY i.number) FROM payment_allocations a JOIN invoices i ON(i.tenant_id,i.id)=(a.tenant_id,a.invoice_id) WHERE a.tenant_id=p.tenant_id AND a.payment_id=p.id),'[]') AS "allocationDetails",
 ARRAY(SELECT a.id FROM payment_allocations a WHERE a.tenant_id=p.tenant_id AND a.payment_id=p.id) allocations,ARRAY(SELECT cc.id FROM client_credits cc WHERE cc.tenant_id=p.tenant_id AND cc.payment_id=p.id) AS credits,
 (p.attempt_id IS NOT NULL OR EXISTS(SELECT FROM processor_deposit_orders o WHERE o.tenant_id=p.tenant_id AND o.payment_id=p.id)) AS processor FROM payments p WHERE p.tenant_id=$1 ORDER BY received_at DESC,id LIMIT 250`,
      [t],
    )
  ).rows;
  const payouts = await payoutHistory(db, p);
  const deposits = (
    await db.query(
      'SELECT id,payment_id AS "paymentId",credit_id AS "creditId" FROM processor_deposit_orders WHERE tenant_id=$1',
      [t],
    )
  ).rows;
  const disputes = (
    await db.query(
      `SELECT id,provider_ref AS reference,payment_id AS "paymentId",state,amount_minor::text amount,fee_minor::text fee,(SELECT currency FROM payments p WHERE (p.tenant_id,p.id)=(payment_disputes.tenant_id,payment_disputes.payment_id)) AS currency,
       (SELECT COALESCE(sum(fee_minor),0)::text FROM processor_dispute_movements m WHERE (m.tenant_id,m.dispute_id)=(payment_disputes.tenant_id,payment_disputes.id)) AS "netFeeMinor",
       evidence_due_at AS due,ledger_basis AS "ledgerBasis", review_message AS "reviewMessage", loss_minor::text AS "lossMinor",
       (SELECT COALESCE(-sum(gross_minor),0)::text FROM processor_dispute_movements m WHERE (m.tenant_id,m.dispute_id)=(payment_disputes.tenant_id,payment_disputes.id)) AS "withheldMinor" FROM payment_disputes WHERE tenant_id=$1`,
      [t],
    )
  ).rows;
  return { payments, payouts, deposits, disputes };
}
export async function simulatorEvent(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    kind: 'deposit' | 'fee' | 'payout' | 'dispute';
    commandId: string;
    orderId?: string;
    paymentId?: string;
    amountMinor?: string;
    day: string;
    paymentIds?: string[];
    refundIds?: string[];
    disputeId?: string;
    disputeState?: DisputeState;
    disputeMovements?: DisputeMovement[];
  },
) {
  await financialPermission(db, p, 'FIN-072');
  const g = await getGateway(db, p.account.id),
    t = g.tenantId,
    key = uuid(i.commandId);
  if (!/^\d{4}-\d\d-\d\d$/.test(i.day) || !g.credentialRef.startsWith('simulator:'))
    fail('INVALID_INPUT', 'Local settlement sandbox and ISO date required.');
  let fact: Settlement;
  const find = async (id: string) => {
    const data = (
      await db.query('SELECT external_ref FROM payments WHERE tenant_id=$1 AND id=$2', [t, uuid(id)])
    ).rows[0];
    if (!data?.external_ref) fail('NOT_FOUND', 'Processor receipt unavailable.');
    return receipt(db, g, data.external_ref);
  };
  if (i.kind === 'deposit') {
    const o = (
      await db.query(
        'SELECT amount_minor,currency FROM processor_deposit_orders WHERE tenant_id=$1 AND id=$2 AND gateway_id=$3',
        [t, uuid(i.orderId ?? ''), g.id],
      )
    ).rows[0];
    if (!o) fail('NOT_FOUND', 'Deposit order unavailable.');
    fact = {
      kind: 'deposit',
      id: 'ch_sim' + key.replaceAll('-', ''),
      orderId: i.orderId!,
      intent: 'pi_sim' + key.replaceAll('-', ''),
      currency: o.currency,
      gross: o.amount_minor,
      day: i.day,
    };
  } else if (i.kind === 'fee' || i.kind === 'dispute') {
    const pay = await find(i.paymentId ?? ''),
      n = amount(i.amountMinor ?? '').toString();
    let disputeRef = 'dp_sim' + key;
    let previousMovements: DisputeMovement[] = [];
    if (i.kind === 'dispute') {
      if (i.disputeState && !['inquiry_needs_response','inquiry_submitted','inquiry_closed','needs_response','submitted','won','lost','prevented','withdrawn'].includes(i.disputeState))
        fail('INVALID_INPUT', 'Unknown dispute state.');
      if (i.disputeId) {
        const prior = (
          await db.query(
            'SELECT provider_ref FROM payment_disputes WHERE tenant_id=$1 AND id=$2 AND payment_id=$3',
            [t, uuid(i.disputeId), pay.id],
          )
        ).rows[0];
        if (!prior) fail('NOT_FOUND', 'Dispute does not belong to this payment.');
        disputeRef = prior.provider_ref;
        if (!i.disputeMovements) {
          const priorDelivery = (await db.query<{movements:DisputeMovement[]|null}>(
            "SELECT payload->'movements' AS movements FROM processor_sim_settlements WHERE tenant_id=$1 AND gateway_id=$2 AND provider_ref=$3 AND delivery_key=$4",
            [t,g.id,disputeRef,key],
          )).rows[0];
          previousMovements = priorDelivery?.movements ?? await knownDisputeMovements(db,t,i.disputeId);
        }
      }
    }
    fact =
      i.kind === 'fee'
        ? {
            kind: i.kind,
            id: 'bt_sim' + pay.id,
            intent: pay.external_ref,
            currency: pay.currency,
            amount: n,
            day: i.day,
          }
        : {
            kind: 'dispute',
            id: disputeRef,
            intent: pay.external_ref,
            currency: pay.currency,
            amount: n,
            fee: '0',
            state: i.disputeState ?? 'needs_response',
            movements: i.disputeMovements ?? simulatedDisputeMovements(disputeRef,i.disputeState ?? 'needs_response',n,'0',i.day,previousMovements),
            due: i.day + 'T23:59:59Z',
            day: i.day,
          };
  } else if (i.kind === 'payout') {
    const parts: Part[] = [];
    let currency: string | undefined,
      net = 0n;
    for (const id of i.paymentIds ?? []) {
      const pay = await find(id);
      if (currency && currency !== pay.currency) fail('CONFLICT', 'Mixed payout currency.');
      currency = pay.currency;
      const fee = (
        await db.query(
          'SELECT provider_ref,amount_minor FROM processor_fees WHERE tenant_id=$1 AND payment_id=$2',
          [t, pay.id],
        )
      ).rows;
      if (fee.length > 1) fail('CONFLICT', 'Select a single captured balance transaction.');
      const gross = BigInt(pay.principal_minor) + BigInt(pay.tip_minor),
        n = BigInt(fee[0]?.amount_minor ?? 0);
      net += gross - n;
      parts.push({
        kind: 'charge',
        source: pay.external_ref,
        balanceRef: fee[0]?.provider_ref ?? 'bt_sim' + pay.id,
        gross: gross.toString(),
        fee: n.toString(),
      });
    }
    for (const id of i.refundIds ?? []) {
      const r = (
        await db.query(
          "SELECT r.provider_ref,r.principal_minor,r.tip_minor,p.currency FROM refunds r JOIN payments p ON (p.tenant_id,p.id)=(r.tenant_id,r.payment_id) WHERE r.tenant_id=$1 AND r.id=$2 AND r.state='settled'",
          [t, uuid(id)],
        )
      ).rows[0];
      if (!r) fail('CONFLICT', 'Refund has not settled.');
      if (currency && currency !== r.currency) fail('CONFLICT','Mixed payout currency.');
      currency = r.currency;
      const n = -(BigInt(r.principal_minor) + BigInt(r.tip_minor));
      net += n;
      parts.push({
        kind: 'refund',
        source: r.provider_ref,
        balanceRef: 'bt_sim_re' + id,
        gross: n.toString(),
        fee: '0',
      });
    }
    if (!currency || new Set(parts.map((x) => x.balanceRef)).size !== parts.length)
      fail('INVALID_INPUT', 'Select distinct settled items for the payout.');
    fact = {
      kind: 'payout',
      id: 'po_sim' + key,
      currency: currency!,
      net: net.toString(),
      day: i.day,
      speed: 'standard',
      parts,
    };
  } else fail('INVALID_INPUT', 'Unsupported simulator event.');
  const eventId = await simulateSettlement(db, g, fact!, i.kind === 'dispute' && i.disputeId ? key : '');
  return { eventId, gatewayId: g.id, reference: fact!.id };
}
export async function drainSimulatedSettlement(
  pool: Pool,
  t: string,
  origin: string,
  transport: typeof fetch = fetch,
) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const e = (
      await db.query(
        `SELECT s.id,s.gateway_id,s.kind,s.provider_ref,g.merchant_ref,g.settlement_callback_key FROM processor_sim_settlements s JOIN payment_gateways g ON(g.tenant_id,g.id)=(s.tenant_id,s.gateway_id) WHERE s.tenant_id=$1 AND s.delivered_at IS NULL AND g.credential_ref LIKE 'simulator:%' ORDER BY CASE s.kind WHEN 'deposit' THEN 0 WHEN 'fee' THEN 1 WHEN 'refund' THEN 2 WHEN 'dispute' THEN 3 ELSE 4 END,s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`,
        [t],
      )
    ).rows[0];
    if (!e) {
      await db.query('COMMIT');
      return false;
    }
    const raw = JSON.stringify({
        id: e.id,
        type: 'simulator.' + e.kind,
        account: e.merchant_ref,
        data: { object: { id: e.provider_ref } },
      }),
      timestamp = Math.floor(Date.now() / 1000),
      signature = createHmac('sha256', e.settlement_callback_key)
        .update(timestamp + '.' + raw)
        .digest('hex');
    const res = await transport(new URL('/v1/settlements/' + t + '/' + e.gateway_id + '/webhook', origin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fsm-settlement-signature': 't=' + timestamp + ',v1=' + signature,
      },
      body: raw,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error('Settlement callback was not accepted.');
    await db.query('UPDATE processor_sim_settlements SET delivered_at=now() WHERE tenant_id=$1 AND id=$2', [
      t,
      e.id,
    ]);
    await db.query('COMMIT');
    return true;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}

export async function payoutHistory(db: PoolClient, p: TrustedPolicyContext) {
  await financialPermission(db, p, 'FIN-070');
  const t = p.account.id;
  const payouts = (
    await db.query(
      `SELECT p.id,p.provider_ref AS reference,p.net_minor::text net,p.currency,p.state,to_char(p.arrival_on,'YYYY-MM-DD') AS day,coalesce((SELECT jsonb_agg(jsonb_build_object('kind',c.kind,'amount',c.amount_minor::text,'paymentId',c.payment_id,'refundId',c.refund_id,'reference',c.provider_balance_ref) ORDER BY c.kind,c.id) FROM payout_components c WHERE c.tenant_id=p.tenant_id AND c.payout_id=p.id),'[]') parts FROM payouts p WHERE tenant_id=$1 ORDER BY arrival_on DESC,id LIMIT 250`,
      [t],
    )
  ).rows;
  return payouts;
}

async function authorizedDispute(db: PoolClient, p: TrustedPolicyContext, disputeId: string) {
  const t = p.account.id;
  await financeTenant(db, t);
  const row = (
    await db.query(
      `SELECT d.*,p.client_id,COALESCE(a.gateway_id,o.gateway_id) AS gateway FROM payment_disputes d
 JOIN payments p ON(p.tenant_id,p.id)=(d.tenant_id,d.payment_id) LEFT JOIN payment_attempts a ON(a.tenant_id,a.id)=(p.tenant_id,p.attempt_id)
 LEFT JOIN processor_deposit_orders o ON(o.tenant_id,o.payment_id)=(p.tenant_id,p.id)
 WHERE d.tenant_id=$1 AND d.id=$2 FOR UPDATE OF d`,
      [t, disputeId],
    )
  ).rows[0];
  if (!row?.gateway) fail('NOT_FOUND', 'The original processor dispute is unavailable.');
  await financialPermission(db, p, 'FIN-073', true, {
    id: row.payment_id,
    customer: row.client_id,
    balance: 0n,
    requested: 0n,
  });
  return row;
}
export async function refreshProcessorDispute(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; disputeId: string },
) {
  const t = p.account.id,
    key = 'manual-dispute/' + uuid(i.commandId);
  const row = await authorizedDispute(db, p, uuid(i.disputeId));
  const gateway = await getGateway(db, t, row.gateway);
  const old = (
    await db.query(
      'SELECT object_ref FROM processor_events WHERE tenant_id=$1 AND gateway_id=$2 AND provider_event=$3',
      [t, gateway.id, key],
    )
  ).rows[0];
  if (old) {
    if (old.object_ref !== row.provider_ref)
      fail('CONFLICT', 'Refresh command identifies another dispute.');
    return true;
  }
  const request: ProcessorEvent = {
    id: key,
    created: Math.floor(Date.now() / 1000),
    type: 'charge.dispute.updated',
    account: gateway.merchantRef,
    data: { object: { id: row.provider_ref } },
  };
  let sourceEvent = request;
  if (gateway.credentialRef.startsWith('simulator:')) {
    const local = (
      await db.query(
        `SELECT s.id FROM processor_sim_settlements s JOIN processor_events e ON(e.tenant_id,e.gateway_id,e.provider_event)=(s.tenant_id,s.gateway_id,s.id::text)
       WHERE s.tenant_id=$1 AND s.gateway_id=$2 AND s.provider_ref=$3 AND s.kind='dispute'
       ORDER BY e.received_at DESC,s.id DESC LIMIT 1`,
        [t, gateway.id, row.provider_ref],
      )
    ).rows[0];
    if (!local)
      fail(
        'CONFLICT',
        'The provider has no retrievable balance history. Reconcile the processor statement.',
      );
    sourceEvent = { ...request, id: local.id };
  }
  const facts = await settlementRail(gateway).facts(db, gateway, sourceEvent);
  await recordFacts(db, gateway, { ...request, type: 'staff.dispute.refresh' }, facts);
  return true;
}
export async function submitDisputeEvidence(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    commandId: string;
    disputeId: string;
    customerName?: string;
    serviceDate?: string;
    description: string;
  },
) {
  const t = p.account.id,
    key = uuid(i.commandId),
    disputeId = uuid(i.disputeId);
  const row = await authorizedDispute(db, p, disputeId);
  const fields: Record<string, string> = { product_description: i.description.trim() };
  if (!fields.product_description || fields.product_description.length > 2000)
    fail('INVALID_INPUT', 'Describe the service in up to 2,000 characters.');
  if (i.customerName?.trim()) {
    if (i.customerName.length > 200) fail('INVALID_INPUT', 'Customer name is too long.');
    fields.customer_name = i.customerName.trim();
  }
  if (i.serviceDate) {
    if (!/^\d{4}-\d\d-\d\d$/.test(i.serviceDate)) fail('INVALID_INPUT', 'Enter an ISO service date.');
    fields.service_date = i.serviceDate;
  }
  const old = (
    await db.query(
      'SELECT id,dispute_id,evidence=$3::jsonb AS same FROM processor_dispute_submissions WHERE tenant_id=$1 AND id=$2',
      [t, key, fields],
    )
  ).rows[0];
  if (old) {
    if (old.dispute_id !== disputeId || !old.same)
      fail('CONFLICT', 'The evidence command identifies another submission.');
    return true;
  }
  if (
    !['needs_response', 'inquiry_needs_response'].includes(row.state) ||
    new Date(row.evidence_due_at).valueOf() <= Date.parse(p.asOf)
  )
    fail('CONFLICT', 'The dispute is closed or the evidence deadline has passed.');
  const gateway = await getGateway(db, t, row.gateway);
  const stage = row.state === 'inquiry_needs_response' ? 'inquiry' : 'dispute';
  await settlementRail(gateway).evidence(gateway, row.provider_ref, fields, stage);
  await db.query(
    'INSERT INTO processor_dispute_submissions(tenant_id,id,dispute_id,submitted_by,evidence,stage) VALUES($1,$2,$3,$4,$5,$6)',
    [t, key, disputeId, p.principal.memberId, fields, stage],
  );
  await db.query('UPDATE payment_disputes SET state=$3 WHERE tenant_id=$1 AND id=$2', [
    t,
    disputeId,
    stage === 'inquiry' ? 'inquiry_submitted' : 'submitted',
  ]);
  return true;
}
