import { WorkError } from './workforce-access.ts';
import {isRecordedPaymentMethod, type RecordedPaymentMethod} from '../../contracts/src/recorded-payments.ts';
import { randomUUID } from 'node:crypto';
import { storePaymentReceipt } from './financial-receipts.ts';
import type { PoolClient } from 'pg';
import {
  bad,
  conflict,
  day,
  emitMoneyEvent,
  financeTenant,
  fingerprint,
  id,
  lost,
  money,
  note,
  postJournal,
  type Posting,
} from './financial-ledger.ts';
import { readInvoiceMoney, type InvoiceSummary } from './financial-invoices.ts';

export interface ReservationInput {
  tenantId: string;
  invoiceId: string;
  clientId: string;
  gatewayId: string;
  methodId?: string | null;
  memberId?: string | null;
  commandId: string;
  amountMinor: string;
  tipMinor?: string;
  channel: 'card' | 'ach' | 'autopay';
  initiator: 'customer' | 'autopay';
}
export interface ChargeReservation {
  attemptId: string;
  invoiceId: string;
  clientId: string;
  gatewayId: string;
  amountMinor: string;
  tipMinor: string;
  currency: string;
  state: string;
}
interface ChargeRow extends ChargeReservation {
  quoteId: string | null;
  jobId: string | null;
  reservationHash: Buffer;
  actorId: string | null;
  providerRef: string | null;
  channel: string;
}
const attemptCols = `id AS "attemptId",invoice_id AS "invoiceId",quote_id AS "quoteId",client_id AS "clientId",gateway_id AS "gatewayId",principal_minor::text AS "amountMinor",tip_minor::text AS "tipMinor",currency,state,job_id AS "jobId",reservation_hash AS "reservationHash",finance_actor_id AS "actorId",gateway_intent_ref AS "providerRef",channel`;
const summary = (a: ChargeRow): ChargeReservation => ({
  attemptId: a.attemptId,
  invoiceId: a.invoiceId,
  clientId: a.clientId,
  gatewayId: a.gatewayId,
  amountMinor: a.amountMinor,
  tipMinor: a.tipMinor,
  currency: a.currency,
  state: a.state,
});
export class BankDebitLimitError extends WorkError {}
export async function checkAchCapacity(
  db: PoolClient,
  t: string,
  gatewayId: string,
  gateway: {
    timezone: string;
    ach_transaction_limit_minor: string;
    ach_day_limit_minor: string;
    ach_30_day_limit_minor: string;
  },
  debit: bigint
) {
  // financeTenant serializes reservations. Unsettled debits consume capacity alongside settled sales.
  const usage = (
    await db.query(
      `SELECT coalesce(sum(p.principal_minor+p.tip_minor) FILTER(WHERE
          (p.created_at AT TIME ZONE $3)::date=(now() AT TIME ZONE $3)::date),0)::text daily,
          coalesce(sum(p.principal_minor+p.tip_minor),0)::text rolling
          FROM payment_attempts p LEFT JOIN payment_methods pm ON(pm.tenant_id,pm.id)=(p.tenant_id,p.method_id)
          WHERE p.tenant_id=$1 AND p.gateway_id=$2 AND (p.channel='ach' OR (p.channel='autopay' AND pm.type='us_bank_account'))
          AND p.state NOT IN('failed','cancelled') AND p.created_at>now()-interval '30 days'`,
      [t, gatewayId, gateway.timezone]
    )
  ).rows[0];
  if (
    debit > BigInt(gateway.ach_transaction_limit_minor) ||
    debit + BigInt(usage.daily) > BigInt(gateway.ach_day_limit_minor) ||
    debit + BigInt(usage.rolling) > BigInt(gateway.ach_30_day_limit_minor)
  )
    throw new BankDebitLimitError('CONFLICT', 'This bank debit exceeds the payment account’s current limit.');
}
export async function reserveInvoiceCharge(db: PoolClient, i: ReservationInput): Promise<ChargeReservation> {
  const t = i.tenantId,
    amt = money(i.amountMinor, true),
    tip = money(i.tipMinor ?? '0'),
    key = id(i.commandId);
  await financeTenant(db, t);
  if ((i.initiator === 'autopay') !== (i.channel === 'autopay') || !['autopay', 'card', 'ach'].includes(i.channel))
    return bad('Invalid charge channel.');
  const old = (
    await db.query<ChargeRow>(
      `SELECT ${attemptCols} FROM payment_attempts WHERE tenant_id=$1 AND idempotency_key=$2`,
      [t, key]
    )
  ).rows[0];
  const hash = fingerprint(i);
  if (old) {
    if (old.clientId !== i.clientId || !old.reservationHash?.equals(hash))
      return conflict('Charge command already exists.');
    return summary(old);
  }
  await db.query('SELECT FROM invoices WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, id(i.invoiceId)]);
  const inv = await readInvoiceMoney(db, t, i.invoiceId);
  if (inv.clientId !== i.clientId) return lost('Invoice unavailable.');
  if (inv.state !== 'issued' || amt > BigInt(inv.availableMinor))
    return conflict('This invoice cannot accept that payment.');
  if (
    (inv.isProgress || !inv.allowPartial || i.initiator === 'autopay') &&
    amt !== BigInt(inv.outstandingMinor)
  )
    return conflict('This invoice requires its full outstanding balance.');
  const gateway = (
    await db.query(
      'SELECT g.id,g.country,t.timezone,g.ach_transaction_limit_minor,g.ach_day_limit_minor,g.ach_30_day_limit_minor FROM payment_gateways g JOIN tenants t ON t.id=g.tenant_id WHERE g.tenant_id=$1 AND g.id=$2 AND g.enabled AND g.country=t.country',
      [t, id(i.gatewayId)]
    )
  ).rows[0];
  if (!gateway) return lost('Active payment gateway unavailable.');
  const method = i.methodId
    ? (
        await db.query(
          'SELECT type,mandate_ref FROM payment_methods WHERE tenant_id=$1 AND id=$2 AND client_id=$3 AND gateway_id=$4 AND disabled_at IS NULL AND consented_at IS NOT NULL',
          [t, id(i.methodId), i.clientId, i.gatewayId]
        )
      ).rows[0]
    : null;
  if (i.methodId && !method) return lost('Authorized payment method unavailable.');
  if(i.methodId && ((i.channel==='card' && method.type!=='card') || (i.channel==='ach' && method.type!=='us_bank_account') || (method.type==='us_bank_account' && !method.mandate_ref))) return conflict('The confirmed payment method does not match this charge.');
  if (i.channel === 'ach' || method?.type === 'us_bank_account') {
    if (
      !inv.allowAch ||
      (i.channel !== 'ach' && i.initiator !== 'autopay') ||
      gateway.country !== 'US' ||
      inv.currency !== 'USD' ||
      (i.channel !== 'ach' && !method?.mandate_ref)
    )
      return conflict('ACH is unavailable for this invoice and payment channel.');
    if (i.channel === 'ach' && !gateway.ach_transaction_limit_minor)
      return conflict('Bank debits are unavailable for this payment account.');
    if (gateway.ach_transaction_limit_minor) {
      await checkAchCapacity(db,t,i.gatewayId,gateway,amt+tip);
    }
  } else if (!inv.allowCard) return conflict('Cards are disabled for this invoice.');
  const src =
    (
      await db.query(
        'SELECT job_id FROM invoice_sources WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY job_id LIMIT 1',
        [t, i.invoiceId]
      )
    ).rows[0]?.job_id ?? null;
  if (
    i.initiator === 'autopay' &&
    (!i.methodId ||
      tip !== 0n ||
      !(
        await db.query(
          "SELECT FROM autopay_instructions WHERE tenant_id=$1 AND client_id=$2 AND job_id=$3 AND payment_method_id=$4 AND state='active' AND consent_ref IS NOT NULL UNION ALL SELECT FROM membership_billing_cycles b JOIN service_memberships m ON(m.tenant_id,m.id)=(b.tenant_id,b.membership_id) WHERE b.tenant_id=$1 AND b.invoice_id=$5 AND b.status='pending' AND m.client_id=$2 AND m.payment_method_id=$4 AND m.auto_charge AND m.state IN ('active','past_due')",
          [t, i.clientId, src, i.methodId, i.invoiceId]
        )
      ).rowCount)
  )
    return conflict('Active consent for automatic billing is required.');
  const a = (
    await db.query<ChargeRow>(
      `INSERT INTO payment_attempts(tenant_id,client_id,gateway_id,method_id,invoice_id,job_id,currency,principal_minor,tip_minor,channel,state,idempotency_key,reservation_kind,reservation_hash,finance_actor_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'created',$11,$12,$13,$14) RETURNING ${attemptCols}`,
      [
        t,
        i.clientId,
        i.gatewayId,
        i.methodId ?? null,
        i.invoiceId,
        src,
        inv.currency,
        amt.toString(),
        tip.toString(),
        i.channel,
        key,
        i.initiator,
        hash,
        i.memberId ?? null,
      ]
    )
  ).rows[0];
  return summary(a);
}
async function lockedAttempt(db: PoolClient, t: string, key: string, gateway: string) {
  await financeTenant(db, t, true);
  const r = (
    await db.query<ChargeRow>(
      `SELECT ${attemptCols} FROM payment_attempts WHERE tenant_id=$1 AND id=$2 AND gateway_id=$3 AND reservation_kind IS NOT NULL FOR UPDATE`,
      [t, id(key), id(gateway)]
    )
  ).rows[0];
  return r ?? lost('Payment attempt unavailable.');
}
export async function declineInvoiceCharge(
  db: PoolClient,
  i: { tenantId: string; attemptId: string; gatewayId: string; providerRef?: string | null; reason: string }
) {
  const r = await lockedAttempt(db, i.tenantId, i.attemptId, i.gatewayId);
  if (r.providerRef && i.providerRef && r.providerRef !== i.providerRef)
    return conflict('Provider reference differs from the reserved charge.');
  if (r.state === 'succeeded' || r.state === 'failed') return { attemptId: r.attemptId, state: r.state };
  await db.query(
    "UPDATE payment_attempts SET state='failed',error_code=$3,gateway_intent_ref=coalesce(gateway_intent_ref,$4) WHERE tenant_id=$1 AND id=$2",
    [i.tenantId, r.attemptId, note(i.reason, 160) || 'declined', i.providerRef ?? null]
  );
  return { attemptId: r.attemptId, state: 'failed' };
}
export async function updateInvoicePaid(
  db: PoolClient,
  t: string,
  invoice: string,
  entry: string,
  actor: string | null
) {
  const r = (
    await db.query(
      "UPDATE invoices SET state='paid',revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND state='issued' AND invoice_unallocated(tenant_id,id)=0 RETURNING revision",
      [t, invoice]
    )
  ).rows[0];
  if (r)
    await db.query(
      "INSERT INTO invoice_changes(tenant_id,invoice_id,revision,reason,actor_id,entry_id,previous_state,new_state) VALUES($1,$2,$3,'Balance settled',$4,$5,'issued','paid')",
      [t, invoice, r.revision, actor, entry]
    );
}
interface PaymentWrite {
  tenantId: string;
  invoice: InvoiceSummary;
  clientId: string;
  jobId: string | null;
  principal: bigint;
  tip: bigint;
  memo: string;
  when: string;
  effectiveOn: string;
  key: string;
  method: string;
  attemptId?: string;
  actor?: string | null;
  ref?: string | null;
  online: boolean;
  externallySettled?: boolean;
}
async function writePayment(db: PoolClient, i: PaymentWrite) {
  const { tenantId: t, invoice: inv } = i,
    payment = randomUUID(),
    due = inv.state === 'issued' ? BigInt(inv.outstandingMinor) : 0n,
    applied = i.principal < due ? i.principal : due,
    excess = i.principal - applied;
  const dims = { clientId: i.clientId, jobId: i.jobId },
    lines: Posting[] = [
      { ...dims, account: i.online ? 'processor_clearing' : 'cash_receipts', amount: i.principal + i.tip },
      { ...dims, account: 'accounts_receivable', amount: -applied },
      { ...dims, account: 'client_credit_liability', amount: -excess },
      { ...dims, account: 'tips_payable', amount: -i.tip },
    ];
  const entry = await postJournal(db, {
    tenantId: t,
    key: i.key,
    document: 'invoice/' + inv.id,
    event: 'payment.settled',
    date: i.effectiveOn,
    externalSettlement: i.online || i.externallySettled,
    currency: inv.currency,
    memo: i.memo,
    actor: i.actor,
    lines,
  });
  await db.query(
    'INSERT INTO payments(tenant_id,id,client_id,attempt_id,currency,principal_minor,tip_minor,method,external_ref,posted_entry_id,received_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [
      t,
      payment,
      i.clientId,
      i.attemptId ?? null,
      inv.currency,
      i.principal.toString(),
      i.tip.toString(),
      i.method,
      i.ref ?? null,
      entry,
      i.when,
    ]
  );
  if (applied > 0n)
    await db.query(
      'INSERT INTO payment_allocations(tenant_id,payment_id,invoice_id,client_id,currency,amount_minor,entry_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [t, payment, inv.id, i.clientId, inv.currency, applied.toString(), entry]
    );
  if (excess > 0n)
    await db.query(
      "INSERT INTO client_credits(tenant_id,client_id,payment_id,kind,currency,original_minor,entry_id) VALUES($1,$2,$3,'overpayment',$4,$5,$6)",
      [t, i.clientId, payment, inv.currency, excess.toString(), entry]
    );
  await updateInvoicePaid(db, t, inv.id, entry, i.actor ?? null);
  await storePaymentReceipt(db, t, payment);
  await emitMoneyEvent(db, t, 'payment.settled', 'payment', payment, 1, {
    paymentId: payment,
    journalId: entry,
    currency: inv.currency,
    invoiceId: inv.id,
    attemptId: i.attemptId ?? null,
  });
  return payment;
}
export async function settleInvoiceCharge(
  db: PoolClient,
  i: {
    tenantId: string;
    attemptId: string;
    gatewayId: string;
    providerRef: string;
    actualAmountMinor: string;
    actualTipMinor?: string;
    currency: string;
    receivedAt: string;
    walletBrand?: 'apple_pay' | 'google_pay';
  }
) {
  const t = i.tenantId,
    r = await lockedAttempt(db, t, i.attemptId, i.gatewayId),
    principal = money(i.actualAmountMinor, true),
    tip = money(i.actualTipMinor ?? '0');
  const ref = note(i.providerRef, 240);
  if (
    !r.invoiceId || !ref ||
    (r.providerRef && r.providerRef !== ref) ||
    r.currency !== i.currency ||
    r.amountMinor !== principal.toString() ||
    r.tipMinor !== tip.toString()
  )
    return conflict('Provider settlement differs from the reserved charge.');
  const when = new Date(i.receivedAt);
  if (!Number.isFinite(when.getTime())) return bad('Invalid receipt timestamp.');
  const old = (await db.query('SELECT id FROM payments WHERE tenant_id=$1 AND attempt_id=$2', [t, r.attemptId]))
    .rows[0];
  let paymentId = old?.id as string | undefined;
  if (!paymentId) {
    await db.query('SELECT id FROM invoices WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, r.invoiceId]);
    const inv = await readInvoiceMoney(db, t, r.invoiceId),
      date = (
        await db.query(
          "SELECT to_char($2::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') local_date FROM tenants WHERE id=$1",
          [t, when]
        )
      ).rows[0].local_date;
    paymentId = await writePayment(db, {
      tenantId: t,
      invoice: inv,
      clientId: r.clientId,
      jobId: r.jobId,
      principal,
      tip,
      memo: 'Online payment · ' + inv.number,
      when: when.toISOString(),
      effectiveOn: date,
      key: 'charge/' + r.attemptId,
      method: r.channel === 'card' && i.walletBrand ? i.walletBrand : r.channel,
      attemptId: r.attemptId,
      actor: r.actorId,
      ref,
      online: true,
    });
    await db.query(
      "UPDATE payment_attempts SET state='succeeded',gateway_intent_ref=$3,error_code=NULL WHERE tenant_id=$1 AND id=$2",
      [t, r.attemptId, ref]
    );
  }
  const inv = await readInvoiceMoney(db, t, r.invoiceId);
  return { paymentId, invoiceId: r.invoiceId, outstandingMinor: inv.outstandingMinor, state: inv.state };
}
export async function settleQuoteDeposit(
  db: PoolClient,
  i: {
    tenantId: string;
    gatewayId: string;
    attemptId: string;
    quoteId: string;
    providerRef: string;
    principalMinor: string;
    tipMinor: string;
    currency: string;
    walletBrand?: 'apple_pay' | 'google_pay';
  }
) {
  const t = i.tenantId,
    r = await lockedAttempt(db, t, i.attemptId, i.gatewayId);
  if (
    r.quoteId !== i.quoteId ||
    r.invoiceId ||
    !i.providerRef ||
    (r.providerRef && r.providerRef !== i.providerRef) ||
    r.amountMinor !== i.principalMinor ||
    r.currency !== i.currency ||
    r.tipMinor !== '0' ||
    i.tipMinor !== '0'
  )
    return conflict('Processor settlement differs from the reserved quote deposit.');
  const old = (
    await db.query('SELECT id FROM payments WHERE tenant_id=$1 AND attempt_id=$2', [t, r.attemptId])
  ).rows[0];
  if (old) return old.id;
  const amount = money(i.principalMinor, true),
    credit = randomUUID(),
    payment = randomUUID();
  const date = (
    await db.query(
      "SELECT to_char(now() AT TIME ZONE timezone,'YYYY-MM-DD') AS local_day FROM tenants WHERE id=$1",
      [t]
    )
  ).rows[0].local_day;
  const journal = await postJournal(db, {
    tenantId: t,
    key: 'quote-deposit/' + r.attemptId,
    document: 'credit/' + credit,
    event: 'deposit.collected',
    date,
    externalSettlement: true,
    currency: i.currency,
    memo: 'Online quote deposit',
    lines: [
      { account: 'processor_clearing', clientId: r.clientId, amount },
      { account: 'client_credit_liability', clientId: r.clientId, amount: -amount },
    ],
  });
  await db.query(
    `INSERT INTO payments(tenant_id,id,client_id,attempt_id,currency,principal_minor,method,
    external_ref,posted_entry_id,received_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`,
    [
      t,
      payment,
      r.clientId,
      r.attemptId,
      i.currency,
      i.principalMinor,
      i.walletBrand ?? r.channel,
      i.providerRef,
      journal,
    ]
  );
  await db.query(
    `INSERT INTO client_credits(tenant_id,id,client_id,payment_id,quote_id,kind,currency,original_minor,entry_id)
    VALUES($1,$2,$3,$4,$5,'deposit',$6,$7,$8)`,
    [t, credit, r.clientId, payment, i.quoteId, i.currency, i.principalMinor, journal]
  );
  await db.query(
    "UPDATE payment_attempts SET state='succeeded',gateway_intent_ref=$3,error_code=NULL WHERE tenant_id=$1 AND id=$2",
    [t, r.attemptId, i.providerRef]
  );
  await storePaymentReceipt(db, t, payment);
  await emitMoneyEvent(db, t, 'payment.settled', 'payment', payment, 1, {
    paymentId: payment,
    journalId: journal,
    currency: i.currency,
    creditId: credit,
    quoteId: i.quoteId,
  });
  return payment;
}
export async function recordInvoicePayment(
  db: PoolClient,
  i: {
    tenantId: string;
    invoiceId: string;
    amountMinor: string;
    tipMinor?: string;
    method: RecordedPaymentMethod;
    reference?: string;
    receivedOn: string;
    memberId: string;
    commandId: string;
  },
  receivedExternalFunds = false
) {
  const t = i.tenantId;
  await financeTenant(db, t, receivedExternalFunds);
  await db.query('SELECT FROM invoices WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, id(i.invoiceId)]);
  const inv = await readInvoiceMoney(db, t, i.invoiceId),
    amount = money(i.amountMinor, true);
  if ((!receivedExternalFunds && (inv.state !== 'issued' || amount > BigInt(inv.availableMinor))) || (receivedExternalFunds && !['issued','paid'].includes(inv.state)))
    return conflict('Payment exceeds the unreserved invoice balance.');
  if (!isRecordedPaymentMethod(i.method))
    return bad('Unsupported recorded payment method.');
  const src =
    (
      await db.query(
        'SELECT job_id FROM invoice_sources WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY job_id LIMIT 1',
        [t, inv.id]
      )
    ).rows[0]?.job_id ?? null;
  const date = day(i.receivedOn),
    at = (
      await db.query('SELECT $2::date::timestamp AT TIME ZONE timezone AS instant FROM tenants WHERE id=$1', [
        t,
        date,
      ])
    ).rows[0].instant.toISOString();
  const paymentId = await writePayment(db, {
    tenantId: t,
    invoice: inv,
    clientId: inv.clientId,
    jobId: src,
    principal: amount,
    tip: money(i.tipMinor ?? '0'),
    memo: 'Recorded payment · ' + inv.number,
    when: at,
    effectiveOn: date,
    key: 'manual/' + id(i.commandId),
    method: i.method,
    actor: i.memberId,
    ref: note(i.reference, 200) || null,
    online: false,
    externallySettled: receivedExternalFunds,
  });
  return { paymentId, invoice: await readInvoiceMoney(db, t, inv.id) };
}
export async function recordDeposit(
  db: PoolClient,
  i: {
    tenantId: string;
    clientId: string;
    jobId?: string | null;
    quoteId?: string | null;
    amountMinor: string;
    currency: string;
    receivedOn: string;
    method: string;
    reference?: string;
    memberId: string;
    commandId: string;
  }
) {
  const t = i.tenantId;
  await financeTenant(db, t);
  const amt = money(i.amountMinor, true),
    date = day(i.receivedOn),
    payment = randomUUID(),
    credit = randomUUID(),
    dims = { clientId: i.clientId, jobId: i.jobId };
  if (!isRecordedPaymentMethod(i.method))
    return bad('Unsupported deposit method.');
  const entry = await postJournal(db, {
    tenantId: t,
    key: 'deposit/' + id(i.commandId),
    document: 'credit/' + credit,
    event: 'deposit.collected',
    date,
    currency: i.currency,
    memo: 'Customer deposit',
    actor: i.memberId,
    lines: [
      { ...dims, account: 'cash_receipts', amount: amt },
      { ...dims, account: 'client_credit_liability', amount: -amt },
    ],
  });
  await db.query(
    'INSERT INTO payments(tenant_id,id,client_id,currency,principal_minor,method,external_ref,posted_entry_id,received_at) SELECT id,$2,$3,$4,$5,$6,$7,$8,$9::date::timestamp AT TIME ZONE timezone FROM tenants WHERE id=$1',
    [t, payment, i.clientId, i.currency, amt.toString(), i.method, note(i.reference, 200) || null, entry, date]
  );
  await db.query(
    "INSERT INTO client_credits(tenant_id,id,client_id,payment_id,quote_id,kind,currency,original_minor,entry_id) VALUES($1,$2,$3,$4,$5,'deposit',$6,$7,$8)",
    [t, credit, i.clientId, payment, i.quoteId ?? null, i.currency, amt.toString(), entry]
  );
  await storePaymentReceipt(db, t, payment);
  await emitMoneyEvent(db, t, 'payment.settled', 'payment', payment, 1, {
    paymentId: payment,
    journalId: entry,
    currency: i.currency,
    creditId: credit,
  });
  return { creditId: credit, paymentId: payment, amountMinor: amt.toString() };
}
export async function applyDeposit(
  db: PoolClient,
  t: string,
  inv: InvoiceSummary,
  credit: string,
  job: string | null,
  actor: string,
  date: string,
  principalMinor = inv.outstandingMinor,
  key = 'credit-application/' + inv.id
) {
  const amount = money(principalMinor, true);
  if (amount > BigInt(inv.availableMinor) || inv.state !== 'issued')
    return conflict('Credit exceeds available invoice balance.');
  const source = (
    await db.query(
      `SELECT c.client_id,c.currency,c.original_minor-coalesce((SELECT sum(a.amount_minor) FROM credit_applications a WHERE a.tenant_id=c.tenant_id AND a.credit_id=c.id AND a.release_entry_id IS NULL),0)-coalesce((SELECT sum(r.principal_minor) FROM refunds r WHERE r.tenant_id=c.tenant_id AND r.credit_id=c.id AND r.state NOT IN ('paused','failed')),0) available
 FROM client_credits c WHERE c.tenant_id=$1 AND c.id=$2 FOR UPDATE OF c`,
      [t, id(credit)]
    )
  ).rows[0];
  if (
    !source ||
    source.client_id !== inv.clientId ||
    source.currency !== inv.currency ||
    amount > BigInt(source.available)
  )
    return conflict('The customer credit has insufficient available funds.');
  const entry = await postJournal(db, {
    tenantId: t,
    key,
    document: 'invoice/' + inv.id,
    event: 'credit.applied',
    date,
    currency: inv.currency,
    memo: 'Deposit applied · ' + inv.number,
    actor,
    lines: [
      { account: 'client_credit_liability', clientId: inv.clientId, jobId: job, amount },
      { account: 'accounts_receivable', clientId: inv.clientId, jobId: job, amount: -amount },
    ],
  });
  await db.query(
    'INSERT INTO credit_applications(tenant_id,credit_id,invoice_id,client_id,currency,amount_minor,entry_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [t, credit, inv.id, inv.clientId, inv.currency, amount.toString(), entry]
  );
  await updateInvoicePaid(db, t, inv.id, entry, actor);
}
