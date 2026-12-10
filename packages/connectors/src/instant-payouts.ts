import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Merchant } from './wallet.ts';
import { connectedStripe, type StripeTransport } from './stripe-connect.ts';
import { SettlementError, settlementRail, simulateSettlement } from './settlements.ts';

export type EligibleDebit = { destination: string; lastFour: string; limitMinor: string };
export type InstantPayoutOrder = {
  commandId: string;
  destination: string;
  netMinor: string;
  feeMinor: string;
  currency: string;
};
export interface InstantPayoutRail {
  debitCards(db: PoolClient, m: Merchant, currency: string): Promise<EligibleDebit[]>;
  submit(db: PoolClient, m: Merchant, o: InstantPayoutOrder): Promise<{ ref: string; arrival: string }>;
}
export function instantPayoutFeeBps() {
  const raw = process.env.FSM_INSTANT_PAYOUT_FEE_BPS ?? '100';
  if (!/^\d+$/.test(raw) || Number(raw) > 500) throw new SettlementError('Invalid instant payout fee basis points.');
  return Number(raw);
}
export const payoutFee = (n: bigint) => (n * BigInt(instantPayoutFeeBps()) + 5000n) / 10000n;
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const day = (v: number) => new Date(v * 1000).toISOString().slice(0, 10);
export class StripeInstantPayouts implements InstantPayoutRail {
  readonly api: StripeTransport;
  constructor(api: StripeTransport = connectedStripe()) {
    this.api = api;
  }
  async debitCards(_db: PoolClient, m: Merchant, currency: string) {
    const response = await this.api(m, 'GET', 'balance?expand%5B%5D=instant_available.net_available');
    if (!response.ok) throw new SettlementError('Instant balance unavailable.');
    const b = (await response.json()) as {
      instant_available?: {
        currency: string;
        amount: number;
        net_available?: { amount: number; destination: string }[];
      }[];
    };
    const result: EligibleDebit[] = [];
    for (const group of b.instant_available ?? []) {
      if (group.currency.toUpperCase() !== currency) continue;
      for (const d of group.net_available ?? []) {
        if (!valid(d.amount) || d.amount < 1 || !/^card_[a-zA-Z0-9]+$/.test(d.destination)) continue;
        const res = await this.api(
          m,
          'GET',
          'accounts/' +
            encodeURIComponent(m.merchantRef) +
            '/external_accounts/' +
            encodeURIComponent(d.destination)
        );
        if (!res.ok) throw new SettlementError('Cannot verify the payout destination.');
        const card = (await res.json()) as {
          id: string;
          funding: string;
          last4: string;
          available_payout_methods?: string[];
        };
        if (
          card.id === d.destination &&
          card.funding === 'debit' &&
          /^\d{4}$/.test(card.last4) &&
          card.available_payout_methods?.includes('instant')
        ) {
          result.push({ destination: card.id, lastFour: card.last4, limitMinor: String(d.amount) });
        }
      }
    }
    return result;
  }
  async submit(_db: PoolClient, m: Merchant, o: InstantPayoutOrder) {
    const body = new URLSearchParams({
      amount: o.netMinor,
      currency: o.currency.toLowerCase(),
      destination: o.destination,
      method: 'instant',
      'metadata[fsm_instant_order]': o.commandId,
    });
    const r = await this.api(m, 'POST', 'payouts', body, 'instant/' + o.commandId);
    if (!r.ok)
      throw new SettlementError('The processor did not confirm this instant payout. Retry the same request.');
    const p = (await r.json()) as {
      id: string;
      amount: number;
      currency: string;
      method: string;
      destination: string;
      arrival_date: number;
    };
    if (
      !/^po_[A-Za-z0-9]+$/.test(p.id) ||
      !valid(p.amount) ||
      String(p.amount) !== o.netMinor ||
      p.currency.toUpperCase() !== o.currency ||
      p.destination !== o.destination ||
      p.method !== 'instant' ||
      !valid(p.arrival_date)
    )
      throw new SettlementError('Processor payout verification failed.');
    return { ref: p.id, arrival: day(p.arrival_date) };
  }
}
class LocalInstantPayouts implements InstantPayoutRail {
  async debitCards(db: PoolClient, m: Merchant, currency: string) {
    const balance = await settlementRail(m).available(db, m, currency);
    const reserved = BigInt(
      (
        await db.query(
          "SELECT coalesce(sum(net_minor+quoted_fee_minor),0)::text value FROM instant_payout_orders WHERE tenant_id=$1 AND gateway_id=$2 AND currency=$3 AND state IN('queued','pending','needs_review')",
          [m.tenantId, m.id, currency]
        )
      ).rows[0].value
    );
    const free = balance - reserved;
    if (free < 1n) return [];
    let limit = (free * 10000n) / (10000n + BigInt(instantPayoutFeeBps()));
    if (limit + 1n + payoutFee(limit + 1n) <= free) limit++;
    if (!limit) return [];
    return [
      { destination: 'card_sim' + m.id.replaceAll('-', ''), lastFour: '8210', limitMinor: String(limit) },
    ];
  }
  async submit(db: PoolClient, m: Merchant, o: InstantPayoutOrder) {
    const ref =
        'po_sim' +
        createHash('sha256')
          .update(m.id + o.commandId)
          .digest('hex')
          .slice(0, 26),
      arrival = new Date().toISOString().slice(0, 10);
    await simulateSettlement(db, m, {
      kind: 'payout',
      id: ref,
      currency: o.currency,
      net: o.netMinor,
      day: arrival,
      speed: 'instant',
      parts: [],
      order: { id: o.commandId, destination: o.destination, fee: o.feeMinor, status: 'paid' },
    });
    return { ref, arrival };
  }
}
export function instantPayoutRail(m: Merchant): InstantPayoutRail {
  if (m.credentialRef.startsWith('simulator:')) {
    if (process.env.NODE_ENV === 'production') throw new SettlementError('Simulator disabled.');
    return new LocalInstantPayouts();
  }
  return new StripeInstantPayouts();
}
