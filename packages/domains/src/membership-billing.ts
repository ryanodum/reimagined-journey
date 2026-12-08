import { providerSession, sessionTransaction } from './provider-session.ts';
import { CrmError } from './crm.ts';
import { WorkError } from './workforce-access.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { invoicePaymentRail } from '../../connectors/src/invoice-payments.ts';
import { issueInvoiceDocument, readInvoiceMoney } from './financial-invoices.ts';
import { financeTenant } from './financial-ledger.ts';
import { declineInvoiceCharge, reserveInvoiceCharge } from './financial-payments.ts';
import { loadInvoiceOrder, receiveInvoiceCharge } from './invoice-checkout.ts';
import { conflict, date, missing, type JobContext } from './jobs-access.ts';
import { membershipAccess } from './memberships.ts';

async function reserve(
  db: PoolClient,
  t: string,
  cycle: string,
  m: { client_id: string; payment_method_id: string },
  invoice: string,
) {
  const method =
    (
      await db.query(
        `SELECT gateway_id FROM payment_methods WHERE tenant_id=$1 AND id=$2 AND client_id=$3
    AND disabled_at IS NULL AND consented_at IS NOT NULL`,
        [t, m.payment_method_id, m.client_id],
      )
    ).rows[0] ?? missing();
  const balance = await readInvoiceMoney(db, t, invoice);
  const attempt = await reserveInvoiceCharge(db, {
    tenantId: t,
    invoiceId: invoice,
    clientId: m.client_id,
    gatewayId: method.gateway_id,
    methodId: m.payment_method_id,
    commandId: randomUUID(),
    amountMinor: balance.outstandingMinor,
    initiator: 'autopay',
    channel: 'autopay',
  });
  await db.query(
    'UPDATE membership_billing_cycles SET attempt_id=$3,submit_started_at=NULL,next_attempt_at=now(),updated_at=now() WHERE tenant_id=$1 AND id=$2',
    [t, cycle, attempt.attemptId],
  );
}
// Reserve in the issuing transaction. The worker dispatches the committed attempt ID to the gateway.
export async function billMembershipCycle(db: PoolClient, t: string, id: string, cycleDate: string, initialTerm = false) {
  const account = await financeTenant(db, t);
  const prior = (
    await db.query(
      'SELECT id,status FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2 AND cycle_date=$3',
      [t, id, date(cycleDate)],
    )
  ).rows[0];
  if (prior) return prior;
  const m =
    (
      await db.query(
        `SELECT m.*,o.name,(CASE WHEN $3::date<m.billing_starts_on AND NOT ($5 AND $3=m.starts_on AND fsm.next_membership_date(m.starts_on,m.starts_on,o.renewal_period)>m.billing_starts_on) THEN 0 ELSE o.fee_minor END)::text fee,o.currency FROM service_memberships m
    JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id) WHERE m.tenant_id=$1 AND m.id=$2 AND m.state='active'
    AND ($3::date<=$4::date OR ($5 AND $3=m.starts_on)) AND ($3=m.starts_on OR $3=m.renews_on OR EXISTS(SELECT FROM membership_renewal_events e
      WHERE e.tenant_id=m.tenant_id AND e.membership_id=m.id AND e.billable AND e.renewal_date=$3)) FOR UPDATE OF m`,
        [t, id, cycleDate, account.today, initialTerm],
      )
    ).rows[0] ?? conflict('Choose an active membership and a due cycle.');
  const cycle = (
    await db.query(
      `INSERT INTO membership_billing_cycles(tenant_id,membership_id,cycle_date,amount_minor,status)
    VALUES($1,$2,$3,$4,$5) RETURNING id,status`,
      [t, id, cycleDate, m.fee, m.fee === '0' ? 'paid' : 'pending'],
    )
  ).rows[0];
  if (m.fee === '0') return cycle;
  const issuedOn = initialTerm && cycleDate < account.today ? account.today : cycleDate;
  const invoice = await issueInvoiceDocument(db, {
    tenantId: t,
    clientId: m.client_id,
    sourceKey: 'membership/' + id + '/' + cycleDate,
    issuedOn,
    dueOn: issuedOn,
    currency: m.currency,
    lines: [{ description: m.name + ' membership', quantity: '1', unitPriceMinor: m.fee, taxable: false }],
    allowCard: true,
    allowAch: true,
    allowPartial: false,
  });
  await db.query('UPDATE membership_billing_cycles SET invoice_id=$3 WHERE tenant_id=$1 AND id=$2', [
    t,
    cycle.id,
    invoice.id,
  ]);
  if (m.auto_charge) {
    try {
      await reserve(db, t, cycle.id, m, invoice.id);
    } catch (error) {
      if (
        !(error instanceof WorkError || error instanceof CrmError) ||
        !['NOT_FOUND', 'CONFLICT'].includes(error.code)
      )
        throw error;
      await db.query(
        "UPDATE membership_billing_cycles SET status='failed',failure_reason=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2",
        [t, cycle.id, error.message],
      );
      await db.query(
        "UPDATE service_memberships SET state='past_due',past_due_since=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2",
        [t, id, issuedOn],
      );
      return { id: cycle.id, status: 'failed' };
    }
  }
  return cycle;
}
export async function collectMembershipCycle(caller: PoolClient, t: string, id: string) {
  return providerSession(caller,t,'membership/'+t+'/'+id,async db => {
    const prepared=await sessionTransaction(db,async () => {
      await financeTenant(db, t);
      const b =
        (
          await db.query(
            `SELECT b.*,i.issued_on::text AS posted_on,m.client_id,m.state,m.auto_charge,m.payment_method_id FROM membership_billing_cycles b
        JOIN service_memberships m ON (m.tenant_id,m.id)=(b.tenant_id,b.membership_id)
        LEFT JOIN invoices i ON (i.tenant_id,i.id)=(b.tenant_id,b.invoice_id)
        WHERE b.tenant_id=$1 AND b.id=$2 FOR UPDATE OF b,m`,
            [t, id],
          )
        ).rows[0] ?? missing();
      if (b.status !== 'pending' || !b.attempt_id) return { result:{ id, status: b.status } };
      const expired = (await db.query(
        `SELECT gateway_id FROM payment_attempts WHERE tenant_id=$1 AND id=$2 AND gateway_intent_ref IS NULL
         AND state='created' AND created_at<now()-interval '22 hours' FOR UPDATE`, [t,b.attempt_id]
      )).rows[0];
      if (expired && b.submit_started_at) {
        await db.query("UPDATE membership_billing_cycles SET status='needs_review',failure_reason='Check processor for an unacknowledged payment',updated_at=now() WHERE tenant_id=$1 AND id=$2",[t,id]);
        return {result:{id,status:'needs_review'}};
      }
      if (expired) {
        await declineInvoiceCharge(db,{tenantId:t,attemptId:b.attempt_id,gatewayId:expired.gateway_id,reason:'reservation_expired'});
        await db.query("UPDATE membership_billing_cycles SET status='past_due',failure_reason='Payment reservation expired',updated_at=now() WHERE tenant_id=$1 AND id=$2",[t,id]);
        await db.query("UPDATE service_memberships SET state='past_due',past_due_since=coalesce(past_due_since,$3),updated_at=now() WHERE tenant_id=$1 AND id=$2 AND state IN ('active','past_due')",[t,b.membership_id,b.posted_on]);
        return {result:{id,status:'past_due'}};
      }
      const order = await loadInvoiceOrder(db, t, b.attempt_id);
      const method = (
        await db.query(
          `SELECT w.customer_ref,p.provider_token,p.type FROM payment_attempts a
        JOIN payment_methods p ON(p.tenant_id,p.id)=(a.tenant_id,a.method_id)
        JOIN wallet_customers w ON(w.tenant_id,w.client_id,w.gateway_id)=(p.tenant_id,p.client_id,p.gateway_id)
        WHERE a.tenant_id=$1 AND a.id=$2 AND p.disabled_at IS NULL AND p.consented_at IS NOT NULL AND p.id=$3`,
          [t, b.attempt_id, b.payment_method_id],
        )
      ).rows[0];
      if (
        !order.providerRef &&
        (!method || !b.auto_charge || !['active', 'past_due'].includes(b.state) || order.old)
      )
        conflict('Review the saved payment authorization before collecting.');
      if (!order.providerRef) await db.query('UPDATE membership_billing_cycles SET submit_started_at=coalesce(submit_started_at,now()) WHERE tenant_id=$1 AND id=$2',[t,id]);
      return {b,order,method};
    });
    if (prepared.result) return prepared.result;
    const {b,order,method}=prepared;
    const rail=invoicePaymentRail(order.merchant);
    const charge = order.providerRef
      ? await rail.retrieveIntent(db, order, order.providerRef)
      : await rail.chargeOffSession(db, order, {
          customerRef: method.customer_ref,
          methodRef: method.provider_token,
          type: method.type,
        });
    return sessionTransaction(db,async () => {
      await financeTenant(db,t,true);
      await receiveInvoiceCharge(db, order, charge);
      const status = charge.status === 'succeeded' ? 'paid' : charge.status === 'declined' ? 'failed' : 'pending';
      await db.query(
        `UPDATE membership_billing_cycles SET status=$3,updated_at=now(),next_attempt_at=now()+interval '1 minute',
        failure_reason=CASE WHEN $3='failed' THEN 'Payment declined' END,payment_id=(SELECT id FROM payments WHERE tenant_id=$1 AND attempt_id=$4)
        WHERE tenant_id=$1 AND id=$2`,
        [t, id, status, b.attempt_id],
      );
      if (status === 'failed') {
        await db.query(
          `UPDATE service_memberships SET state='past_due',past_due_since=coalesce(past_due_since,$3),updated_at=now() WHERE tenant_id=$1 AND id=$2 AND state IN ('active','past_due')`,
          [t, b.membership_id, b.posted_on],
        );
      } else if (status === 'paid') {
        await db.query(
          `UPDATE service_memberships SET state='active',past_due_since=NULL,updated_at=now() WHERE tenant_id=$1 AND id=$2
          AND state='past_due' AND NOT EXISTS(SELECT FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2 AND status<>'paid')`,
          [t, b.membership_id],
        );
      }
      return { id, status };
    });
  });
}
export async function recoverPastDueMembership(
  db: PoolClient,
  c: JobContext,
  i: { membershipId: string; paymentMethodId: string },
) {
  membershipAccess(c, 'edit');
  return retryMembershipPayment(db,c.actor.tenantId,i);
}
export async function retryMembershipPayment(db: PoolClient,t: string,i:{membershipId:string;paymentMethodId:string}) {
  await financeTenant(db, t);
  const failed = (
    await db.query(
      "SELECT id FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2 AND status IN ('failed','past_due') FOR UPDATE",
      [t, i.membershipId],
    )
  ).rows;
  if (!failed.length)
    return (
      (
        await db.query('SELECT id,state FROM service_memberships WHERE tenant_id=$1 AND id=$2', [
          t,
          i.membershipId,
        ])
      ).rows[0] ?? missing()
    );
  const m =
    (
      await db.query(
        `UPDATE service_memberships m SET payment_method_id=$3,updated_at=now() WHERE m.tenant_id=$1 AND m.id=$2 AND m.state='past_due' AND m.auto_charge
    AND EXISTS(SELECT FROM payment_methods p WHERE p.tenant_id=$1 AND p.client_id=m.client_id AND p.id=$3 AND p.disabled_at IS NULL AND p.consented_at IS NOT NULL) RETURNING *`,
        [t, i.membershipId, i.paymentMethodId],
      )
    ).rows[0] ?? missing();
  const cycles = (
    await db.query(
      `UPDATE membership_billing_cycles SET status='pending',failure_reason=NULL WHERE tenant_id=$1 AND membership_id=$2 AND status IN ('failed','past_due') RETURNING id,invoice_id`,
      [t, m.id],
    )
  ).rows;
  for (const b of cycles) await reserve(db, t, b.id, m, b.invoice_id);
  return { id: m.id, state: m.state };
}
