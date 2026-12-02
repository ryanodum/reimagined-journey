import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Agreement, MoneyEvent } from '../../connectors/src/money-services.ts';
import { financeTenant, postJournal, money, conflict, lost, bad, type Posting } from './financial-ledger.ts';
import { issueInvoiceDocument } from './financial-invoices.ts';
import { recordInvoicePayment } from './financial-payments.ts';
import { financeJob } from './money-services.ts';
import { treasuryAvailable } from './money-services-access.ts';
export async function confirmConsumerWork(
  db: PoolClient,
  a: Agreement,
  ref: string,
  contact: string | null,
  when: string
) {
  const t = a.tenant,
    loan = (
      await db.query('SELECT * FROM consumer_financing WHERE tenant_id=$1 AND provider_ref=$2 FOR UPDATE', [
        t,
        ref,
      ])
    ).rows[0];
  if (!loan) return lost('Loan unavailable.');
  if (['confirmed', 'funded'].includes(loan.state))
    return { id: loan.id, invoiceId: loan.invoice_id, state: loan.state };
  if (loan.state !== 'approved') return conflict('The lender must approve before the customer confirms work.');
  if (
    !(
      await db.query(
        'SELECT FROM consumer_financing WHERE tenant_id=$1 AND id=$2 AND approved_on<=$3 AND completion_due_on>=$3',
        [t, loan.id, when]
      )
    ).rowCount
  )
    return conflict('The financing completion window expired.');
  const job = await financeJob(db, t, loan.job_id, when);
  if (!['closed', 'requires_invoicing'].includes(job.row.status))
    return conflict('Confirm completion after the job is finished.');
  if (job.amount !== BigInt(loan.offer_minor))
    return conflict('The approved financing amount differs from current work. Request updated lender terms.');
  const existed = (
    await db.query(
      "SELECT FROM invoice_sources s JOIN invoices i ON(i.tenant_id,i.id)=(s.tenant_id,s.invoice_id) WHERE s.tenant_id=$1 AND s.job_id=$2 AND i.state<>'void'",
      [t, loan.job_id]
    )
  ).rowCount;
  if (existed)
    return conflict('The job was invoiced separately. Reconcile the financed amount before confirming.');
  const doc = await issueInvoiceDocument(db, { ...job.input, memberId: loan.requested_by });
  await db.query(
    "UPDATE consumer_financing SET invoice_id=$3,confirmed_at=now(),confirmed_contact=$4,customer_confirmed_by_provider=($4::uuid IS NULL),state='confirmed' WHERE tenant_id=$1 AND id=$2",
    [t, loan.id, doc.id, contact]
  );
  return { id: loan.id, invoiceId: doc.id, state: 'confirmed' };
}
export async function receiveMoneyEvent(db: PoolClient, a: Agreement, e: MoneyEvent) {
  const t = a.tenant,
    when = new Date(e.at);
  if (
    !Number.isFinite(when.getTime()) ||
    !e.eventId ||
    e.eventId.length > 255 ||
    !e.ref ||
    e.ref.length > 255 ||
    (e.currency && e.currency !== 'USD')
  )
    return bad('Invalid financial provider event.');
  await financeTenant(db, t, true);
  const hash = createHash('sha256')
    .update(JSON.stringify(Object.fromEntries(Object.entries(e).sort(([k], [l]) => k.localeCompare(l)))))
    .digest();
  const old = (
    await db.query(
      'SELECT body_hash,result FROM financial_service_events WHERE tenant_id=$1 AND agreement_id=$2 AND event_ref=$3',
      [t, a.id, e.eventId]
    )
  ).rows[0];
  if (old) {
    if (!hash.equals(old.body_hash))
      return conflict('Provider event reference carried different financial data.');
    return old.result;
  }
  const date = (
    await db.query(
      "SELECT to_char($2::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') date FROM tenants WHERE id=$1",
      [t, e.at]
    )
  ).rows[0].date as string;
  const journal = (document: string, kind: string, lines: Posting[], reversalOf?: string) =>
    postJournal(db, {
      tenantId: t,
      key: 'money/' + a.id + '/' + e.eventId,
      document,
      event: 'money.' + kind,
      date,
      externalSettlement: true,
      currency: 'USD',
      memo: kind.replaceAll('_', ' '),
      lines,
      reversalOf,
    });
  let result: {
    state: string;
    id?: string;
    invoiceId?: string;
    paymentId?: string;
    approved?: boolean;
    reason?: string;
  };
  if (a.product === 'wisetack') {
    const r = (
      await db.query('SELECT * FROM consumer_financing WHERE tenant_id=$1 AND provider_ref=$2 FOR UPDATE', [
        t,
        e.ref,
      ])
    ).rows[0];
    if (!r) return lost('Financing application unavailable.');
    if (e.type === 'approved' && ['offered', 'applied'].includes(r.state)) {
      if (money(e.amountMinor ?? '', true) !== BigInt(r.offer_minor))
        return conflict('Lender approval amount differs from the application.');
      await db.query(
        "UPDATE consumer_financing SET approved_on=$3,completion_due_on=$3::date+90,state='approved' WHERE tenant_id=$1 AND id=$2",
        [t, r.id, date]
      );
      result = { id: r.id, state: 'approved' };
    } else if (e.type === 'consumer_confirmed') result = await confirmConsumerWork(db, a, e.ref, null, date);
    else if (e.type === 'declined' && ['offered', 'applied'].includes(r.state)) {
      await db.query("UPDATE consumer_financing SET state='declined' WHERE tenant_id=$1 AND id=$2", [t, r.id]);
      result = { id: r.id, state: 'declined' };
    } else if (e.type === 'funded' && r.state === 'funded') {
      if (
        money(e.amountMinor ?? '', true) !== BigInt(r.offer_minor) ||
        (e.feeMinor !== undefined && money(e.feeMinor) !== BigInt(r.funding_fee_minor))
      )
        return conflict('Funded loan amount changed on replay.');
      result = { state: r.state, id: r.id, paymentId: r.payment_id, invoiceId: r.invoice_id };
    } else if (e.type === 'funded' && r.state === 'confirmed') {
      const gross = money(e.amountMinor ?? '', true),
        fee = e.feeMinor ? money(e.feeMinor) : (gross * BigInt(r.merchant_fee_bps) + 5000n) / 10000n;
      if (gross !== BigInt(r.offer_minor) || fee < 0n || fee > gross)
        return conflict('Funding does not match the approved job.');
      const paid = await recordInvoicePayment(
        db,
        {
          tenantId: t,
          invoiceId: r.invoice_id,
          amountMinor: gross.toString(),
          method: 'bank_transfer',
          reference: e.ref,
          receivedOn: date,
          memberId: r.requested_by,
          commandId: randomUUID(),
        },
        true
      );
      const entry = await journal('financing:' + r.id, 'consumer_funding', [
        { account: 'settlement_bank', amount: gross - fee },
        { account: 'processor_fees', amount: fee },
        { account: 'cash_receipts', amount: -gross },
      ]);
      await db.query(
        "UPDATE consumer_financing SET state='funded',payment_id=$3,fee_entry_id=$4,funding_fee_minor=$5 WHERE tenant_id=$1 AND id=$2",
        [t, r.id, paid.paymentId, entry, fee.toString()]
      );
      result = { id: r.id, state: 'funded', invoiceId: r.invoice_id, paymentId: paid.paymentId };
    } else return conflict('Financing transition is out of sequence.');
  } else if (a.product === 'capital') {
    const r = (
      await db.query(
        "SELECT * FROM funding_offers WHERE tenant_id=$1 AND provider='capital' AND provider_ref=$2 FOR UPDATE",
        [t, e.entityRef ?? e.ref]
      )
    ).rows[0];
    if (!r) return lost('Capital offer unavailable.');
    if (e.type === 'approved' && ['offered', 'accepted'].includes(r.status)) {
      if (r.expires_at && when > r.expires_at) return conflict('The capital offer expired.');
      await db.query(
        "UPDATE funding_offers SET status='accepted',accepted_at=coalesce(accepted_at,$3) WHERE tenant_id=$1 AND id=$2",
        [t, r.id, e.at]
      );
      result = { id: r.id, state: 'accepted' };
    } else if (e.type === 'funded') {
      const principal = money(e.amountMinor ?? '', true),
        fee = BigInt(r.fee_minor);
      if (principal !== BigInt(r.principal_minor) || !['accepted', 'funded', 'paid'].includes(r.status))
        return conflict('Funding differs from accepted capital terms.');
      if (!r.proceeds_entry_id) {
        const entry = await journal('capital:' + r.id, 'capital_funded', [
          { account: 'settlement_bank', amount: principal },
          { account: 'financing_deferred_fee', amount: fee },
          { account: 'capital_debt', amount: -principal - fee },
        ]);
        await db.query(
          "UPDATE funding_offers SET proceeds_entry_id=$3,status='funded' WHERE tenant_id=$1 AND id=$2",
          [t, r.id, entry]
        );
      }
      result = { id: r.id, state: r.status === 'paid' ? 'paid' : 'funded' };
    } else if (e.type === 'repayment' && ['funded', 'paid'].includes(r.status)) {
      const prior = (
        await db.query(
          'SELECT id,principal_minor,fee_minor,kind FROM funding_repayments WHERE tenant_id=$1 AND offer_id=$2 AND provider_ref=$3',
          [t, r.id, e.ref]
        )
      ).rows[0];
      const total = money(e.amountMinor ?? '', true);
      if (
        !e.kind ||
        !['biweekly', 'sales_linked', 'voluntary'].includes(e.kind) ||
        (e.kind !== 'voluntary' && r.repayment_mode !== e.kind && r.repayment_mode !== 'provider_terms')
      )
        return conflict('Repayment method differs from accepted terms.');
      if (prior) {
        if (
          total !== BigInt(prior.principal_minor) + BigInt(prior.fee_minor) ||
          prior.kind !== e.kind ||
          (e.feeMinor !== undefined && BigInt(prior.fee_minor) !== money(e.feeMinor))
        )
          return conflict('Lender repayment changed on replay.');
        result = { id: prior.id, state: 'recorded' };
      } else {
        const used = (
            await db.query(
              'SELECT coalesce(sum(principal_minor),0) p,coalesce(sum(fee_minor),0) f FROM funding_repayments WHERE tenant_id=$1 AND offer_id=$2',
              [t, r.id]
            )
          ).rows[0],
          p = BigInt(r.principal_minor) - BigInt(used.p),
          f = BigInt(r.fee_minor) - BigInt(used.f);
        if (total > p + f) return conflict('Repayment exceeds outstanding principal and fees.');
        const fee = e.feeMinor === undefined ? (total * f + (p + f) / 2n) / (p + f) : money(e.feeMinor),
          principal = total - fee;
        if (principal > p || fee > f || principal < 0n || fee < 0n)
          return conflict('Repayment split exceeds remaining terms.');
        const entry = await journal('capital:' + r.id, 'capital_repayment', [
          { account: 'capital_debt', amount: total },
          { account: 'settlement_bank', amount: -total },
          { account: 'financing_expense', amount: fee },
          { account: 'financing_deferred_fee', amount: -fee },
        ]);
        const payment = (
          await db.query(
            'INSERT INTO funding_repayments(tenant_id,offer_id,entry_id,principal_minor,fee_minor,kind,provider_ref,paid_on) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
            [t, r.id, entry, principal.toString(), fee.toString(), e.kind, e.ref, date]
          )
        ).rows[0];
        if (total === p + f)
          await db.query("UPDATE funding_offers SET status='paid' WHERE tenant_id=$1 AND id=$2", [t, r.id]);
        result = { id: payment.id, state: 'recorded' };
      }
    } else return conflict('Capital transition is out of sequence.');
  } else if (a.product === 'treasury') result = await receiveTreasury(db, a, e, date, journal);
  else if (a.product === 'fundbox' && ['approved', 'declined', 'fundbox_offer'].includes(e.type)) {
    const state = e.type === 'declined' ? 'declined' : e.type === 'fundbox_offer' ? 'offered' : 'under_review';
    const row = (
      await db.query(
        "UPDATE fundbox_applications SET state=$3 WHERE tenant_id=$1 AND provider_ref=$2 AND state IN('submitted','under_review',$3) RETURNING id",
        [t, e.ref, state]
      )
    ).rows[0];
    if (!row) return lost('Submitted underwriting application unavailable.');
    result = { id: row.id, state };
  } else return bad('This product does not accept that event.');
  await db.query(
    'INSERT INTO financial_service_events(tenant_id,agreement_id,event_ref,kind,provider_ref,body_hash,occurred_at,result) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [t, a.id, e.eventId, e.type, e.ref, hash, e.at, JSON.stringify(result)]
  );
  return result;
}
type Journal = (document: string, kind: string, lines: Posting[], reversal?: string) => Promise<string>;
async function receiveTreasury(db: PoolClient, a: Agreement, e: MoneyEvent, date: string, journal: Journal) {
  const t = a.tenant;
  if (e.type === 'treasury_credit') {
    const acct = (
      await db.query(
        'SELECT id,ledger_account_id FROM treasury_accounts WHERE tenant_id=$1 AND provider_ref=$2 FOR UPDATE',
        [t, e.entityRef]
      )
    ).rows[0];
    if (!acct) return lost('Existing beta enrollment required.');
    const amount = money(e.amountMinor ?? '', true),
      old = (
        await db.query(
          'SELECT id,treasury_id,amount_minor FROM treasury_incoming_credits WHERE tenant_id=$1 AND provider_ref=$2',
          [t, e.ref]
        )
      ).rows[0];
    if (old) {
      if (old.treasury_id !== acct.id || BigInt(old.amount_minor) !== amount)
        return conflict('Received treasury credit changed on replay.');
      return { id: old.id, state: 'settled' };
    }
    const entry = await journal('treasury-credit:' + e.ref, 'treasury_credit', [
      { account: 'treasury_cash', treasuryLedgerId: acct.ledger_account_id, amount },
      { account: 'processor_clearing', amount: -amount },
    ]);
    const r = (
      await db.query(
        'INSERT INTO treasury_incoming_credits(tenant_id,treasury_id,provider_ref,amount_minor,entry_id,received_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
        [t, acct.id, e.ref, amount.toString(), entry, e.at]
      )
    ).rows[0];
    await db.query(
      'UPDATE treasury_accounts SET statement_balance_minor=statement_balance_minor+$3,as_of=greatest(as_of,$4) WHERE tenant_id=$1 AND id=$2',
      [t, acct.id, amount.toString(), e.at]
    );
    return { id: r.id, state: 'settled' };
  }
  if (e.type === 'balance') {
    const acct = (
      await db.query('SELECT * FROM treasury_accounts WHERE tenant_id=$1 AND provider_ref=$2 FOR UPDATE', [
        t,
        e.ref,
      ])
    ).rows[0];
    if (!acct) return lost('Existing beta enrollment required.');
    const balance = money(e.amountMinor ?? '');
    if (balance < 0n) return bad('Invalid available balance.');
    // A balance is an as-of snapshot. Dated transfers and card captures can arrive first.
    if (acct.as_of && new Date(e.at).getTime() < new Date(acct.as_of).getTime())
      return { id: acct.id, state: 'superseded' };
    if (acct.as_of && balance !== BigInt(acct.statement_balance_minor))
      return conflict('Bank statement differs from booked transfers and card settlements.');
    if (!acct.as_of && balance > 0n)
      await journal('treasury:' + acct.id, 'treasury_opening', [
        { account: 'treasury_cash', treasuryLedgerId: acct.ledger_account_id, amount: balance },
        { account: 'opening_balance_equity', amount: -balance },
      ]);
    await db.query(
      'UPDATE treasury_accounts SET statement_balance_minor=$3,as_of=greatest(as_of,$4) WHERE tenant_id=$1 AND id=$2',
      [t, acct.id, balance.toString(), e.at]
    );
    return { id: acct.id, state: 'reconciled' };
  }
  if (['transfer_settled', 'transfer_failed', 'transfer_returned'].includes(e.type)) {
    const x = (
      await db.query(
        'SELECT x.*,t.ledger_account_id FROM treasury_transfers x JOIN treasury_accounts t ON(t.tenant_id,t.id)=(x.tenant_id,x.treasury_id) WHERE x.tenant_id=$1 AND x.provider_ref=$2 FOR UPDATE OF x,t',
        [t, e.ref]
      )
    ).rows[0];
    if (!x) return lost('Transfer unavailable.');
    const target =
        e.type === 'transfer_settled' ? 'settled' : e.type === 'transfer_failed' ? 'failed' : 'returned',
      gross = BigInt(x.amount_minor),
      fee = e.feeMinor === undefined ? BigInt(x.fee_minor) : money(e.feeMinor);
    if (
      gross !== money(e.amountMinor ?? '', true) ||
      fee < 0n ||
      (x.state !== 'pending' && fee !== BigInt(x.fee_minor))
    )
      return conflict('Transfer amount mismatch.');
    if (x.state === target) return { id: x.id, state: target };
    if (target === 'failed' && x.state === 'pending') {
      await db.query("UPDATE treasury_transfers SET state='failed' WHERE tenant_id=$1 AND id=$2", [t, x.id]);
      return { id: x.id, state: target };
    }
    if ((target === 'settled' && x.state === 'pending') || (target === 'returned' && x.state === 'settled')) {
      const sign = target === 'returned' ? -1n : 1n,
        entry = await journal(
          'transfer:' + x.id,
          'treasury_' + target,
          [
            { account: 'settlement_bank', amount: gross * sign },
            { account: 'processor_fees', amount: fee * sign },
            { account: 'treasury_cash', treasuryLedgerId: x.ledger_account_id, amount: -(gross + fee) * sign },
          ],
          target === 'returned' ? x.entry_id : undefined
        );
      await db.query(
        "UPDATE treasury_transfers SET state=$3,fee_minor=$4,entry_id=coalesce(entry_id,$5),returned_entry_id=CASE WHEN $3='returned' THEN $5 ELSE returned_entry_id END,settled_at=coalesce(settled_at,$6) WHERE tenant_id=$1 AND id=$2",
        [t, x.id, target, fee.toString(), entry, e.at]
      );
      await db.query(
        'UPDATE treasury_accounts SET statement_balance_minor=statement_balance_minor-$3,as_of=greatest(as_of,$4) WHERE tenant_id=$1 AND id=$2',
        [t, x.treasury_id, ((gross + fee) * sign).toString(), e.at]
      );
      return { id: x.id, state: target };
    }
    return conflict('Transfer state is out of sequence.');
  }
  const card = (
    await db.query(
      'SELECT c.*,t.status,t.ledger_account_id FROM spend_cards c JOIN treasury_accounts t ON(t.tenant_id,t.id)=(c.tenant_id,c.treasury_id) WHERE c.tenant_id=$1 AND c.provider_ref=$2 FOR UPDATE OF c,t',
      [t, e.entityRef]
    )
  ).rows[0];
  if (!card) return lost('Active spend card unavailable.');
  const amount = money(e.amountMinor ?? '', true),
    category = e.category ?? '';
  const existing = (
    await db.query(
      'SELECT * FROM spend_authorizations WHERE tenant_id=$1 AND card_id=$2 AND provider_ref=$3 FOR UPDATE',
      [t, card.id, e.ref]
    )
  ).rows[0];
  if (e.type === 'authorize') {
    if (!category || category.length > 64) return bad('A merchant category is required.');
    if (existing) {
      if (
        amount !== BigInt(existing.amount_minor) ||
        category !== existing.mcc ||
        Boolean(e.atm) !== existing.atm
      )
        return conflict('Card authorization changed on replay.');
      return {
        id: existing.id,
        state: existing.decision,
        approved: ['approved', 'captured'].includes(existing.decision),
      };
    }
    const used = (
      await db.query(
        `SELECT COALESCE(sum(coalesce(capture_minor,amount_minor)) FILTER(WHERE (authorized_at AT TIME ZONE tz.timezone)::date=$3::date),0) AS daily_used,
 COALESCE(sum(coalesce(capture_minor,amount_minor)) FILTER(WHERE date_trunc('month',authorized_at AT TIME ZONE tz.timezone)=date_trunc('month',$3::date::timestamp)),0) AS monthly_used,
 COALESCE(sum(coalesce(capture_minor,amount_minor)) FILTER(WHERE atm AND (authorized_at AT TIME ZONE tz.timezone)::date=$3::date),0) AS atm_used
 FROM spend_authorizations x JOIN tenants tz ON tz.id=x.tenant_id WHERE x.tenant_id=$1 AND x.card_id=$2 AND x.decision IN('approved','captured')`,
        [t, card.id, date]
      )
    ).rows[0];
    const available = await treasuryAvailable(db, t, card.treasury_id),
      reason =
        card.status !== 'active' || card.frozen
          ? 'frozen'
          : card.allowed_mcc.length && !card.allowed_mcc.includes(category)
            ? 'category'
            : amount + BigInt(used.daily_used) > BigInt(card.daily_limit_minor)
              ? 'daily_limit'
              : amount + BigInt(used.monthly_used) > BigInt(card.monthly_limit_minor)
                ? 'monthly_limit'
                : e.atm && amount + BigInt(used.atm_used) > BigInt(card.atm_limit_minor)
                  ? 'atm_limit'
                  : amount > BigInt(available.available)
                    ? 'insufficient_funds'
                    : 'approved';
    const decision = reason === 'approved' ? 'approved' : 'declined',
      newRow = (
        await db.query(
          'INSERT INTO spend_authorizations(tenant_id,card_id,provider_ref,amount_minor,mcc,atm,decision,authorized_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
          [t, card.id, e.ref, amount.toString(), category, Boolean(e.atm), decision, e.at]
        )
      ).rows[0];
    return { id: newRow.id, state: decision, approved: reason === 'approved', reason };
  }
  if (!existing) return lost('Spend authorization unavailable.');
  if (e.type === 'reverse' && ['approved', 'reversed'].includes(existing.decision)) {
    await db.query("UPDATE spend_authorizations SET decision='reversed' WHERE tenant_id=$1 AND id=$2", [
      t,
      existing.id,
    ]);
    return { id: existing.id, state: 'reversed' };
  }
  if (e.type === 'capture' && existing.decision === 'captured' && amount === BigInt(existing.capture_minor))
    return { id: existing.id, state: 'captured' };
  if (e.type !== 'capture' || existing.decision !== 'approved' || amount > BigInt(existing.amount_minor))
    return conflict('Capture exceeds the authorization or follows a decline.');
  const entry = await journal('card:' + existing.id, 'spend_capture', [
    { account: 'card_spending', amount },
    { account: 'treasury_cash', treasuryLedgerId: card.ledger_account_id, amount: -amount },
  ]);
  await db.query(
    "UPDATE spend_authorizations SET decision='captured',capture_minor=$3,entry_id=$4 WHERE tenant_id=$1 AND id=$2",
    [t, existing.id, amount.toString(), entry]
  );
  await db.query(
    'UPDATE treasury_accounts SET statement_balance_minor=statement_balance_minor-$3,as_of=greatest(as_of,$4) WHERE tenant_id=$1 AND id=$2',
    [t, card.treasury_id, amount.toString(), e.at]
  );
  return { id: existing.id, state: 'captured' };
}
