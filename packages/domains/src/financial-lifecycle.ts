import { authorizeNamed, grantedScope, type Target } from '../../policy/src/index.ts';
import { isRecordedPaymentMethod } from '../../contracts/src/recorded-payments.ts';
import { processorDecision } from './processor-settlement.ts';
import { deny } from './workforce-access.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  financialCommand,
  financeTenant,
  postJournal,
  day,
  id,
  note,
  lost,
  bad,
  conflict,
  emitMoneyEvent,
} from './financial-ledger.ts';
import { financialPermission, financialInvoiceTarget, financialClientTarget, financialPreview } from './financial-staff.ts';
import { readInvoiceMoney } from './financial-invoices.ts';
import { sendHubNotification } from './client-hub-mail.ts';
import { type WorkContext } from './workforce-access.ts';

async function reverseJournal(
  db: PoolClient,
  c: WorkContext,
  original: string,
  invoiceId: string,
  key: string,
  op: string,
  when: string,
  memo: string,
  document = 'invoice/' + invoiceId
) {
  const t = c.actor.tenantId,
    entry = randomUUID();
  const sealed = await db.query(
    `INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by,reversal_of)
 SELECT tenant_id,$2,$3,$4,$5,$6,currency,$7,$8,id FROM journal_entries WHERE tenant_id=$1 AND id=$9 AND posted`,
    [t, entry, document, op, key, when, memo, c.actor.memberId, original]
  );
  if (!sealed.rowCount) return conflict('The original posted journal is unavailable.');
  await db.query(
    `INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,job_id,debit_minor,credit_minor)
 SELECT tenant_id,$2,sequence,account_id,client_id,job_id,credit_minor,debit_minor FROM journal_lines WHERE tenant_id=$1 AND entry_id=$3`,
    [t, entry, original]
  );
  await db.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [t, entry]);
  return entry;
}
function mayReverseOffline(c: WorkContext, target: Target) {
  return authorizeNamed(c.policy, 'reverseOfflinePayment', {
    featureId: 'FIN-066',
    operation: 'write',
    surface: 'api',
    target,
  }).allowed;
}

export async function reverseOfflinePayment(
  db: PoolClient,
  c: WorkContext,
  i: {
    commandId: string;
    paymentId: string;
    reason: string;
    reversedOn?: string;
  },
) {
  const t = c.actor.tenantId,
    pay = id(i.paymentId),
    reason = note(i.reason, 500);
  if (!reason) return bad('Give a reason for reversing this payment.');
  // Credit applications can change the affected invoices. Serialize with other ledger commands
  // before reading the sources used for both authorization and posting.
  await financeTenant(db, t);
  const p = (
    await db.query(
      `SELECT p.*, j.created_by, j.document_key, j.effective_on::text AS received_on,
      to_char(now() AT TIME ZONE a.timezone,'YYYY-MM-DD') AS today
    FROM payments p JOIN journal_entries j ON (j.tenant_id,j.id)=(p.tenant_id,p.posted_entry_id)
    JOIN tenants a ON a.id=p.tenant_id WHERE p.tenant_id=$1 AND p.id=$2 AND p.attempt_id IS NULL
    AND NOT EXISTS(SELECT FROM processor_deposit_orders o WHERE (o.tenant_id,o.payment_id)=(p.tenant_id,p.id))`,
      [t, pay],
    )
  ).rows[0];
  if (!p || !isRecordedPaymentMethod(p.method)) return lost('Offline payment unavailable.');
  const allocations = (
    await db.query(
      'SELECT id,invoice_id,amount_minor FROM payment_allocations WHERE tenant_id=$1 AND payment_id=$2 ORDER BY invoice_id',
      [t, pay],
    )
  ).rows;
  const applications = (
    await db.query(
      `SELECT a.id,a.invoice_id,a.entry_id,a.release_entry_id,posted.effective_on::text applied_on FROM client_credits cr
    JOIN credit_applications a ON(a.tenant_id,a.credit_id)=(cr.tenant_id,cr.id)
    JOIN journal_entries posted ON(posted.tenant_id,posted.id)=(a.tenant_id,a.entry_id)
    LEFT JOIN journal_entries j ON(j.tenant_id,j.id)=(a.tenant_id,a.release_entry_id)
    WHERE cr.tenant_id=$1 AND cr.payment_id=$2 AND (a.release_entry_id IS NULL OR j.event_type='credit.reversed')
    ORDER BY a.invoice_id,a.id`,
      [t, pay],
    )
  ).rows;
  const invoiceIds = [...new Set<string>([...allocations, ...applications].map((a) => a.invoice_id))];
  if (!invoiceIds.length) {
    const client = await financialClientTarget(db, c, p.client_id);
    if (!mayReverseOffline(c, { ...client, id: pay, ownerId: p.created_by })) deny();
  }
  for (const invoiceId of invoiceIds) {
    const target = await financialInvoiceTarget(db, c, invoiceId);
    financialPermission(c, 'FIN-037', target, false);
    if (!mayReverseOffline(c, { ...target, id: pay, ownerId: p.created_by })) deny();
  }
  const date = day(i.reversedOn ?? p.today);
  if (date < p.received_on || date > p.today) return bad('Choose a reversal date between receipt and today.');
  return financialCommand(db, c, 'payment.reverseOffline', i, async () => {
    if (
      (await db.query('SELECT FROM offline_payment_reversals WHERE tenant_id=$1 AND payment_id=$2', [t, pay]))
        .rowCount
    )
      return conflict('This payment has already been reversed.');
    if (applications.some((a) => !a.release_entry_id && a.applied_on > date))
      return bad('Choose a reversal date on or after the latest credit application.');
    const credits = (
      await db.query(
        'SELECT id,original_minor FROM client_credits WHERE tenant_id=$1 AND payment_id=$2 ORDER BY id FOR UPDATE',
        [t, pay],
      )
    ).rows;
    const invoices = (
      await db.query(
        'SELECT id,state FROM invoices WHERE tenant_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
        [t, invoiceIds],
      )
    ).rows;
    if (invoices.some((inv) => !['issued', 'paid'].includes(inv.state)))
      return conflict('Reopen the written-off invoice before reversing this payment.');
    for (const a of applications.filter((a) => !a.release_entry_id)) {
      const release = await reverseJournal(
        db,
        c,
        a.entry_id,
        a.invoice_id,
        'offline-credit-release/' + a.id,
        'credit.reversed',
        date,
        reason,
      );
      await db.query('UPDATE credit_applications SET release_entry_id=$3 WHERE tenant_id=$1 AND id=$2', [
        t,
        a.id,
        release,
      ]);
    }
    const entry = await reverseJournal(
      db,
      c,
      p.posted_entry_id,
      pay,
      'reverse/' + pay,
      'payment.reversed',
      date,
      reason,
      p.document_key,
    );
    await db.query(
      'INSERT INTO offline_payment_reversals(tenant_id,payment_id,entry_id,reason) VALUES($1,$2,$3,$4)',
      [t, pay, entry, reason],
    );
    // Each refund records the same reversal journal. Accounting uses that link to retire the
    // original remote receipt for each allocation (or credit), including on historical backfill.
    const sources = [
      ...allocations.map((a) => ({ allocation: a.id, credit: null, amount: a.amount_minor })),
      ...credits.map((cr) => ({ allocation: null, credit: cr.id, amount: cr.original_minor })),
    ];
    for (const [index, source] of sources.entries()) {
      await db.query(
        `INSERT INTO refunds(tenant_id,payment_id,allocation_id,credit_id,principal_minor,tip_minor,state,idempotency_key,entry_id)
        VALUES($1,$2,$3,$4,$5,$6,'settled',$7,$8)`,
        [
          t,
          pay,
          source.allocation,
          source.credit,
          source.amount,
          index === 0 ? p.tip_minor : '0',
          'reverse/' + pay + '/' + index,
          entry,
        ],
      );
    }
    for (const inv of invoices) {
      const next = (
        await db.query(
          `UPDATE invoices SET state='issued',revision=revision+1 WHERE tenant_id=$1 AND id=$2
        RETURNING revision`,
          [t, inv.id],
        )
      ).rows[0];
      await db.query(
        `INSERT INTO invoice_changes(tenant_id,invoice_id,revision,reason,actor_id,entry_id,previous_state,new_state)
        VALUES($1,$2,$3,$4,$5,$6,$7,'issued')`,
        [t, inv.id, next.revision, reason, c.actor.memberId, entry, inv.state],
      );
    }
    await emitMoneyEvent(db, t, 'payment.reversed', 'payment', pay, 2, { paymentId: pay, journalId: entry });
    return { paymentId: pay, journalId: entry, state: 'reversed' };
  });
}
export async function invoicePaymentDetails(db: PoolClient, c: WorkContext, invoiceId: string) {
  if (!grantedScope(c.policy.grants, 'pricing', 'read')) deny();
  const t = c.actor.tenantId,
    target = await financialInvoiceTarget(db, c, id(invoiceId));
  financialPermission(c, 'FIN-037', target, false);
  const rows = (
    await db.query(
      `WITH sources AS (
      SELECT a.payment_id,a.id allocation,NULL::uuid credit,a.amount_minor FROM payment_allocations a WHERE a.tenant_id=$1 AND a.invoice_id=$2
      UNION ALL SELECT cr.payment_id,NULL,cr.id,ca.amount_minor FROM credit_applications ca
      JOIN client_credits cr ON(cr.tenant_id,cr.id)=(ca.tenant_id,ca.credit_id)
      LEFT JOIN journal_entries release ON(release.tenant_id,release.id)=(ca.tenant_id,ca.release_entry_id)
      WHERE ca.tenant_id=$1 AND ca.invoice_id=$2 AND cr.payment_id IS NOT NULL
        AND (ca.release_entry_id IS NULL OR release.event_type='credit.reversed')
    ), applied AS (SELECT payment_id,(array_agg(allocation) FILTER(WHERE allocation IS NOT NULL))[1] allocation,
      array_agg(DISTINCT credit) FILTER(WHERE credit IS NOT NULL) credits,
      coalesce(sum(amount_minor) FILTER(WHERE allocation IS NOT NULL),0) direct,sum(amount_minor) amount_minor
      FROM sources GROUP BY payment_id)
    SELECT p.id,p.client_id,j.created_by,p.method,p.currency,p.tip_minor::text tip,
      a.amount_minor::text principal,a.allocation,p.external_ref AS reference,
      (p.attempt_id IS NOT NULL OR EXISTS(SELECT FROM processor_deposit_orders o WHERE (o.tenant_id,o.payment_id)=(p.tenant_id,p.id))) AS processor,
      coalesce(r.state,'received') AS state,r.reason,
      (a.direct-coalesce((SELECT sum(principal_minor) FROM refunds f WHERE f.tenant_id=p.tenant_id AND f.allocation_id=a.allocation AND f.state NOT IN ('paused','failed')),0))::text available,
      (p.tip_minor-coalesce((SELECT sum(tip_minor) FROM refunds f WHERE f.tenant_id=p.tenant_id AND f.payment_id=p.id AND f.state NOT IN ('paused','failed')),0))::text AS "availableTip",
      (p.principal_minor+p.tip_minor)::text AS "paymentTotalMinor",
      greatest(0,p.principal_minor+p.tip_minor
        -coalesce((SELECT sum(f.principal_minor+f.tip_minor) FROM refunds f WHERE f.tenant_id=p.tenant_id
          AND f.payment_id=p.id AND f.state NOT IN ('paused','failed')),0)
        -coalesce((SELECT sum(d.amount_minor) FROM payment_disputes d WHERE d.tenant_id=p.tenant_id
          AND d.payment_id=p.id AND d.state IN ('needs_response','submitted','lost')),0))::text AS "refundableTotal",
      ARRAY(SELECT jsonb_build_object('id',cr.id,'availableMinor',(cr.original_minor
        -coalesce((SELECT sum(ca.amount_minor) FROM credit_applications ca WHERE ca.tenant_id=cr.tenant_id
          AND ca.credit_id=cr.id AND ca.release_entry_id IS NULL),0)
        -coalesce((SELECT sum(f.principal_minor) FROM refunds f WHERE f.tenant_id=cr.tenant_id
          AND f.credit_id=cr.id AND f.state NOT IN ('paused','failed')),0))::text)
        FROM client_credits cr WHERE cr.tenant_id=p.tenant_id AND cr.id=ANY(a.credits) ORDER BY cr.id) AS "creditDetails"
    ,EXISTS(SELECT FROM payment_gateways g WHERE g.tenant_id=p.tenant_id AND g.enabled AND g.provider='stripe_connect') AS active
    ,ARRAY(SELECT jsonb_build_object('id',d.id,'reference',d.provider_ref,'state',d.state,'due',d.evidence_due_at,
       'paymentId',p.id,'amount',d.amount_minor::text,'fee',d.fee_minor::text)
       FROM payment_disputes d WHERE (d.tenant_id,d.payment_id)=(p.tenant_id,p.id) ORDER BY d.id) AS disputes
    FROM applied a JOIN payments p ON p.tenant_id=$1 AND p.id=a.payment_id
    JOIN journal_entries j ON(j.tenant_id,j.id)=(p.tenant_id,p.posted_entry_id)
    LEFT JOIN offline_payment_reversals r ON(r.tenant_id,r.payment_id)=(p.tenant_id,p.id)
    ORDER BY p.received_at,p.id`,
      [t, invoiceId],
    )
  ).rows;
  return rows.map((row) => {
    const cap = BigInt(row.refundableTotal);
    const limit = (n: string) => BigInt(n) > cap ? cap.toString() : n;
    const available = limit(row.available);
    const availableTip = limit(row.availableTip);
    const creditDetails = row.creditDetails.map((cr: {id:string;availableMinor:string}) => ({
      ...cr, availableMinor:limit(cr.availableMinor)
    }));
    const allocations = row.allocation ? [row.allocation] : [];
    const allowed = (feature: string, balance=cap, requested=1n) =>
      row.processor &&
      processorDecision(c.policy, feature, row.active, true, {
        id: row.id,
        customer: row.client_id,
        balance, requested,
      }).allowed;
    const canRefundAllocation = !!row.allocation && allowed('FIN-069');
    const credits = creditDetails.filter((cr: {availableMinor:string})=> BigInt(cr.availableMinor)>0n);
    const canRefund = allowed('FIN-068') && ((canRefundAllocation && BigInt(available)>0n) || credits.length>0 || BigInt(availableTip)>0n);
    const disputes = allowed('FIN-073',0n,0n) ? row.disputes : [];
    return {
      ...row,
      available, availableTip,
      allocations:canRefundAllocation ? allocations : [],
      credits:credits.map((cr:{id:string})=>cr.id), creditDetails,
      allocationDetails: allocations.map(id=>({id,number:'This invoice',availableMinor:available})),
      canRefund,
      canReverse:
        !row.processor &&
        row.state === 'received' &&
        isRecordedPaymentMethod(row.method) &&
        mayReverseOffline(financialPreview(c), { ...target, id: row.id, ownerId: row.created_by }),
      disputes,
    };
  });
}
export async function invoiceHistory(db: PoolClient, c: WorkContext, invoiceId: string) {
  financialPermission(c, 'FIN-037', await financialInvoiceTarget(db, c, id(invoiceId)), false);
  return (
    await db.query(
      `SELECT revision,previous_state AS "previousState",new_state AS "newState",reason,changed_at AS "changedAt",m.display_name AS actor
 FROM invoice_changes h LEFT JOIN members m ON(m.tenant_id,m.id)=(h.tenant_id,h.actor_id) WHERE h.tenant_id=$1 AND h.invoice_id=$2 ORDER BY h.revision DESC`,
      [c.actor.tenantId, invoiceId]
    )
  ).rows;
}
export async function changeInvoiceStatus(
  db: PoolClient,
  c: WorkContext,
  i: {
    commandId: string;
    invoiceId: string;
    expectedRevision: number;
    action: 'void' | 'write_off' | 'reopen';
    effectiveOn: string;
    reason: string;
  }
) {
  const t = c.actor.tenantId,
    key = id(i.invoiceId),
    date = day(i.effectiveOn),
    reason = note(i.reason, 500);
  if (!reason || !['void', 'write_off', 'reopen'].includes(i.action))
    return bad('Select a financial action and give its reason.');
  financialPermission(
    c,
    i.action === 'void' ? 'FIN-038' : 'FIN-039',
    await financialInvoiceTarget(db, c, key),
    true
  );
  return financialCommand(db, c, 'invoice.lifecycle', i, async () => {
    const original = (
      await db.query('SELECT * FROM invoices WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, key])
    ).rows[0];
    if (!original) return lost('Invoice unavailable.');
    if (
      original.revision !== i.expectedRevision ||
      original.state !== (i.action === 'reopen' ? 'written_off' : 'issued')
    )
      return conflict('Invoice status or revision changed.');
    const sum = await readInvoiceMoney(db, t, key);
    if (BigInt(sum.reservedMinor) > 0n) return conflict('Finish the outstanding payment attempt first.');
    if (
      (
        await db.query(
          "SELECT FROM consumer_financing WHERE tenant_id=$1 AND invoice_id=$2 AND state IN('applied','approved','confirmed','funded')",
          [t, key]
        )
      ).rowCount
    )
      return conflict('An active financing agreement is linked to this invoice.');
    let entry: string, next: string;
    if (i.action === 'void') {
      const live = (
        await db.query('SELECT FROM payment_allocations a WHERE tenant_id=$1 AND invoice_id=$2 AND NOT EXISTS (SELECT FROM offline_payment_reversals r WHERE (r.tenant_id,r.payment_id)=(a.tenant_id,a.payment_id)) LIMIT 1', [t, key])
      ).rowCount;
      if (live) return conflict('An invoice with allocated payments cannot be voided.');
      for (const cr of (
        await db.query(
          'SELECT id,entry_id FROM credit_applications WHERE tenant_id=$1 AND invoice_id=$2 AND release_entry_id IS NULL ORDER BY id FOR UPDATE',
          [t, key]
        )
      ).rows) {
        const rev = await reverseJournal(
          db,
          c,
          cr.entry_id,
          key,
          'credit-release/' + cr.id,
          'credit.released',
          date,
          reason
        );
        await db.query('UPDATE credit_applications SET release_entry_id=$3 WHERE tenant_id=$1 AND id=$2', [
          t,
          cr.id,
          rev,
        ]);
      }
      for (const reward of (
        await db.query(
          'SELECT id,journal_id FROM referral_redemptions WHERE tenant_id=$1 AND invoice_id=$2 AND removed_at IS NULL ORDER BY id FOR UPDATE',
          [t, key]
        )
      ).rows) {
        const rev = await reverseJournal(
          db,
          c,
          reward.journal_id,
          key,
          'reward-release/' + reward.id,
          'referral.removed',
          date,
          reason
        );
        await db.query(
          'UPDATE referral_redemptions SET reversal_journal_id=$3,removed_at=now() WHERE tenant_id=$1 AND id=$2',
          [t, reward.id, rev]
        );
      }
      entry = await reverseJournal(
        db,
        c,
        original.issue_entry_id,
        key,
        'void/' + i.commandId,
        'invoice.voided',
        date,
        reason
      );
      next = 'void';
      await db.query(
        "UPDATE invoice_deliveries SET state='suppressed' WHERE tenant_id=$1 AND invoice_id=$2 AND state='queued'",
        [t, key]
      );
      const recipients = (
        await db.query(
          `SELECT c.id,cm.normalized_value email FROM contacts c JOIN LATERAL(SELECT normalized_value FROM contact_methods cm
       WHERE(cm.tenant_id,cm.contact_id)=(c.tenant_id,c.id) AND cm.kind='email' ORDER BY cm.is_primary DESC,cm.id LIMIT 1) cm ON true WHERE c.tenant_id=$1 AND c.client_id=$2
       AND coalesce(c.communication_preferences->>'billingEmail','true')<>'false' AND fsm.invoice_property_scope($1,$3,c.id) AND EXISTS(SELECT FROM invoice_deliveries d WHERE d.tenant_id=$1 AND d.invoice_id=$3 AND d.state='sent'
         AND (d.recipient_ref=c.id::text OR lower(d.recipient_ref)=lower(cm.normalized_value)))`,
          [t, original.client_id, key]
        )
      ).rows;
      for (const recipient of recipients)
        await sendHubNotification(db, t, recipient.id, {
          recipient: recipient.email,
          subject: 'Invoice ' + sum.number + ' voided',
          body: 'Invoice ' + sum.number + ' has been voided. No payment is due for this invoice.',
        });
    } else if (i.action === 'write_off') {
      const remaining = BigInt(sum.outstandingMinor);
      if (remaining <= 0n) return conflict('A write-off requires an unpaid balance.');
      entry = await postJournal(db, {
        tenantId: t,
        key: 'write-off/' + i.commandId,
        document: 'invoice/' + key,
        event: 'invoice.written_off',
        date,
        currency: sum.currency,
        memo: reason,
        actor: c.actor.memberId,
        lines: [
          { account: 'bad_debt_expense', amount: remaining, clientId: sum.clientId },
          { account: 'accounts_receivable', amount: -remaining, clientId: sum.clientId },
        ],
      });
      next = 'written_off';
    } else {
      const last = (
        await db.query(
          "SELECT entry_id FROM invoice_changes WHERE tenant_id=$1 AND invoice_id=$2 AND revision=$3 AND new_state='written_off'",
          [t, key, original.revision]
        )
      ).rows[0];
      if (!last?.entry_id) return conflict('The prior write-off journal is unavailable.');
      entry = await reverseJournal(
        db,
        c,
        last.entry_id,
        key,
        'reopen/' + i.commandId,
        'invoice.reopened',
        date,
        reason
      );
      const supplements = await db.query(
        'SELECT id FROM journal_entries WHERE tenant_id=$1 AND writeoff_parent_id=$2 AND posted ORDER BY id',
        [t, last.entry_id]
      );
      for (const supplement of supplements.rows)
        await reverseJournal(db, c, supplement.id, key, 'reopen-supplement/' + supplement.id, 'invoice.reopened', date, reason);
      next = 'issued';
    }
    const version = original.revision + 1;
    await db.query('UPDATE invoices SET state=$3,revision=$4 WHERE tenant_id=$1 AND id=$2', [
      t,
      key,
      next,
      version,
    ]);
    await db.query(
      'INSERT INTO invoice_changes(tenant_id,invoice_id,revision,reason,actor_id,entry_id,previous_state,new_state) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [t, key, version, reason, c.actor.memberId, entry, original.state, next]
    );
    await emitMoneyEvent(
      db,
      t,
      i.action === 'void'
        ? 'invoice.voided'
        : i.action === 'reopen'
          ? 'invoice.reopened'
          : 'invoice.written_off',
      'invoice',
      key,
      version,
      { invoiceId: key, journalId: entry, revision: version }
    );
    return readInvoiceMoney(db, t, key);
  });
}
