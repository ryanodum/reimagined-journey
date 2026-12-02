import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  financialCommand,
  postJournal,
  day,
  id,
  note,
  lost,
  bad,
  conflict,
  emitMoneyEvent,
} from './financial-ledger.ts';
import { financialPermission, financialInvoiceTarget } from './financial-staff.ts';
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
  memo: string
) {
  const t = c.actor.tenantId,
    entry = randomUUID();
  const sealed = await db.query(
    `INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by,reversal_of)
 SELECT tenant_id,$2,'invoice/'||$3::uuid,$4,$5,$6,currency,$7,$8,id FROM journal_entries WHERE tenant_id=$1 AND id=$9 AND posted`,
    [t, entry, invoiceId, op, key, when, memo, c.actor.memberId, original]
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
        await db.query('SELECT FROM payment_allocations WHERE tenant_id=$1 AND invoice_id=$2 LIMIT 1', [t, key])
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
