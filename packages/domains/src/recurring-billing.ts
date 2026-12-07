import { contactPaymentMethod } from './wallet.ts';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { authorize, commercialFacts, authorizeNamed } from '../../policy/src/index.ts';
import { HubError, withWalletSession } from './client-hub.ts';
import { quoteSenderAvailable } from '../../connectors/src/quote-messenger.ts';
import { sendHubNotification } from './client-hub-mail.ts';
import { requireHubOrigin } from './hub-origin.ts';
import { clientPolicyTarget } from './crm.ts';
import { financialCommand, financeTenant } from './financial-ledger.ts';
import { readInvoiceMoney } from './financial-invoices.ts';
import { reserveInvoiceCharge } from './financial-payments.ts';
import {
  conflict,
  forbidden,
  invalid,
  jobTarget,
  missing,
  permit,
  uuid,
  type JobContext,
} from './jobs-access.ts';
export const consentText =
  'I authorize this business to charge my selected payment method for invoices issued under these recurring service terms. I can withdraw this authorization in Client Hub.';
export const mandateEvidence = (active: boolean) => ({
  processor: { active, capabilities: ['online' as const] },
  recurringJob: true,
  payment: { mandateActive: active, transitionAllowed: true, postedImmutable: true },
});
export async function currentMandate(db: PoolClient, t: string, j: string) {
  return (
    (
      await db.query<{
        method_id: string;
        gateway_id: string;
        provider_token: string;
        type: 'card' | 'us_bank_account';
        customer_ref: string;
      }>(
        `SELECT m.id method_id,m.gateway_id,m.provider_token,m.type,w.customer_ref FROM autopay_instructions a
 JOIN jobs j ON(j.tenant_id,j.id,j.client_id)=(a.tenant_id,a.job_id,a.client_id)
 JOIN payment_methods m ON(m.tenant_id,m.id,m.client_id)=(a.tenant_id,a.payment_method_id,a.client_id)
 JOIN payment_gateways g ON(g.tenant_id,g.id)=(m.tenant_id,m.gateway_id)
 JOIN wallet_customers w ON(w.tenant_id,w.gateway_id,w.client_id)=(m.tenant_id,m.gateway_id,m.client_id)
 JOIN tenants t ON t.id=j.tenant_id WHERE j.tenant_id=$1 AND j.id=$2 AND j.kind='recurring' AND a.state='active' AND a.consent_ref IS NOT NULL
 AND m.disabled_at IS NULL AND m.mandate_ref IS NOT NULL AND g.enabled AND g.country=t.country AND g.provider='stripe_connect' AND
 (m.type='card' OR (m.type='us_bank_account' AND g.country='US' AND j.currency='USD'))`,
        [t, j],
      )
    ).rows[0] ?? null
  );
}
const termsSql = `SELECT j.id AS "jobId",j.title,j.currency,j.client_id AS "clientId",j.property_id AS "propertyId",j.status,
 b.mode,b.rrule,b.anchor_date::text AS "anchorDate",b.tzid,b.fixed_amount_minor::text AS "amountMinor",
 CASE WHEN b.fixed_amount_minor IS NULL THEN (SELECT coalesce(sum(round(l.quantity*l.unit_price_minor)),0)::text FROM job_lines l WHERE l.tenant_id=j.tenant_id AND l.job_id=j.id AND l.inventory_movement_id IS NULL) END AS "lineAmountMinor"
 FROM jobs j JOIN billing_schedules b ON(b.tenant_id,b.job_id)=(j.tenant_id,j.id) AND b.stopped_at IS NULL WHERE j.tenant_id=$1 AND j.id=$2 AND j.kind='recurring' AND j.status NOT IN('closed','archived') AND b.mode IN('periodic','per_visit')`;
// Per-visit invoices put the recurring service on line one. Apply each of its frozen tax
// rates to the authorized base so both first charges and retries use the posted tax terms.
export async function exceedsVisitAuthorization(db: PoolClient, tenant: string, job: string, invoice: string, total: string) {
  const accepted = (await db.query(`SELECT r.terms FROM autopay_instructions a JOIN recurring_mandate_requests r
    ON (r.tenant_id,r.id)=(a.tenant_id,a.request_id) WHERE a.tenant_id=$1 AND a.job_id=$2 AND r.accepted_at IS NOT NULL`,
    [tenant,job])).rows[0]?.terms;
  const terms = accepted ?? (await db.query(termsSql,[tenant,job])).rows[0];
  const base = terms?.amountMinor ?? terms?.lineAmountMinor ?? '0';
  const tax = (await db.query<{amount:string}>(`SELECT coalesce(sum(round($3::numeric*t.rate_snapshot)),0)::text AS amount
    FROM invoice_tax_lines t JOIN invoice_lines l ON(l.tenant_id,l.id)=(t.tenant_id,t.invoice_line_id)
    WHERE l.tenant_id=$1 AND l.invoice_id=$2 AND l.sequence=1`,[tenant,invoice,base])).rows[0];
  return BigInt(total) > BigInt(base) + BigInt(tax.amount);
}
const sameTerms = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  [
    'jobId',
    'clientId',
    'propertyId',
    'currency',
    'mode',
    'rrule',
    'anchorDate',
    'tzid',
    'amountMinor',
    'lineAmountMinor',
  ].every((k) => a[k] === b[k]);
export const billingContact = `c.hub_access AND (c.billing_contact OR EXISTS(SELECT FROM property_contacts pc WHERE(pc.tenant_id,pc.contact_id,pc.property_id)=(c.tenant_id,c.id,j.property_id) AND pc.billing_contact))
 AND (NOT EXISTS(SELECT FROM property_contacts x WHERE(x.tenant_id,x.contact_id)=(c.tenant_id,c.id)) OR EXISTS(SELECT FROM property_contacts x WHERE(x.tenant_id,x.contact_id,x.property_id)=(c.tenant_id,c.id,j.property_id)))`;
async function eligibleStaff(
  db: PoolClient,
  c: JobContext,
  j: string,
  withMandate: boolean,
  communication?: { purposeAllowed: boolean; optedOut: boolean; verifiedSender: boolean },
) {
  const t = c.actor.tenantId,
    target = await jobTarget(db, t, j);
  const active =
    (
      await db.query(
        "SELECT FROM payment_gateways g JOIN tenants t ON t.id=g.tenant_id AND g.country=t.country WHERE t.id=$1 AND g.enabled AND g.provider='stripe_connect'",
        [t],
      )
    ).rowCount === 1;
  const p = {
    ...c.policy,
    evidence: {
      ...c.policy.evidence,
      communication,
      ...mandateEvidence(active && withMandate),
      processor: { active, capabilities: ['online' as const] },
    },
  };
  const clientId =
    (await db.query('SELECT client_id FROM jobs WHERE tenant_id=$1 AND id=$2', [t, j])).rows[0]?.client_id ??
    missing();
  const resource = withMandate
    ? target
    : { tenantId: t, id: clientId, ...(await clientPolicyTarget(db, c.actor, clientId)) };
  const req = {
    featureId: withMandate ? 'FIN-054' : 'FIN-055',
    operation: 'write' as const,
    surface: 'api' as const,
    target: resource,
  };
  if (!authorize(p, req).allowed) forbidden();
  const facts = commercialFacts(p, req);
  if (!['region.us_ca_gb', 'subscription.paid', 'plan.connect_or_above'].every((x) => facts.has(x)))
    forbidden();
  permit(c, target, 'OPS057');
}
export async function mandateRecipient(
  db: PoolClient,
  t: string,
  j: string,
  contact: string,
  channel: 'email' | 'sms',
) {
  const sms = channel === 'sms';
  return (
    await db.query<{ address: string; opted_out: boolean }>(
      `SELECT em.normalized_value address,
    EXISTS(SELECT FROM channel_suppressions z WHERE z.tenant_id=j.tenant_id AND z.address=em.normalized_value AND z.channel=$4 AND z.scope='all' AND z.resumed_at IS NULL) opted_out
    FROM jobs j JOIN contacts c ON(c.tenant_id,c.client_id)=(j.tenant_id,j.client_id)
    JOIN contact_methods em ON(em.tenant_id,em.contact_id)=(c.tenant_id,c.id) AND em.kind=$5
    WHERE j.tenant_id=$1 AND j.id=$2 AND c.id=$3 AND coalesce((c.communication_preferences->>$6)::boolean,$7)
    AND ($4='email' OR em.normalized_value ~ '^[+][1-9][0-9]{6,14}$') AND ${billingContact}
    ORDER BY em.is_primary DESC,em.id LIMIT 1`,
      [t, j, contact, channel, sms ? 'phone' : 'email', sms ? 'smsAllowed' : 'emailAllowed', !sms],
    )
  ).rows[0];
}
export async function requestRecurringMandate(
  db: PoolClient,
  c: JobContext,
  i: { commandId: string; jobId: string; contactId: string; channel?: 'email' | 'sms' },
) {
  const t = c.actor.tenantId,
    j = uuid(i.jobId);
  permit(c, await jobTarget(db, t, j), 'OPS057');
  return financialCommand(db, c, 'recurring.mandate.requested', i, async () => {
    const terms =
      (await db.query(termsSql, [t, j])).rows[0] ??
      invalid('Configure periodic or per-visit billing on the open contract first.');
    const channel = i.channel ?? 'email';
    if (channel !== 'email' && channel !== 'sms') invalid('Select email or SMS delivery.');
    const recipient = await mandateRecipient(db, t, j, uuid(i.contactId), channel);
    if (!recipient)
      invalid(
        'Choose an opted-in billing contact with a usable address and Client Hub access to this property.',
      );
    await eligibleStaff(db, c, j, false, {
      purposeAllowed: true,
      optedOut: recipient.opted_out,
      verifiedSender:
        channel === 'sms'
          ? quoteSenderAvailable(t, channel)
          : process.env.FSM_HUB_MAIL_MODE !== 'production' || !!process.env.FSM_HUB_FROM_EMAIL,
    });
    const id = randomUUID();
    await db.query(
      'UPDATE recurring_mandate_requests SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND job_id=$2 AND revoked_at IS NULL AND accepted_at IS NULL',
      [t, j],
    );
    await db.query(
      'INSERT INTO recurring_mandate_requests(tenant_id,id,job_id,client_id,contact_id,requested_by,terms) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [t, id, j, terms.clientId, i.contactId, c.actor.memberId, { ...terms, consentText, termsVersion: 1 }],
    );
    await db.query(
      `INSERT INTO autopay_instructions(tenant_id,job_id,client_id,state,request_channel,request_id) VALUES($1,$2,$3,'requested',$5,$4)
   ON CONFLICT(tenant_id,job_id) DO UPDATE SET request_channel=CASE WHEN autopay_instructions.state='active' THEN autopay_instructions.request_channel ELSE excluded.request_channel END,request_id=CASE WHEN autopay_instructions.state='active' THEN autopay_instructions.request_id ELSE excluded.request_id END,state=CASE WHEN autopay_instructions.state='active' THEN 'active' ELSE 'requested' END`,
      [t, j, terms.clientId, id, channel],
    );
    const origin = requireHubOrigin({
      production: process.env.FSM_HUB_MAIL_MODE === 'production',
      message: 'Configure the secure Client Hub origin.',
      onError: invalid,
    });
    const link = new URL('/recurring', origin);
    link.searchParams.set('tenant', t);
    link.searchParams.set('request', id);
    if (channel === 'sms') {
      await db.query(
        'INSERT INTO recurring_mandate_messages(tenant_id,id,recipient,body) VALUES($1,$2,$3,$4)',
        [
          t,
          id,
          recipient.address,
          'Review your recurring service terms and authorize a saved payment method in Client Hub. ' + link,
        ],
      );
    } else
      await sendHubNotification(db, t, i.contactId, {
        recipient: recipient.address,
        subject: 'Automatic payment authorization requested',
        body: `Sign in to Client Hub for ${terms.title} to review your recurring service terms and choose a saved payment method.\n\n${link}`,
      });
    return { id, state: 'requested' };
  });
}
export async function listHubMandates(pool: Pool, token: string) {
  return withWalletSession(pool, token, false, async (db, c, gateway) => {
    const rows = (
      await db.query(
        `SELECT r.id,r.terms,(r.accepted_at IS NOT NULL AND a.request_id=r.id AND a.state='active') active,
    r.accepted_at IS NULL AS pending FROM recurring_mandate_requests r JOIN jobs j ON(j.tenant_id,j.id,j.client_id)=(r.tenant_id,r.job_id,r.client_id)
    JOIN contacts c ON (c.tenant_id,c.id)=(r.tenant_id,r.contact_id) LEFT JOIN autopay_instructions a ON(a.tenant_id,a.job_id)=(r.tenant_id,r.job_id)
    WHERE r.tenant_id=$1 AND r.client_id=$2 AND r.contact_id=$3 AND r.revoked_at IS NULL AND j.status NOT IN('closed','archived')
    AND (r.accepted_at IS NULL OR (a.request_id=r.id AND a.state='active')) AND ${billingContact} ORDER BY r.requested_at DESC`,
        [c.tenantId, c.clientId, c.contactId],
      )
    ).rows;
    const methods = (
      await db.query(
        `SELECT id,type,brand,last_four AS "lastFour" FROM payment_methods p WHERE tenant_id=$1 AND client_id=$2 AND gateway_id=$3 AND ${contactPaymentMethod('$4')} AND disabled_at IS NULL AND mandate_ref IS NOT NULL
    AND (type='card' OR (type='us_bank_account' AND EXISTS(SELECT FROM tenants WHERE id=$1 AND country='US' AND currency='USD'))) ORDER BY consented_at DESC`,
        [c.tenantId, c.clientId, gateway, c.contactId],
      )
    ).rows;
    return { requests: rows, methods, consentText };
  });
}
export function changeHubMandate(
  pool: Pool,
  token: string,
  i: { requestId: string; methodId?: string; action: 'authorize' | 'withdraw'; consent?: boolean },
) {
  return withWalletSession(pool, token, true, async (db, c, gateway) => {
    const t = c.tenantId;
    await financeTenant(db, t);
    const r = (
      await db.query(
        `SELECT r.* FROM recurring_mandate_requests r JOIN jobs j ON(j.tenant_id,j.id,j.client_id)=(r.tenant_id,r.job_id,r.client_id)
   JOIN contacts c ON(c.tenant_id,c.id)=(r.tenant_id,r.contact_id) WHERE r.tenant_id=$1 AND r.id=$2 AND r.contact_id=$3 AND r.client_id=$4 AND ${billingContact} FOR UPDATE OF r`,
        [t, uuid(i.requestId), c.contactId, c.clientId],
      )
    ).rows[0];
    if (!r) throw new HubError('NOT_FOUND', 'Payment authorization unavailable.');
    if (i.action === 'withdraw') {
      if (!r.revoked_at) {
        await db.query(
          "UPDATE autopay_instructions SET state='cancelled' WHERE tenant_id=$1 AND job_id=$2 AND request_id=$3",
          [t, r.job_id, r.id],
        );
        await db.query(
          'UPDATE recurring_mandate_requests SET revoked_at=now() WHERE tenant_id=$1 AND id=$2',
          [t, r.id],
        );
      }
      return { id: r.id, state: 'withdrawn' };
    }
    const method = uuid(i.methodId ?? '');
    if (i.consent !== true || r.revoked_at)
      throw new HubError('CONFLICT', 'Confirm the current payment authorization.');
    if (r.accepted_at) {
      if (r.method_id === method) return { id: r.id, state: 'active' };
      throw new HubError('CONFLICT', 'This authorization was already used.');
    }
    const terms = (await db.query(termsSql, [t, r.job_id])).rows[0];
    if (!terms || !sameTerms(r.terms, terms))
      throw new HubError('CONFLICT', 'The recurring terms changed. Request a new authorization.');
    const pm = (
      await db.query(
        `SELECT p.mandate_ref FROM payment_methods p JOIN tenants t ON t.id=p.tenant_id JOIN wallet_customers w ON(w.tenant_id,w.client_id,w.gateway_id)=(p.tenant_id,p.client_id,p.gateway_id)
  WHERE p.tenant_id=$1 AND p.id=$2 AND p.client_id=$3 AND p.gateway_id=$4 AND ${contactPaymentMethod('$5')} AND p.disabled_at IS NULL AND p.mandate_ref IS NOT NULL AND
  (p.type='card' OR (p.type='us_bank_account' AND t.currency='USD' AND t.country='US'))`,
        [t, method, c.clientId, gateway, c.contactId],
      )
    ).rows[0];
    if (!pm) throw new HubError('CONFLICT', 'Choose an authorized payment method from your wallet.');
    await db.query(
      'UPDATE recurring_mandate_requests SET accepted_at=clock_timestamp(),accepted_session_id=$3,method_id=$4 WHERE tenant_id=$1 AND id=$2',
      [t, r.id, c.sessionId, method],
    );
    await db.query(
      "UPDATE autopay_instructions SET state='active',payment_method_id=$3,consent_ref=$4,request_id=$5 WHERE tenant_id=$1 AND job_id=$2",
      [t, r.job_id, method, pm.mandate_ref, r.id],
    );
    return { id: r.id, state: 'active' };
  });
}
export async function assertAuthorizedTerms(db: PoolClient, t: string, j: string) {
  const r = (
    await db.query(
      "SELECT r.terms,r.revoked_at FROM autopay_instructions a JOIN recurring_mandate_requests r ON(r.tenant_id,r.id)=(a.tenant_id,a.request_id) WHERE a.tenant_id=$1 AND a.job_id=$2 AND a.state='active'",
      [t, j],
    )
  ).rows[0];
  if (!r) return true; // Prior versions retain the original verified processor mandate.
  const live = (await db.query(termsSql, [t, j])).rows[0];
  return !r.revoked_at && !!live && sameTerms(r.terms, live);
}
export async function recurringBillingStatus(db: PoolClient, c: JobContext, j: string) {
  const t = c.actor.tenantId,
    target = await jobTarget(db, t, uuid(j));
  permit(c, target, 'OPS059', 'read');
  const detail = (
    await db.query(
      'SELECT b.billing_error,a.state,(SELECT m.state FROM recurring_mandate_messages m JOIN recurring_mandate_requests r ON(r.tenant_id,r.id)=(m.tenant_id,m.id) WHERE r.tenant_id=j.tenant_id AND r.job_id=j.id AND r.revoked_at IS NULL ORDER BY r.requested_at DESC LIMIT 1) delivery_state FROM jobs j LEFT JOIN billing_schedules b ON(b.tenant_id,b.job_id)=(j.tenant_id,j.id) AND b.stopped_at IS NULL LEFT JOIN autopay_instructions a ON(a.tenant_id,a.job_id)=(j.tenant_id,j.id) WHERE j.tenant_id=$1 AND j.id=$2',
      [t, j],
    )
  ).rows[0];
  const pricing = authorize(c.policy, {
    featureId: 'OPS059',
    surface: 'api',
    operation: 'read',
    target: { ...target, fields: { price: 'price' } },
    requestedFields: ['price'],
  });
  const history = authorizeNamed(c.policy, 'recurringBillingHistory', {
    featureId: 'OPS059',
    surface: 'api',
    operation: 'read',
    target,
  });
  if (!pricing.allowed || !pricing.fields.includes('price') || !history.allowed) forbidden();
  const contacts = (
    await db.query(
      `SELECT c.id,c.display_name name FROM jobs j JOIN contacts c ON(c.tenant_id,c.client_id)=(j.tenant_id,j.client_id) WHERE j.tenant_id=$1 AND j.id=$2 AND (coalesce((c.communication_preferences->>'emailAllowed')::boolean,true) OR coalesce((c.communication_preferences->>'smsAllowed')::boolean,false)) AND ${billingContact} ORDER BY c.display_name`,
      [t, j],
    )
  ).rows;
  const cycles = (
    await db.query(
      `SELECT c.id,c.invoice_id AS "invoiceId",c.cycle_on::text AS "cycleOn",i.number,i.currency,i.total_minor::text AS "totalMinor",invoice_unallocated(c.tenant_id,c.invoice_id)::text AS "outstandingMinor",
  coalesce(c.hold_reason,r.reason) AS "recoveryReason",((c.hold_reason IS NOT NULL AND i.state='issued') OR (r.resolved_at IS NULL AND r.id IS NOT NULL)) AS "needsRecovery",
  (SELECT coalesce(jsonb_agg(jsonb_build_object('id',a.id,'state',a.state,'lastFour',m.last_four,'error',a.error_code) ORDER BY a.created_at),'[]') FROM recurring_charge_dispatch d JOIN payment_attempts a ON(a.tenant_id,a.id)=(d.tenant_id,d.id) LEFT JOIN payment_methods m ON(m.tenant_id,m.id)=(a.tenant_id,a.method_id) WHERE d.tenant_id=c.tenant_id AND d.cycle_id=c.id) attempts
  FROM recurring_invoice_cycles c JOIN invoices i ON(i.tenant_id,i.id)=(c.tenant_id,c.invoice_id) LEFT JOIN recurring_payment_recoveries r ON(r.tenant_id,r.cycle_id)=(c.tenant_id,c.id)
  WHERE c.tenant_id=$1 AND c.job_id=$2 ORDER BY c.cycle_on DESC,c.created_at DESC LIMIT 100`,
      [t, j],
    )
  ).rows;
  return {
    mandateState: detail.state,
    deliveryState: detail.delivery_state,
    error: detail.billing_error,
    contacts,
    cycles,
  };
}
export async function reserveCycle(
  db: PoolClient,
  t: string,
  cycleId: string,
  member: string,
  commandId: string,
) {
  const c =
    (
      await db.query(
        'SELECT c.job_id,c.invoice_id,i.client_id FROM recurring_invoice_cycles c JOIN invoices i ON(i.tenant_id,i.id)=(c.tenant_id,c.invoice_id) WHERE c.tenant_id=$1 AND c.id=$2 AND NOT c.manual',
        [t, cycleId],
      )
    ).rows[0] ?? missing();
  const inv = await readInvoiceMoney(db, t, c.invoice_id),
    m = await currentMandate(db, t, c.job_id);
  if (!m || !(await assertAuthorizedTerms(db, t, c.job_id)))
    conflict('A current automatic payment authorization is required.');
  const charge = await reserveInvoiceCharge(db, {
    tenantId: t,
    clientId: c.client_id,
    invoiceId: inv.id,
    gatewayId: m.gateway_id,
    methodId: m.method_id,
    memberId: member,
    commandId,
    amountMinor: inv.outstandingMinor,
    channel: 'autopay',
    initiator: 'autopay',
  });
  await db.query(
    'INSERT INTO recurring_charge_dispatch(tenant_id,id,cycle_id,authorized_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [t, charge.attemptId, cycleId, member],
  );
  return charge;
}
export async function retryRecurringCharge(
  db: PoolClient,
  c: JobContext,
  i: { commandId: string; cycleId: string },
) {
  const t = c.actor.tenantId,
    cycle = uuid(i.cycleId),
    row =
      (await db.query('SELECT job_id FROM recurring_invoice_cycles WHERE tenant_id=$1 AND id=$2', [t, cycle]))
        .rows[0] ?? missing();
  if (!(await currentMandate(db, t, row.job_id)))
    conflict('A current automatic payment authorization is required.');
  await eligibleStaff(db, c, row.job_id, true);
  return financialCommand(db, c, 'recurring.collection.retry', i, async () => {
    const recovery = (
      await db.query(
        `SELECT a.state,c.visit_id,c.job_id,c.invoice_id,i.total_minor::text AS total FROM recurring_payment_recoveries r
   JOIN recurring_invoice_cycles c ON(c.tenant_id,c.id)=(r.tenant_id,r.cycle_id) JOIN invoices i ON(i.tenant_id,i.id)=(c.tenant_id,c.invoice_id)
   JOIN payment_attempts a ON(a.tenant_id,a.id)=(r.tenant_id,r.latest_attempt_id)
   WHERE r.tenant_id=$1 AND r.cycle_id=$2 AND r.resolved_at IS NULL`,
        [t, cycle],
      )
    ).rows[0];
    if (recovery?.state !== 'failed') conflict('Only a declined, unresolved invoice can be retried.');
    if (recovery.visit_id && await exceedsVisitAuthorization(db,t,recovery.job_id,recovery.invoice_id,recovery.total))
      conflict('The invoice exceeds the authorized amount. The customer must review and pay it in Client Hub.');
    const charge = await reserveCycle(db, t, cycle, c.actor.memberId, i.commandId);
    return { id: charge.attemptId, state: charge.state };
  });
}
