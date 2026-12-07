import { randomUUID } from 'node:crypto';
import {resolveInvoiceTerms} from './invoice-terms.ts';
import type { Pool, PoolClient } from 'pg';
import { issueInvoiceDocument } from './financial-invoices.ts';
import { financeTenant } from './financial-ledger.ts';
import { BankDebitLimitError, declineInvoiceCharge } from './financial-payments.ts';
import { loadInvoiceOrder, receiveInvoiceCharge } from './invoice-checkout.ts';
import { invoicePaymentRail } from '../../connectors/src/invoice-payments.ts';
import { authorizeJobWorker } from './jobs-worker.ts';
import { exceedsVisitAuthorization, assertAuthorizedTerms, currentMandate, mandateEvidence, reserveCycle } from './recurring-billing.ts';
type Status = 'idle' | 'issued' | 'collected' | 'processing' | 'held' | 'declined';
import { recurringTransaction as tx } from './recurring-transaction.ts';

const cycleSource = `FROM billing_schedules b JOIN jobs j ON(j.tenant_id,j.id)=(b.tenant_id,b.job_id)
 LEFT JOIN LATERAL(SELECT v.id,v.completed_at,e.revenue_minor FROM visits v JOIN job_visit_earnings e ON (e.tenant_id,e.job_id,e.visit_id)=(v.tenant_id,v.job_id,v.id)
  WHERE b.mode='per_visit' AND v.tenant_id=b.tenant_id AND v.job_id=b.job_id AND v.completed_at>=b.configured_at AND v.completed_at <= $2::timestamptz
   AND (v.completed_at AT TIME ZONE b.tzid)::date>=b.anchor_date AND NOT EXISTS(SELECT FROM recurring_invoice_cycles h WHERE h.tenant_id=b.tenant_id AND h.job_id=b.job_id AND h.visit_id=v.id)
  ORDER BY v.completed_at,v.id LIMIT 1) v ON true
 WHERE b.tenant_id=$1 AND b.stopped_at IS NULL AND b.autocollect AND b.retry_at<=statement_timestamp() AND j.kind='recurring' AND j.status NOT IN('closed','archived')
 AND ((b.mode='periodic' AND b.next_bill_at<=$2::timestamptz AND (j.ends_on IS NULL OR (b.next_bill_at AT TIME ZONE b.tzid)::date<=j.ends_on)) OR v.id IS NOT NULL)`;
const dispatchSource = `FROM recurring_charge_dispatch d JOIN payment_attempts a ON(a.tenant_id,a.id)=(d.tenant_id,d.id)
 WHERE d.tenant_id=$1 AND a.state IN('created','processing','requires_action') AND d.retry_at<=statement_timestamp()`;
export async function nextBillingDay(db: PoolClient, anchor: string, due: string, rrule: string, timezone: string) {
  const row=(await db.query<{next:Date}>(
    'SELECT fsm.next_billing_date($1::date,$2::date,$3)::timestamp AT TIME ZONE $4 AS next',
    [anchor,due,rrule,timezone])).rows[0];
  return row.next;
}
async function issueDue(db: PoolClient, t: string, asOf: string): Promise<Status | 'deferred'> {
  if (!(await db.query('SELECT 1 ' + cycleSource + ' LIMIT 1', [t, asOf])).rowCount) return 'idle';
  await financeTenant(db, t);
  const s = (
    await db.query(
      `SELECT b.id,b.authorized_by,b.version,b.job_id,b.tzid,b.mode,b.anchor_date::text AS anchor,b.rrule,b.fixed_amount_minor::text AS fixed,j.client_id,j.property_id,j.currency,j.title,
   v.id AS visit_id,v.revenue_minor::text earned,((coalesce(v.completed_at,b.next_bill_at)) AT TIME ZONE b.tzid)::date::text due ` +
        cycleSource +
        ' ORDER BY coalesce(v.completed_at,b.next_bill_at),b.id LIMIT 1 FOR UPDATE OF b SKIP LOCKED',
      [t, asOf],
    )
  ).rows[0];
  if (!s) return 'idle';
  const m = await currentMandate(db, t, s.job_id);
  const lineage = { id: s.id, authorized_by: s.authorized_by, job_id: s.job_id, revision: s.version };
  const permitted = await authorizeJobWorker(db, t, lineage, 'FIN-054', mandateEvidence(!!m), true);
  const amount = s.mode === 'periodic' ? s.fixed : s.earned;
  if (
    !permitted ||
    !(await assertAuthorizedTerms(db, t, s.job_id)) ||
    amount === null ||
    BigInt(amount) <= 0
  ) {
    await db.query(
      "UPDATE billing_schedules SET billing_error=$3,retry_at=now()+interval '1 hour' WHERE tenant_id=$1 AND id=$2",
      [
        t,
        s.id,
        !m
          ? 'mandate'
          : !permitted
            ? 'permission'
            : amount === null || BigInt(amount) <= 0
              ? 'amount'
              : 'changed_terms',
      ],
    );
    return 'held';
  }
  const source = s.visit_id ? 'visit/' + s.visit_id : 'period/' + s.due;
  const prior = (
    await db.query(
      'SELECT id FROM recurring_invoice_cycles WHERE tenant_id=$1 AND job_id=$2 AND source_key=$3',
      [t, s.job_id, source],
    )
  ).rows[0];
  if (!prior) {
    await db.query('SAVEPOINT issue_cycle');
    try {
      const terms = await resolveInvoiceTerms(db, t, s.client_id, s.due);
      const draft = {
        tenantId: t,
        clientId: s.client_id,
        propertyId: s.property_id,
        jobId: s.job_id,
        memberId: s.authorized_by,
        visitId: s.visit_id,
        sourceKey: 'recurring/' + s.job_id + '/' + source,
        issuedOn: s.due,
        dueOn: terms.dueOn,
        appliedTerm: { id: terms.termId, label: terms.label },
        currency: s.currency,
        lines: [{ description: s.title, quantity: '1', unitPriceMinor: amount, taxable: true }],
        allowPartial: false,
        allowCard: true,
        allowAch: m?.type === 'us_bank_account',
        ...(s.visit_id ? {} : { billingScheduleId: s.id, cycleOn: s.due })
      };
      const invoice = await issueInvoiceDocument(db, draft);
      const hold = s.visit_id && await exceedsVisitAuthorization(db,t,s.job_id,invoice.id,invoice.totalMinor)
        ? 'exceeds_authorized_amount' : null;
      const c = (
        await db.query(
          `INSERT INTO recurring_invoice_cycles(tenant_id,job_id,schedule_id,source_key,cycle_on,visit_id,invoice_id,hold_reason)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
          [t, s.job_id, s.id, source, s.due, s.visit_id, invoice.id, hold]
        )
      ).rows[0];
      if (hold) {
        await db.query('RELEASE SAVEPOINT issue_cycle');
        await db.query('UPDATE billing_schedules SET billing_error=$3 WHERE tenant_id=$1 AND id=$2',[t,s.id,hold]);
        return 'held';
      }
      await reserveCycle(db, t, c.id, s.authorized_by, randomUUID());
      await db.query('RELEASE SAVEPOINT issue_cycle');
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT issue_cycle');
      await db.query('RELEASE SAVEPOINT issue_cycle');
      const reason = error instanceof BankDebitLimitError ? 'bank_debit_limit' : 'cycle_reservation_failed';
      await db.query(
        "UPDATE billing_schedules SET billing_error=$3,retry_at=now()+interval '1 hour' WHERE tenant_id=$1 AND id=$2",
        [t, s.id, reason]
      );
      console.warn('billing.recurring_cycle_held', {
        tenantId: t,
        scheduleId: s.id,
        jobId: s.job_id,
        cycle: source,
        reason,
        code: (error as { code?: string })?.code,
        retrySeconds: 3600
      });
      return 'deferred';
    }
  }
  const next = s.mode === 'periodic' ? await nextBillingDay(db, s.anchor, s.due, s.rrule, s.tzid) : null;
  await db.query(
    'UPDATE billing_schedules SET next_bill_at=$3,billing_error=NULL,retry_at=now() WHERE tenant_id=$1 AND id=$2',
    [t, s.id, next],
  );
  return 'issued';
}
async function submitCharge(db: PoolClient, t: string): Promise<Status> {
  if (!(await db.query('SELECT 1 ' + dispatchSource + ' LIMIT 1', [t])).rowCount) return 'idle';
  await financeTenant(db, t, true);
  const row = (
    await db.query(
      'SELECT d.id,d.cycle_id,d.send_started_at,d.authorized_by,a.job_id,a.method_id,a.gateway_intent_ref,d.tries ' +
        dispatchSource +
        ' ORDER BY d.retry_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED',
      [t],
    )
  ).rows[0];
  if (!row) return 'idle';
  const order = await loadInvoiceOrder(db, t, row.id),
    rail = invoicePaymentRail(order.merchant);
  const m = await currentMandate(db, t, row.job_id);
  const permitted = await authorizeJobWorker(
    db,
    t,
    { id: row.id, revision: 1, authorized_by: row.authorized_by, job_id: row.job_id },
    'FIN-054',
    mandateEvidence(!!m),
  );
  if (
    !order.providerRef &&
    (!permitted ||
      !m ||
      m.method_id !== row.method_id ||
      !(await assertAuthorizedTerms(db, t, row.job_id)) ||
      order.old)
  ) {
    if (row.send_started_at) {
      await db.query(
        "UPDATE recurring_charge_dispatch SET retry_at=now()+interval '6 hours',error_code='provider_review' WHERE tenant_id=$1 AND id=$2",
        [t, row.id],
      );
      return 'held';
    }
    await declineInvoiceCharge(db, {
      tenantId: t,
      attemptId: row.id,
      gatewayId: order.gatewayId,
      reason: 'authorization_changed',
    });
    return 'declined';
  }
  // Commit a marker before the first external side effect. The next transaction uses the
  // same reserved attempt ID as the provider idempotency key, including after crashes.
  if (!row.send_started_at) {
    await db.query(
      'UPDATE recurring_charge_dispatch SET send_started_at=now(),retry_at=now() WHERE tenant_id=$1 AND id=$2',
      [t, row.id],
    );
    return 'processing';
  }
  await db.query('SAVEPOINT provider_operation');
  try {
    const charge = order.providerRef
      ? await rail.retrieveIntent(db, order, order.providerRef)
      : await rail.chargeOffSession(db, order, {
          customerRef: m!.customer_ref,
          methodRef: m!.provider_token,
          type: m!.type,
        });
    await receiveInvoiceCharge(db, order, charge);
    await db.query(
      "UPDATE recurring_charge_dispatch SET tries=tries+1,error_code=NULL,retry_at=now()+interval '30 seconds' WHERE tenant_id=$1 AND id=$2",
      [t, row.id],
    );
    await db.query('RELEASE provider_operation');
    return charge.status === 'succeeded'
      ? 'collected'
      : charge.status === 'declined'
        ? 'declined'
        : 'processing';
  } catch (e) {
    await db.query('ROLLBACK TO provider_operation');
    await db.query(
      "UPDATE recurring_charge_dispatch SET tries=tries+1,error_code='processor_unavailable',retry_at=now()+make_interval(secs=>least(3600,15*(2^least(tries,8))::int)) WHERE tenant_id=$1 AND id=$2",
      [t, row.id],
    );
    await db.query('RELEASE provider_operation');
    if ((e as { code?: string }).code && /^\d{2}/.test((e as { code: string }).code)) throw e;
    return 'held';
  }
}
/** Issuance commits before any external charge. At most one due invoice and one charge are touched per poll. */
export async function drainRecurringBilling(
  pool: Pool,
  tenantId: string,
  at: Date = new Date(),
): Promise<{ issuance: Status; collection: Status }> {
  const issue = () => tx(pool, tenantId, (db) => issueDue(db, tenantId, at.toISOString()));
  let issuance = await issue();
  if (issuance === 'deferred') {
    // Try the next customer immediately. Always leave time in this poll for existing dispatches.
    const next = await issue();
    issuance = next === 'deferred' || next === 'idle' ? 'held' : next;
  }
  let collection = await tx(pool, tenantId, (db) => submitCharge(db, tenantId));
  if (collection === 'processing') collection = await tx(pool, tenantId, (db) => submitCharge(db, tenantId));
  return { issuance, collection };
}
