import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from './member-policy.ts';
import type { PoolClient } from 'pg';
import { financialCommand, id, lost } from './financial-ledger.ts';
import { financialClientTarget, financialInvoiceTarget, financialPermission } from './financial-staff.ts';
import { deny, WorkError, type WorkContext } from './workforce-access.ts';

type ReceiptAccess = { actor: { tenantId: string }; policy: WorkContext['policy'] };
async function canUseReceipt(db: PoolClient, c: ReceiptAccess, receiptId: string, write: boolean) {
  const t = c.actor.tenantId;
  const file =
    (
      await db.query<{ payment_id: string; client_id: string }>(
        'SELECT r.payment_id,p.client_id FROM financial_receipt_files r JOIN payments p ON(p.tenant_id,p.id)=(r.tenant_id,r.payment_id) WHERE r.tenant_id=$1 AND r.receipt_id=$2',
        [t, id(receiptId)]
      )
    ).rows[0] ?? lost('Receipt unavailable.');
  const links = await db.query<{ invoice_id: string }>(
    'SELECT invoice_id FROM payment_allocations WHERE tenant_id=$1 AND payment_id=$2 ORDER BY invoice_id',
    [t, file.payment_id]
  );
  const targets = links.rowCount
    ? await Promise.all(links.rows.map((r) => financialInvoiceTarget(db, c, r.invoice_id)))
    : [await financialClientTarget(db, c, file.client_id)];
  for (const target of targets)
    financialPermission(
      c,
      'FIN-067',
      { ...target, id: file.payment_id },
      write,
      write ? undefined : 'listInvoiceReceipts'
    );
}
async function recipients(db: PoolClient, t: string, receiptId: string) {
  return (
    await db.query<{ id: string; name: string; email: string }>(
      `
    SELECT c.id,c.display_name AS name,m.normalized_value AS email FROM financial_receipt_recipients fc
    JOIN financial_receipt_files f USING(tenant_id,receipt_id) JOIN contacts c ON(c.tenant_id,c.id)=(fc.tenant_id,fc.contact_id)
    JOIN LATERAL(SELECT normalized_value FROM contact_methods WHERE tenant_id=c.tenant_id AND contact_id=c.id AND kind='email' ORDER BY is_primary DESC,id LIMIT 1)m ON true
    WHERE fc.tenant_id=$1 AND fc.receipt_id=$2 AND fsm.receipt_contact_scope(fc.tenant_id,f.payment_id,c.id)
      AND coalesce((c.communication_preferences->>'emailAllowed')::boolean,true)
      AND NOT EXISTS(SELECT FROM contact_notice_preferences p WHERE (p.tenant_id,p.contact_id)=(c.tenant_id,c.id) AND p.purpose='receipt' AND NOT p.allowed)
      AND NOT EXISTS(SELECT FROM channel_suppressions s WHERE s.tenant_id=c.tenant_id AND s.channel='email' AND s.address=m.normalized_value AND s.resumed_at IS NULL)
    ORDER BY c.display_name,c.id`,
      [t, receiptId]
    )
  ).rows;
}
export async function invoiceReceipts(db: PoolClient, c: WorkContext, invoiceId: string) {
  const t = c.actor.tenantId;
  financialPermission(
    c,
    'FIN-067',
    await financialInvoiceTarget(db, c, id(invoiceId)),
    false,
    'listInvoiceReceipts'
  );
  const found = await db.query<{
    id: string;
    label: string;
    date: string;
    totalMinor: string;
    currency: string;
  }>(
    `
    SELECT f.receipt_id id,f.customer_copy->>'kind' label,f.customer_copy->>'receivedOn' date,
    f.customer_copy->>'totalMinor' AS "totalMinor",f.customer_copy->>'currency' currency FROM financial_receipt_files f
    JOIN payment_allocations a ON(a.tenant_id,a.payment_id)=(f.tenant_id,f.payment_id)
    WHERE a.tenant_id=$1 AND a.invoice_id=$2 AND (f.refund_id IS NULL OR EXISTS
    (SELECT FROM refunds r WHERE r.tenant_id=f.tenant_id AND r.id=f.refund_id AND (r.allocation_id IS NULL OR r.allocation_id=a.id))) ORDER BY date DESC,id`,
    [t, invoiceId]
  );
  const visible = [];
  for (const row of found.rows) {
    try {
      await canUseReceipt(db, c, row.id, false);
    } catch (e) {
      if (e instanceof WorkError && e.code === 'FORBIDDEN') continue;
      throw e;
    }
    visible.push({ ...row, recipients: await recipients(db, t, row.id) });
  }
  return visible;
}
export async function deliverPaymentReceipt(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; receiptId: string; contactId: string }
) {
  const t = c.actor.tenantId;
  await canUseReceipt(db, c, i.receiptId, true);
  if (!(await recipients(db, t, i.receiptId)).some((r) => r.id === id(i.contactId))) return deny();
  return financialCommand(db, c, 'payment.send_receipt', i, async () => {
    await db.query(
      'INSERT INTO service_receipt_mail(tenant_id,id,receipt_id,contact_id,requested_by) VALUES($1,$2,$3,$4,$5)',
      [t, id(i.commandId), i.receiptId, i.contactId, c.actor.memberId]
    );
    return { id: i.commandId };
  });
}
export async function receiptSenderStillAllowed(
  db: PoolClient,
  tenantId: string,
  memberId: string,
  receiptId: string
) {
  const live = (
    await db.query<LiveRow>(
      `SELECT now() AS "asOf",now()+interval '1 minute' AS "expiresAt",${memberPolicyColumns}
    FROM members m JOIN tenants t ON t.id=m.tenant_id WHERE t.id=$1 AND m.id=$2 AND m.state='active'`,
      [tenantId, memberId]
    )
  ).rows[0];
  if (!live) return false;
  const policy = policyFromMemberRow(live, tenantId, memberId, 'authenticated_service', true);
  const crews = await db.query<{ id: string }>(
    'SELECT crew_id id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
    [tenantId, memberId]
  );
  try {
    await canUseReceipt(
      db,
      {
        actor: { tenantId },
        policy: {
          ...policy,
          principal: { ...policy.principal, crewIds: crews.rows.map((c) => c.id) },
          evidence: { ...policy.evidence, payment: { transitionAllowed: true, postedImmutable: true } },
        },
      },
      receiptId,
      true
    );
    return true;
  } catch (e) {
    if (e instanceof WorkError && ['FORBIDDEN', 'NOT_FOUND'].includes(e.code)) return false;
    throw e;
  }
}
