import type { Pool, PoolClient } from 'pg';
import { HubError, withHubQuoteDeposit } from './client-hub.ts';
import {
  checkoutMerchant,
  loadInvoiceOrder,
  openHostedCheckout,
  refreshHostedCheckout,
} from './invoice-checkout.ts';
import { checkAchCapacity } from './financial-payments.ts';
import { fingerprint, id } from './financial-ledger.ts';

const missing = () => new HubError('NOT_FOUND', 'The accepted quote deposit is unavailable.');
const conflict = (message: string) => new HubError('CONFLICT', message);

async function terms(db: PoolClient, t: string, client: string, quote: string, revision: number) {
  const result = (
    await db.query(
      `SELECT a.deposit_minor::text AS deposit,r.currency,
    coalesce((r.render_input->>'depositAllowCard')::boolean,true) card,
    coalesce((r.render_input->>'depositAllowAch')::boolean,false) ach,
    greatest(0,a.deposit_minor - coalesce((SELECT sum(c.original_minor-coalesce((
      SELECT sum(f.principal_minor) FROM refunds f WHERE f.tenant_id=c.tenant_id AND f.credit_id=c.id
        AND f.state='settled'),0)) FROM client_credits c WHERE c.tenant_id=q.tenant_id AND c.quote_id=q.id
        AND c.client_id=q.client_id AND c.currency=r.currency AND c.kind='deposit'),0))::text remaining
    FROM quotes q JOIN quote_acceptances a ON (a.tenant_id,a.quote_id)=(q.tenant_id,q.id)
    JOIN quote_revisions r ON (r.tenant_id,r.quote_id,r.revision)=(a.tenant_id,a.quote_id,a.revision)
    WHERE q.tenant_id=$1 AND q.client_id=$2 AND q.id=$3 AND a.revision=$4 AND a.deposit_minor>0
      AND q.status IN ('approved','converted') AND q.reverted_at IS NULL
      AND a.revision=(SELECT max(latest.revision) FROM quote_acceptances latest WHERE latest.tenant_id=q.tenant_id AND latest.quote_id=q.id)`,
      [t, client, quote, revision],
    )
  ).rows[0];
  if (!result) throw missing();
  const merchant = await checkoutMerchant(db, t);
  const limits =
    merchant &&
    (
      await db.query(
        `SELECT t.country,t.timezone,g.ach_transaction_limit_minor,
    g.ach_day_limit_minor,g.ach_30_day_limit_minor FROM tenants t JOIN payment_gateways g ON g.tenant_id=t.id
    WHERE t.id=$1 AND g.id=$2 AND g.enabled AND g.country=t.country`,
        [t, merchant.id],
      )
    ).rows[0];
  const pending =
    (
      await db.query(
        `SELECT a.id AS "attemptId",a.idempotency_key AS "commandId",a.channel,a.state,
      s.checkout_url AS "checkoutUrl",s.session_ref IS NOT NULL AS "sessionReady"
      FROM payment_attempts a LEFT JOIN invoice_checkout_sessions s ON (s.tenant_id,s.attempt_id)=(a.tenant_id,a.id)
      WHERE a.tenant_id=$1 AND a.quote_id=$2 AND a.reservation_kind='customer'
      AND a.state IN ('created','processing','requires_action') ORDER BY a.created_at DESC LIMIT 1`,
        [t, quote],
      )
    ).rows[0] ?? null;
  return {
    merchant,
    limits,
    pending,
    depositMinor: result.deposit,
    remainingMinor: result.remaining,
    currency: result.currency,
    allowCard: !!(merchant && limits && result.card),
    allowAch: !!(
      merchant &&
      ['stripe_connect', 'stripe'].includes(merchant.provider) &&
      limits?.country === 'US' &&
      result.currency === 'USD' &&
      result.ach &&
      limits.ach_transaction_limit_minor &&
      BigInt(result.remaining) <= BigInt(limits.ach_transaction_limit_minor)
    ),
  };
}

export function quoteDepositOptions(pool: Pool, token: string, quote: string) {
  return withHubQuoteDeposit(pool, token, quote, false, async (db, c, revision, authorize) => {
    const { merchant, limits, ...view } = await terms(db, c.tenantId, c.clientId, quote, revision);
    const permitted = async (enabled: boolean, rail: 'card' | 'ach') => {
      if (!enabled || !merchant) return false;
      try {
        await authorize(rail, merchant.id);
        return true;
      } catch (error) {
        if (error instanceof HubError && error.code === 'FORBIDDEN') return false;
        throw error;
      }
    };
    return {
      ...view,
      allowCard: await permitted(view.allowCard, 'card'),
      allowAch: await permitted(view.allowAch, 'ach'),
    };
  });
}

export async function startQuoteCheckout(
  pool: Pool,
  token: string,
  quote: string,
  input: { commandId: string; channel: 'card' | 'ach' },
) {
  const attempt = await withHubQuoteDeposit(pool, token, quote, true, async (db, c, revision, authorize) => {
    const t = c.tenantId,
      command = id(input.commandId);
    const hash = fingerprint({ quote, revision, client: c.clientId, channel: input.channel });
    const o = await terms(db, t, c.clientId, quote, revision);
    const existing = (
      await db.query(
        'SELECT id,quote_id,reservation_hash,gateway_id,state FROM payment_attempts WHERE tenant_id=$1 AND idempotency_key=$2',
        [t, command],
      )
    ).rows[0];
    if (existing) {
      if (existing.quote_id !== quote || !existing.reservation_hash?.equals(hash))
        throw conflict('This payment command already has different terms.');
      if (!['succeeded', 'failed'].includes(existing.state)) {
        if (o.merchant?.id !== existing.gateway_id)
          throw conflict('The original payment gateway is no longer active.');
        await authorize(input.channel, existing.gateway_id);
      }
      return existing.id;
    }
    if (!o.merchant || !(input.channel === 'ach' ? o.allowAch : o.allowCard))
      throw conflict('This payment method is unavailable for the accepted quote.');
    await authorize(input.channel, o.merchant.id);
    if (o.pending || o.remainingMinor === '0')
      throw conflict('This deposit is already reserved or collected.');
    if (input.channel === 'ach')
      await checkAchCapacity(db, t, o.merchant.id, o.limits, BigInt(o.remainingMinor));
    return (
      await db.query(
        `INSERT INTO payment_attempts(tenant_id,client_id,gateway_id,quote_id,currency,principal_minor,
      channel,state,idempotency_key,reservation_kind,reservation_hash)
      VALUES($1,$2,$3,$4,$5,$6,$7,'created',$8,'customer',$9) RETURNING id`,
        [t, c.clientId, o.merchant.id, quote, o.currency, o.remainingMinor, input.channel, command, hash],
      )
    ).rows[0].id;
  });
  return withHubQuoteDeposit(pool, token, quote, false, async (db, c) => {
    const order = await loadInvoiceOrder(db, c.tenantId, attempt);
    if (order.quoteId !== quote || order.clientId !== c.clientId || order.invoiceId) throw missing();
    return openHostedCheckout(db, order);
  });
}

export function refreshQuoteCheckout(
  pool: Pool,
  token: string,
  quote: string,
  attempt: string,
  choice?: 'approve' | 'decline' | 'delay' | 'cancel' | 'apple_pay' | 'google_pay',
) {
  return withHubQuoteDeposit(pool, token, quote, true, async (db, c) => {
    const order = await loadInvoiceOrder(db, c.tenantId, attempt);
    if (order.quoteId !== quote || order.clientId !== c.clientId || order.invoiceId) throw missing();
    return refreshHostedCheckout(db, order, choice);
  });
}
