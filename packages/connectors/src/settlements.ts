import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { connectedStripe } from './stripe-connect.ts';
import type { Merchant } from './wallet.ts';
export interface ProcessorEvent {
  id: string;
  type: string;
  account: string;
  data: { object: { id: string } };
}
export interface ChargeProof {
  intent: string;
  currency: string;
  gross: string;
}
export type Settlement =
  | {
      kind: 'deposit';
      id: string;
      intent: string;
      orderId: string;
      currency: string;
      gross: string;
      day: string;
    }
  | { kind: 'fee'; id: string; intent: string; currency: string; amount: string; day: string }
  | {
      kind: 'refund';
      id: string;
      intent: string;
      currency: string;
      amount: string;
      principal: string;
      tip: string;
      allocation: string | null;
      request: string | null;
      day: string;
    }
  | {
      kind: 'payout';
      id: string;
      currency: string;
      net: string;
      day: string;
      speed: 'standard' | 'instant';
      parts: Part[];
      order?:{id:string;destination:string;fee:string;status:'paid'|'failed'|'cancelled'};
    }
  | {
      kind: 'dispute';
      id: string;
      intent: string;
      currency: string;
      amount: string;
      fee: string;
      state: 'needs_response' | 'submitted' | 'won' | 'lost' | 'withdrawn';
      due: string;
      day: string;
    };
export type Part = {
  kind: 'charge' | 'refund' | 'dispute' | 'repayment' | 'adjustment' | 'instant_fee';
  source: string;
  balanceRef: string;
  gross: string;
  fee: string;
};
export type RefundOrder = {
  id: string;
  intent: string;
  currency: string;
  principal: string;
  tip: string;
  allocation: string | null;
};
export class SettlementError extends Error {}
export interface SettlementRail {
  facts(db: PoolClient, m: Merchant, e: ProcessorEvent): Promise<Settlement[]>;
  refund(db: PoolClient, m: Merchant, o: RefundOrder): Promise<string>;
  available(db: PoolClient, m: Merchant, currency: string): Promise<bigint>;
  evidence(m: Merchant, dispute: string, fields: Record<string, string>): Promise<void>;
}
type Wire = Record<string, any>;
const iso = (sec: number) => new Date(sec * 1000).toISOString(),
  day = (sec: number) => iso(sec).slice(0, 10),
  curr = (c: string) => c.toUpperCase();
const num = (v: unknown) => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v))
    throw new SettlementError('Processor amount is invalid.');
  return String(v);
};
const identifier = (v: unknown, re: RegExp) => {
  if (typeof v !== 'string' || !re.test(v)) throw new SettlementError('Invalid processor reference.');
  return v;
};
class StripeSettlements implements SettlementRail {
  readonly api = connectedStripe();
  async get(m: Merchant, path: string): Promise<Wire> {
    const res = await this.api(m, 'GET', path);
    if (!res.ok) throw new SettlementError('Processor verification unavailable.');
    return res.json() as Promise<Wire>;
  }
  async charge(m: Merchant, id: string) {
    return this.get(
      m,
      'charges/' + identifier(id, /^ch_[A-Za-z0-9]+$/) + '?expand%5B%5D=balance_transaction',
    );
  }
  async available(_db: PoolClient, m: Merchant, currency: string) {
    const b = await this.get(m, 'balance');
    return (b.available as Wire[])
      .filter((c) => curr(c.currency) === currency)
      .reduce((sum, c) => sum + BigInt(num(c.amount)), 0n);
  }
  async refund(_db: PoolClient, m: Merchant, o: RefundOrder) {
    const body = new URLSearchParams({
      payment_intent: identifier(o.intent, /^pi_[A-Za-z0-9_]+$/),
      amount: String(BigInt(o.principal) + BigInt(o.tip)),
      'metadata[fsm_refund]': o.id,
      'metadata[fsm_principal]': o.principal,
      'metadata[fsm_tip]': o.tip,
      'metadata[fsm_allocation]': o.allocation ?? '',
    });
    const r = await this.api(m, 'POST', 'refunds', body, o.id);
    if (!r.ok) throw new SettlementError('The connected processor rejected the refund.');
    return identifier(((await r.json()) as Wire).id, /^re_[A-Za-z0-9]+$/);
  }
  async evidence(m: Merchant, id: string, fields: Record<string, string>) {
    const body = new URLSearchParams({ submit: 'true' });
    for (const [k, v] of Object.entries(fields)) body.set('evidence[' + k + ']', v);
    const r = await this.api(
      m,
      'POST',
      'disputes/' + identifier(id, /^dp_[A-Za-z0-9]+$/),
      body,
      'evidence/' + id,
    );
    if (!r.ok) throw new SettlementError('Processor evidence submission failed.');
  }
  async facts(_db: PoolClient, m: Merchant, e: ProcessorEvent): Promise<Settlement[]> {
    if (e.account !== m.merchantRef) throw new SettlementError('Incorrect connected merchant.');
    const id = e.data.object.id;
    if (e.type === 'charge.succeeded' || e.type === 'charge.updated') {
      const c = await this.charge(m, id);
      if (!c.paid || !c.captured || c.id !== id) throw new SettlementError('Charge is not captured.');
      const list: Settlement[] = [];
      if (c.metadata?.fsm_deposit_order && c.metadata.fsm_tenant === m.tenantId)
        list.push({
          kind: 'deposit',
          id: c.id,
          intent: c.payment_intent,
          orderId: c.metadata.fsm_deposit_order,
          currency: curr(c.currency),
          gross: num(c.amount_captured),
          day: day(c.created),
        });
      const b = c.balance_transaction;
      if (b && typeof b === 'object' && b.fee > 0)
        list.push({
          kind: 'fee',
          id: b.id,
          intent: c.payment_intent,
          currency: curr(b.currency),
          amount: num(b.fee),
          day: day(b.created),
        });
      return list;
    }
    if (e.type === 'refund.created' || e.type === 'refund.updated') {
      const r = await this.get(m, 'refunds/' + identifier(id, /^re_[A-Za-z0-9]+$/));
      if (r.status !== 'succeeded') return [];
      if (!r.metadata?.fsm_refund)
        throw new SettlementError(
          'Link this processor refund to its original local allocation before reconciliation.',
        );
      return [
        {
          kind: 'refund',
          id: r.id,
          intent: r.payment_intent,
          currency: curr(r.currency),
          amount: num(r.amount),
          principal: r.metadata.fsm_principal,
          tip: r.metadata.fsm_tip,
          allocation: r.metadata.fsm_allocation || null,
          request: r.metadata.fsm_refund,
          day: day(r.created),
        },
      ];
    }
    if (['payout.paid','payout.failed','payout.canceled'].includes(e.type)) {
      const p = await this.get(m, 'payouts/' + identifier(id, /^po_[A-Za-z0-9]+$/));
      if(p.id!==id)throw new SettlementError('Mismatched processor payout.');
      if(p.method==='instant' && p.metadata?.fsm_instant_order && ['paid','failed','canceled'].includes(p.status)){
        return [{kind:'payout',id,currency:curr(p.currency),net:num(p.amount),day:day(p.arrival_date),
          speed:'instant',parts:[],order:{id:p.metadata.fsm_instant_order,destination:p.destination,
          fee:num(p.application_fee_amount??0),status:p.status==='canceled'?'cancelled':p.status}}];
      }
      if(e.type!=='payout.paid')return [];
      if (p.id !== id || p.status !== 'paid') throw new SettlementError('Payout is not settled.');
      const parts: Part[] = [];
      let after = '';
      for (;;) {
        const list = await this.get(
          m,
          'balance_transactions?limit=100&payout=' +
            encodeURIComponent(id) +
            (after ? '&starting_after=' + encodeURIComponent(after) : ''),
        );
        for (const b of list.data as Wire[]) {
          if (curr(b.currency) !== curr(p.currency))
            throw new SettlementError('Currency mismatch in payout allocation.');
          let source = String(b.source ?? ''),
            kind: Part['kind'];
          if (['charge', 'payment'].includes(b.type)) {
            kind = 'charge';
            source = (await this.charge(m, source)).payment_intent;
          } else if (['refund', 'payment_refund'].includes(b.type)) kind = 'refund';
          else if (b.reporting_category === 'dispute' || b.reporting_category === 'dispute_reversal')
            kind = 'dispute';
          else if (b.type === 'financing_paydown') kind = 'repayment';
          else if (b.type === 'payout') continue;
          else if (b.type === 'stripe_fee' && p.method === 'instant') kind = 'instant_fee';
          else kind = 'adjustment';
          parts.push({ kind, source, balanceRef: b.id, gross: num(b.amount), fee: num(b.fee) });
        }
        if (!list.has_more) break;
        if (!list.data?.length) throw new SettlementError('Missing balance transaction cursor.');
        after = list.data.at(-1).id;
      }
      return [
        {
          kind: 'payout',
          id: p.id,
          currency: curr(p.currency),
          net: num(p.amount),
          day: day(p.arrival_date),
          speed: p.method === 'instant' ? 'instant' : 'standard',
          parts,
        },
      ];
    }
    if (e.type.startsWith('charge.dispute.')) {
      const r = await this.get(m, 'disputes/' + identifier(id, /^dp_[A-Za-z0-9]+$/) + '?expand%5B%5D=charge'),
        status =
          r.status === 'won'
            ? 'won'
            : r.status === 'lost'
              ? 'lost'
              : r.status === 'under_review'
                ? 'submitted'
                : 'needs_response';
      const fee = ((r.balance_transactions as Wire[]) ?? []).reduce(
        (n, b) => n + Math.max(0, Number(b.fee ?? 0)),
        0,
      );
      return [
        {
          kind: 'dispute',
          id,
          intent: r.charge.payment_intent ?? r.payment_intent,
          currency: curr(r.currency),
          amount: num(r.amount),
          fee: num(fee),
          state: status,
          due: iso(r.evidence_details?.due_by ?? r.created),
          day: day(r.created),
        },
      ];
    }
    throw new SettlementError('Unsupported settlement event.');
  }
}
class LocalSettlements implements SettlementRail {
  async facts(db: PoolClient, m: Merchant, e: ProcessorEvent) {
    if (e.account !== m.merchantRef) throw new SettlementError('Incorrect simulator merchant.');
    const row = (
      await db.query<{ payload: Settlement }>(
        'SELECT payload FROM processor_sim_settlements WHERE tenant_id=$1 AND gateway_id=$2 AND id=$3 AND provider_ref=$4',
        [m.tenantId, m.id, e.id, e.data.object.id],
      )
    ).rows[0];
    if (!row) throw new SettlementError('Unknown simulated settlement.');
    return [row.payload];
  }
  async available(db: PoolClient, m: Merchant, currency: string) {
    const row = (
      await db.query(
        `SELECT coalesce(sum(l.debit_minor-l.credit_minor),0)::text amount FROM journal_lines l JOIN journal_entries j ON(j.tenant_id,j.id)=(l.tenant_id,l.entry_id) JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id) WHERE l.tenant_id=$1 AND a.control_role='processor_clearing' AND j.currency=$2 AND j.posted
        AND (j.idempotency_key LIKE ('processor/'||$3::text||'/%')
        OR j.idempotency_key LIKE ('payout.paid/'||$3::text||'/%') OR j.idempotency_key LIKE ('payout.reversed/'||$3::text||'/%')
        OR EXISTS(SELECT FROM payments p JOIN payment_attempts pa ON(pa.tenant_id,pa.id)=(p.tenant_id,p.attempt_id)
          WHERE p.tenant_id=j.tenant_id AND p.posted_entry_id=j.id AND pa.gateway_id=$3::uuid))`,
        [m.tenantId, currency,m.id],
      )
    ).rows[0];
    return BigInt(row.amount);
  }
  async refund(db: PoolClient, m: Merchant, o: RefundOrder) {
    const r = {
      kind: 'refund' as const,
      id: 're_sim' + o.id.replaceAll('-', ''),
      request: o.id,
      intent: o.intent,
      currency: o.currency,
      amount: String(BigInt(o.principal) + BigInt(o.tip)),
      principal: o.principal,
      tip: o.tip,
      allocation: o.allocation,
      day: new Date().toISOString().slice(0, 10),
    };
    await simulateSettlement(db, m, r);
    return r.id;
  }
  async evidence(_m: Merchant, id: string, fields: Record<string, string>) {
    if (!id || !Object.keys(fields).length) throw new SettlementError('Evidence is required.');
  }
}
export function settlementRail(m: Merchant): SettlementRail {
  if (m.credentialRef.startsWith('simulator:')) {
    if (process.env.NODE_ENV === 'production') throw new SettlementError('Simulator is unavailable.');
    return new LocalSettlements();
  }
  return new StripeSettlements();
}
export async function simulateSettlement(db: PoolClient, m: Merchant, f: Settlement) {
  if (!m.credentialRef.startsWith('simulator:') || process.env.NODE_ENV === 'production')
    throw new SettlementError('Simulator only.');
  return (
    (
      await db.query<{ id: string }>(
        `INSERT INTO processor_sim_settlements(tenant_id,gateway_id,kind,provider_ref,payload) VALUES($1,$2,$3,$4,$5)
 ON CONFLICT(tenant_id,gateway_id,kind,provider_ref) DO UPDATE SET provider_ref=excluded.provider_ref WHERE processor_sim_settlements.payload=excluded.payload RETURNING id`,
        [m.tenantId, m.id, f.kind, f.id, f],
      )
    ).rows[0]?.id ??
    (() => {
      throw new SettlementError('Conflicting simulator event.');
    })()
  );
}
