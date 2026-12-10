import { alternativeConfig } from '../../connectors/src/alternative-payments.ts';
import { connectedStripe } from '../../connectors/src/stripe-connect.ts';
import { financingEnabled, estimateFinancingOptions } from './money-services.ts';
import {simulateSettlement} from '../../connectors/src/settlements.ts';
import type { Pool, PoolClient } from 'pg';
import type { Merchant } from '../../connectors/src/wallet.ts';
import {
  invoicePaymentRail,
  LocalInvoicePayments,
  InvoiceRailError,
  type InvoiceOrder,
  type ChargeResult
} from '../../connectors/src/invoice-payments.ts';
import { HubError, withHubInvoice } from './client-hub.ts';
import { requireHubOrigin } from './hub-origin.ts';
import { readInvoiceMoney } from './financial-invoices.ts';
import { reserveInvoiceCharge, settleInvoiceCharge, settleQuoteDeposit, declineInvoiceCharge } from './financial-payments.ts';

const unavailable = () => new HubError('NOT_FOUND', 'This invoice payment is unavailable.');
const merchantCols =
  'id,tenant_id AS "tenantId",provider,country,credential_ref AS "credentialRef",merchant_ref AS "merchantRef",platform_fee_bps AS "platformFeeBps",platform_fee_fixed_minor AS "platformFeeFixedMinor",ach_fee_bps AS "achFeeBps",ach_fee_cap_minor AS "achFeeCapMinor"';
export async function checkoutMerchant(db: PoolClient, t: string, id?: string): Promise<Merchant | undefined> {
  return (
    await db.query<Merchant>(
      'SELECT ' +
        merchantCols +
        " FROM payment_gateways WHERE tenant_id=$1 AND provider IN('stripe_connect','stripe','square','authorize_net','paypal_express') AND " +
        (id ? 'id=$2' : 'enabled'),
      id ? [t, id] : [t]
    )
  ).rows[0];
}
export async function loadInvoiceOrder(db: PoolClient, t: string, attempt: string) {
  const a = (
    await db.query<{
      attemptId: string;
      invoiceId: string | null;
      quoteId: string | null;
      clientId: string;
      principalMinor: string;
      tipMinor: string;
      currency: string;
      gatewayId: string;
      state: string;
      old: boolean;
      providerRef: string | null;
      channel: string; methodId: string|null;
    }>(
      `SELECT id AS "attemptId",invoice_id AS "invoiceId",quote_id AS "quoteId",client_id AS "clientId",principal_minor::text AS "principalMinor",tip_minor::text AS "tipMinor",currency,
 gateway_id AS "gatewayId",state,gateway_intent_ref AS "providerRef",method_id AS "methodId",channel,created_at<now()-interval '22 hours' old FROM payment_attempts
 WHERE tenant_id=$1 AND id=$2 AND reservation_kind IN ('customer','autopay')`,
      [t, attempt]
    )
  ).rows[0];
  if (!a || !!a.invoiceId === !!a.quoteId) throw unavailable();
  const m = await checkoutMerchant(db, t, a.gatewayId);
  if (!m) throw unavailable();
  return { ...a, merchant: m };
}
export async function receiveInvoiceCharge(db: PoolClient, o: InvoiceOrder, charge: ChargeResult) {
  const ids = {
    tenantId: o.merchant.tenantId,
    attemptId: o.attemptId,
    gatewayId: o.merchant.id,
    providerRef: charge.intentRef
  };
  if (charge.status === 'succeeded') {
    if (o.quoteId) {
      await settleQuoteDeposit(db,{...ids,quoteId:o.quoteId,principalMinor:charge.principalMinor,tipMinor:charge.tipMinor,
        currency:charge.currency,walletBrand:charge.walletBrand});
      return charge.status;
    }
    await settleInvoiceCharge(db, {
      ...ids,
      actualAmountMinor: charge.principalMinor,
      actualTipMinor: charge.tipMinor,
      walletBrand: charge.walletBrand,
      currency: charge.currency,
      receivedAt: new Date().toISOString()
    });
    if (o.channel === 'ach' && o.merchant.provider==='stripe_connect' && o.merchant.credentialRef.startsWith('simulator:')) {
      const payment=(await db.query<{day:string}>(`SELECT to_char(p.received_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day
        FROM payments p JOIN saved_invoice_charges s ON (s.tenant_id,s.attempt_id)=(p.tenant_id,p.attempt_id)
        WHERE p.tenant_id=$1 AND p.attempt_id=$2`,[ids.tenantId,o.attemptId])).rows[0];
      const fee=(BigInt(charge.principalMinor)+BigInt(charge.tipMinor)+50n)/100n;
      if (payment && fee>0n) await simulateSettlement(db,o.merchant,{kind:'fee',id:'txn_bank_'+o.attemptId.replaceAll('-',''),intent:charge.intentRef,currency:charge.currency,amount:fee.toString(),day:payment.day});
    }
  } else if (charge.status === 'declined') await declineInvoiceCharge(db, { ...ids, reason: 'declined' });
  else
    await db.query(
      `UPDATE payment_attempts SET gateway_intent_ref=$3,state=$4 WHERE tenant_id=$1 AND id=$2 AND (gateway_intent_ref IS NULL OR gateway_intent_ref=$3)
 AND state NOT IN ('succeeded','failed','cancelled')`,
      [
        ids.tenantId,
        o.attemptId,
        charge.intentRef,
        charge.status === 'requires_action' ? 'requires_action' : 'processing'
      ]
    );
  return charge.status;
}
export function hubPaymentOptions(pool: Pool, token: string, invoice: string,expectedRevision?:number) {
  return withHubInvoice(pool, token, invoice, false, async (db, c) => {
    // A hosted URL cannot be handed to a browser until the session commits. Saved charges
    // record dispatch separately because creating their intent can immediately move money.
    await db.query(`UPDATE payment_attempts a SET state='failed',error_code='checkout_expired'
      WHERE a.tenant_id=$1 AND a.invoice_id=$2 AND a.client_id=$3 AND a.reservation_kind='customer'
        AND a.channel IN ('card','ach') AND a.state='created' AND a.gateway_intent_ref IS NULL AND a.created_at<now()-interval '22 hours'
        AND NOT EXISTS(SELECT FROM invoice_checkout_sessions s WHERE (s.tenant_id,s.attempt_id)=(a.tenant_id,a.id))
        AND (a.method_id IS NULL OR EXISTS(SELECT FROM saved_invoice_charges s WHERE
          (s.tenant_id,s.attempt_id)=(a.tenant_id,a.id) AND s.send_started_at IS NULL))`,[c.tenantId,invoice,c.clientId]);
    const inv = await readInvoiceMoney(db, c.tenantId, invoice),
      g = await checkoutMerchant(db, c.tenantId);
    const pending = (
      await db.query<{ attemptId: string; checkoutUrl: string | null; needsSession:boolean; state:string }>(
        `SELECT a.id AS "attemptId",a.state,s.attempt_id IS NULL AS "needsSession",s.checkout_url AS "checkoutUrl" FROM payment_attempts a LEFT JOIN invoice_checkout_sessions s ON(s.tenant_id,s.attempt_id)=(a.tenant_id,a.id)
 WHERE a.tenant_id=$1 AND a.invoice_id=$2 AND a.reservation_kind='customer' AND a.method_id IS NULL AND a.channel IN('card','ach') AND a.client_id=$3 AND a.state IN ('created','requires_action','processing') ORDER BY a.created_at DESC LIMIT 1`,
        [c.tenantId, invoice, c.clientId]
      )
    ).rows[0];
    return {
      financingPreview:estimateFinancingOptions(inv.availableMinor,inv.currency,await financingEnabled(db,c.tenantId,c.clientId)),
      pending: pending ?? null, revision:inv.revision,
      requiresManualPayment:!!(await db.query("SELECT FROM recurring_invoice_cycles WHERE tenant_id=$1 AND invoice_id=$2 AND hold_reason='exceeds_authorized_amount'",[c.tenantId,invoice])).rowCount,
      currency: inv.currency,
      outstandingMinor: inv.outstandingMinor,
      availableMinor: inv.availableMinor,
      allowPartial: inv.allowPartial && !inv.isProgress,
      allowCard: !!g && inv.allowCard && inv.state === 'issued',
      allowAch: !!g && g.country === 'US' && inv.currency === 'USD' && inv.allowAch && inv.state === 'issued' &&
        !!(await db.query('SELECT FROM payment_gateways WHERE tenant_id=$1 AND id=$2 AND ach_transaction_limit_minor IS NOT NULL',[c.tenantId,g.id])).rowCount,
      state: inv.state
    };
  },expectedRevision);
}
export async function startHubCheckout(
  pool: Pool,
  token: string,
  invoice: string,
  input: { expectedRevision?:number; commandId: string; amountMinor: string; tipMinor?: string; channel?: 'card'|'ach' }
) {
  const attempt = await withHubInvoice(pool, token, invoice, true, async (db, c, check) => {
    const g = await checkoutMerchant(db, c.tenantId),
      inv = await readInvoiceMoney(db, c.tenantId, invoice);
    if (!g) throw unavailable();
    // Reads and retries must reauthorize. The transaction seals the amount before checkout can contact a processor.
    if (inv.state === 'issued') {
      const partial = BigInt(input.amountMinor) < BigInt(inv.outstandingMinor);
      if (partial && (inv.isProgress || !inv.allowPartial))
        throw new HubError('CONFLICT', 'This invoice requires its full outstanding balance.');
      await check(partial, { progress: inv.isProgress, partialEnabled: inv.allowPartial },input.channel ?? 'card');
    }
    const result = await reserveInvoiceCharge(db, {
      tenantId: c.tenantId,
      invoiceId: invoice,
      clientId: c.clientId,
      gatewayId: g.id,
      commandId: input.commandId,
      amountMinor: input.amountMinor,
      tipMinor: input.tipMinor ?? '0',
      channel: input.channel ?? 'card',
      initiator: 'customer'
    });
    return result.attemptId;
  }, input.expectedRevision);
  return withHubInvoice(pool, token, invoice, false, async (db, c) => {
    const o = await loadInvoiceOrder(db, c.tenantId, attempt);
    if (o.invoiceId !== invoice || o.clientId !== c.clientId) throw unavailable();
    return openHostedCheckout(db,o);
  }, input.expectedRevision);
}
type HostedOrder = Awaited<ReturnType<typeof loadInvoiceOrder>>;
export async function openHostedCheckout(db: PoolClient, o: HostedOrder) {
  const attempt = o.attemptId;
  if (o.state === 'succeeded' || o.state === 'failed')
    return {
      attemptId: attempt,
      status: o.state === 'succeeded' ? 'succeeded' : 'declined',
      checkoutUrl: null,
      simulator: false,
    };
  let stored = (
    await db.query<{ checkout_url: string | null }>(
      'SELECT checkout_url FROM invoice_checkout_sessions WHERE tenant_id=$1 AND attempt_id=$2',
      [o.merchant.tenantId, attempt]
    )
  ).rows[0];
  if (!stored) {
    if (
      o.quoteId &&
      !(
        await db.query('SELECT FROM payment_gateways WHERE tenant_id=$1 AND id=$2 AND enabled', [
          o.merchant.tenantId,
          o.merchant.id,
        ])
      ).rowCount
    )
      throw new HubError('CONFLICT', 'The payment gateway is no longer available.');
    if (o.old) throw new HubError('CONFLICT', 'This payment requires processor reconciliation.');
    const portalOrigin = requireHubOrigin({
      production: !o.merchant.credentialRef.startsWith('simulator:'),
      message: 'The payment return address is unavailable.',
      onError: (m) => {
        throw new HubError('CONFLICT', m);
      },
    }).origin;
    const checkout = await invoicePaymentRail(o.merchant).startCheckout(db, o, portalOrigin);
    await db.query(
      'INSERT INTO invoice_checkout_sessions(tenant_id,attempt_id,session_ref,expires_at,checkout_url) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,attempt_id) DO NOTHING',
      [o.merchant.tenantId, attempt, checkout.sessionRef, checkout.expiresAt, checkout.checkoutUrl]
    );
    stored = { checkout_url: checkout.checkoutUrl };
  }
  return {
    attemptId: attempt,
    status: 'open',
    checkoutUrl: stored.checkout_url,
    simulator: !stored.checkout_url,
  };
}
export async function refreshHubCheckout(
  pool: Pool,
  token: string,
  invoice: string,
  attempt: string,
  choice?: 'approve' | 'decline' | 'delay' | 'cancel' | 'apple_pay' | 'google_pay'
) {
  return withHubInvoice(pool, token, invoice, true, async (db, c) => {
    const o = await loadInvoiceOrder(db, c.tenantId, attempt);
    if (o.methodId || o.clientId !== c.clientId || o.invoiceId !== invoice || !['card','ach'].includes(o.channel)) throw unavailable();
    return refreshHostedCheckout(db,o,choice);
  });
}
export async function refreshHostedCheckout(
  db: PoolClient,
  o: HostedOrder,
  choice?: 'approve' | 'decline' | 'delay' | 'cancel' | 'apple_pay' | 'google_pay'
) {
  const attempt = o.attemptId;
  if (o.state === 'succeeded' || o.state === 'failed')
    return { status: o.state === 'succeeded' ? 'succeeded' : 'declined' };
  const s = (
    await db.query<{ session_ref: string }>(
      'SELECT session_ref FROM invoice_checkout_sessions WHERE tenant_id=$1 AND attempt_id=$2',
      [o.merchant.tenantId, attempt]
    )
  ).rows[0];
  if (!s) throw unavailable();
  const rail = invoicePaymentRail(o.merchant);
  if (choice && !(rail instanceof LocalInvoicePayments))
    throw new HubError('FORBIDDEN', 'Local payment presentation is unavailable.');
  const result =
    choice && rail instanceof LocalInvoicePayments
      ? await rail.present(db, o, choice)
      : await rail.readCheckout(db, o, s.session_ref);
  if (result.charge) return {status:await receiveInvoiceCharge(db,o,result.charge)};
  if (result.status === 'expired') {
    await declineInvoiceCharge(db, {
      tenantId: o.merchant.tenantId,
      attemptId: o.attemptId,
      gatewayId: o.merchant.id,
      reason: 'checkout_expired',
    });
    return { status: 'expired' };
  }
  return { status: result.status };
}
export function resumeHubCheckout(pool:Pool,token:string,invoice:string,attempt:string) {
  return withHubInvoice(pool,token,invoice,true,async(db,c)=>{
    const o=await loadInvoiceOrder(db,c.tenantId,attempt);
    if (o.invoiceId!==invoice || o.clientId!==c.clientId || o.methodId || !['card','ach'].includes(o.channel)) throw unavailable();
    return openHostedCheckout(db,o);
  });
}

export function releaseHubCheckout(pool:Pool,token:string,invoice:string,attempt:string) {
  return withHubInvoice(pool,token,invoice,true,async(db,c)=>{
    const o=await loadInvoiceOrder(db,c.tenantId,attempt);
    if (o.invoiceId!==invoice || o.clientId!==c.clientId || !['card','ach'].includes(o.channel)) throw unavailable();
    const saved=o.methodId && (await db.query(`SELECT send_started_at FROM saved_invoice_charges
      WHERE tenant_id=$1 AND attempt_id=$2 AND contact_id=$3`,[c.tenantId,attempt,c.contactId])).rows[0];
    if (o.methodId && !saved) throw unavailable();
    if (o.state==='succeeded' || o.state==='failed') return {status:o.state==='succeeded'?'succeeded':'expired'};
    const rail=invoicePaymentRail(o.merchant);
    const session=(await db.query('SELECT session_ref FROM invoice_checkout_sessions WHERE tenant_id=$1 AND attempt_id=$2',
      [c.tenantId,attempt])).rows[0];
    if (session) {
      const live=await refreshHostedCheckout(db,o);
      if (live.status!=='open' && live.status!=='requires_action') return live;
      if (rail instanceof LocalInvoicePayments) return refreshHostedCheckout(db,o,'cancel');
      if (['stripe','stripe_connect'].includes(o.merchant.provider)) {
        await connectedStripe()(o.merchant,'POST','checkout/sessions/'+encodeURIComponent(session.session_ref)+'/expire',
          new URLSearchParams(),attempt+'/expire');
      } else if (o.merchant.provider === 'square') {
        const config = alternativeConfig(o.merchant);
        if (!config.accessToken) throw new InvoiceRailError('Square credentials are unavailable.');
        const origin = config.sandbox ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
        await fetch(new URL('/v2/online-checkout/payment-links/'+encodeURIComponent(session.session_ref),origin), {
          method:'DELETE', headers:{authorization:'Bearer '+config.accessToken,'Square-Version':'2025-04-16'},
          redirect:'error', signal:AbortSignal.timeout(8500)
        });
      }
      // Re-read even if cancellation raced with completion. Other hosted processors
      // retain their reservation until they confirm expiry or a terminal charge.
      return refreshHostedCheckout(db,o);
    }
    if (o.providerRef) {
      let charge=await rail.retrieveIntent(db,o,o.providerRef);
      if (charge.status==='requires_action' && saved) {
        if (rail instanceof LocalInvoicePayments)
          await db.query(`UPDATE invoice_sim_intents SET outcome='expired' WHERE tenant_id=$1 AND attempt_id=$2 AND outcome='requires_action'`,[c.tenantId,attempt]);
        else await connectedStripe()(o.merchant,'POST','payment_intents/'+encodeURIComponent(o.providerRef)+'/cancel',
          new URLSearchParams(),attempt+'/cancel');
        charge=await rail.retrieveIntent(db,o,o.providerRef);
      }
      return {status:await receiveInvoiceCharge(db,o,charge)};
    }
    if (saved?.send_started_at || o.state!=='created')
      throw new HubError('CONFLICT','Check payment status before cancelling. The processor may have received this payment.');
    await declineInvoiceCharge(db,{tenantId:c.tenantId,attemptId:attempt,gatewayId:o.gatewayId,reason:'customer_cancelled'});
    return {status:'expired'};
  });
}
export { InvoiceRailError };
