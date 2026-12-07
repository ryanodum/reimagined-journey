import type { Pool, PoolClient } from 'pg';
import { withHubInvoice, verifyBankAccess, HubError } from './client-hub.ts';
import { readInvoiceMoney } from './financial-invoices.ts';
import { reserveInvoiceCharge, declineInvoiceCharge } from './financial-payments.ts';
import { loadInvoiceOrder, receiveInvoiceCharge } from './invoice-checkout.ts';
import { savedInvoiceRail } from '../../connectors/src/invoice-payments.ts';
import { requireHubOrigin } from './hub-origin.ts';
const missing = (): never => {
  throw new HubError('NOT_FOUND', 'Saved payment unavailable.');
};
async function methods(db: PoolClient, t: string, client: string, contact: string, id?: string) {
  return (
    await db.query<{
      id: string;
      type: 'card' | 'us_bank_account';
      brand: string;
      lastFour: string;
      gateway_id: string;
      provider_token: string;
      customer_ref: string;
    }>(
      `SELECT p.id,p.type,p.brand,p.last_four AS "lastFour",p.gateway_id,p.provider_token,w.customer_ref
  FROM payment_methods p JOIN wallet_customers w ON(w.tenant_id,w.client_id,w.gateway_id)=(p.tenant_id,p.client_id,p.gateway_id)
  JOIN payment_gateways g ON(g.tenant_id,g.id)=(p.tenant_id,p.gateway_id) JOIN tenants t ON t.id=g.tenant_id
  WHERE p.tenant_id=$1 AND p.client_id=$2 AND ($3::uuid IS NULL OR p.id=$3) AND p.disabled_at IS NULL AND g.enabled AND g.country=t.country
  AND (EXISTS(SELECT FROM wallet_setups s WHERE (s.tenant_id,s.client_id,s.method_id,s.contact_id)=(p.tenant_id,p.client_id,p.id,$4))
    OR EXISTS(SELECT FROM customer_bank_setups s WHERE (s.tenant_id,s.client_id,s.method_id,s.contact_id)=(p.tenant_id,p.client_id,p.id,$4) AND s.state='verified'))
  AND g.provider IN('stripe','stripe_connect') AND(p.type='card' OR(g.country='US' AND g.ach_transaction_limit_minor IS NOT NULL AND p.mandate_ref IS NOT NULL
   AND EXISTS(SELECT FROM bank_authorizations b WHERE b.tenant_id=p.tenant_id AND b.method_id=p.id AND b.client_id=p.client_id AND b.verification_state='verified' AND b.mandate_ref=p.mandate_ref)))
  ORDER BY p.type,p.consented_at,p.id`,
      [t, client, id ?? null, contact]
    )
  ).rows;
}
export function savedOptions(pool: Pool, token: string, invoice: string) {
  return withHubInvoice(pool, token, invoice, false, async (db, c) => {
    try {
      await verifyBankAccess(db, c, 'FIN-053');
    } catch (e) {
      if (e instanceof HubError && e.code === 'FORBIDDEN') return { pending: null, methods: [] };
      throw e;
    }
    const inv = await readInvoiceMoney(db, c.tenantId, invoice);
    const pending = (
      await db.query(
        `SELECT a.id,a.state,s.action_url AS "actionUrl" FROM saved_invoice_charges s JOIN payment_attempts a ON(a.tenant_id,a.id)=(s.tenant_id,s.attempt_id)
 WHERE s.tenant_id=$1 AND s.contact_id=$2 AND a.invoice_id=$3 AND a.state IN('created','requires_action','processing') ORDER BY s.issued_at DESC LIMIT 1`,
        [c.tenantId, c.contactId, invoice]
      )
    ).rows[0];
    return {
      pending: pending ?? null,
      methods: (await methods(db, c.tenantId, c.clientId, c.contactId))
        .filter((m) => (m.type === 'card' ? inv.allowCard : inv.allowAch && inv.currency === 'USD'))
        .map(({ id, type, brand, lastFour }) => ({ id, type, brand, lastFour }))
    };
  });
}
export function chargeSavedInvoice(
  pool: Pool,
  token: string,
  invoice: string,
  i: { methodId: string; commandId: string; amountMinor: string; tipMinor?: string; consent: boolean }
) {
  return withHubInvoice(pool, token, invoice, true, async (db, c, authorize) => {
    if (i.consent !== true) throw new HubError('INVALID_INPUT', 'Confirm the selected invoice payment.');
    await verifyBankAccess(db, c, 'FIN-053');
    const m = (await methods(db, c.tenantId, c.clientId, c.contactId, i.methodId))[0];
    if (!m) return missing();
    const inv = await readInvoiceMoney(db, c.tenantId, invoice),
      channel = m.type === 'card' ? 'card' : 'ach';
    if (channel === 'ach') await verifyBankAccess(db, c, 'FIN-057', m.gateway_id);
    if (inv.state === 'issued')
      await authorize(
        BigInt(i.amountMinor) < BigInt(inv.outstandingMinor),
        { progress: inv.isProgress, partialEnabled: inv.allowPartial },
        channel
      );
    const charge = await reserveInvoiceCharge(db, {
      tenantId: c.tenantId,
      invoiceId: invoice,
      clientId: c.clientId,
      gatewayId: m.gateway_id,
      methodId: m.id,
      commandId: i.commandId,
      amountMinor: i.amountMinor,
      tipMinor: i.tipMinor ?? '0',
      initiator: 'customer',
      channel
    });
    const previous = (
      await db.query('SELECT contact_id FROM saved_invoice_charges WHERE tenant_id=$1 AND attempt_id=$2', [
        c.tenantId,
        charge.attemptId
      ])
    ).rows[0];
    if (previous && previous.contact_id !== c.contactId) return missing();
    await db.query(
      'INSERT INTO saved_invoice_charges(tenant_id,attempt_id,client_id,contact_id,gateway_id,method_id) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
      [c.tenantId, charge.attemptId, c.clientId, c.contactId, m.gateway_id, m.id]
    );
    return charge.attemptId;
  }).then((id) => readSavedInvoice(pool, token, invoice, id));
}
export function readSavedInvoice(pool: Pool, token: string, invoice: string, attempt: string) {
  return withHubInvoice(pool, token, invoice, true, async (db, c, authorize) => {
    await verifyBankAccess(db, c, 'FIN-053');
    const s = (
      await db.query(
        'SELECT * FROM saved_invoice_charges WHERE tenant_id=$1 AND attempt_id=$2 AND contact_id=$3 AND client_id=$4 FOR UPDATE',
        [c.tenantId, attempt, c.contactId, c.clientId]
      )
    ).rows[0];
    if (!s) return missing();
    const o = await loadInvoiceOrder(db, c.tenantId, attempt);
    if (o.invoiceId !== invoice || o.clientId !== c.clientId || o.merchant.id !== s.gateway_id)
      return missing();
    const base = { attemptId: attempt, actionUrl: null };
    if (['succeeded', 'failed', 'cancelled'].includes(o.state))
      return { ...base, status: o.state === 'succeeded' ? 'succeeded' : 'declined' };
    const rail = savedInvoiceRail(o.merchant);
    let result,
      actionUrl = s.action_url;
    if (o.providerRef) result = await rail.retrieveIntent(db, o, o.providerRef);
    else {
      if (o.old) throw new HubError('CONFLICT', 'This payment requires processor reconciliation.');
      const m = (await methods(db, c.tenantId, c.clientId, c.contactId, s.method_id))[0];
      if (!m) {
        await declineInvoiceCharge(db, {
          tenantId: c.tenantId,
          attemptId: attempt,
          gatewayId: s.gateway_id,
          reason: 'saved_method_unavailable'
        });
        return { ...base, status: 'declined' };
      }
      const channel = m.type === 'card' ? 'card' : 'ach';
      if (channel === 'ach') await verifyBankAccess(db, c, 'FIN-057', m.gateway_id);
      const inv = await readInvoiceMoney(db, c.tenantId, invoice);
      await authorize(
        BigInt(o.principalMinor) < BigInt(inv.outstandingMinor),
        { progress: inv.isProgress, partialEnabled: inv.allowPartial },
        channel
      );
      const portalOrigin = requireHubOrigin({
        production: !o.merchant.credentialRef.startsWith('simulator:'),
        message: 'The payment return address is unavailable.',
        onError: (m) => {
          throw new HubError('CONFLICT', m);
        },
      }).origin;
      result = await rail.chargeSaved(
        db,
        o,
        { customerRef: m.customer_ref, methodRef: m.provider_token, type: m.type },
        portalOrigin
      );
      actionUrl = result.actionUrl;
      await db.query('UPDATE saved_invoice_charges SET action_url=$3 WHERE tenant_id=$1 AND attempt_id=$2', [
        c.tenantId,
        attempt,
        actionUrl
      ]);
    }
    const status = await receiveInvoiceCharge(db, o, result);
    return { attemptId: attempt, status, actionUrl: status === 'requires_action' ? actionUrl : null };
  });
}
