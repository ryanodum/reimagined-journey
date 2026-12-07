import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import type { FieldRecordContext } from './field-records-access.ts';
import { fieldParent, fieldCommand, uuid, fail } from './field-records-access.ts';
import { financialCommand, postJournal } from './financial-ledger.ts';
import { localDay } from './workforce-access.ts';
import { readInvoiceMoney } from './financial-invoices.ts';
import { updateInvoicePaid } from './financial-payments.ts';
import {
  serviceMember,
  retentionGuard,
  workerPermission,
  retentionNow,
  retentionClock
} from './retention-core.ts';

export async function configureRewards(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    commandId: string;
    rewardKind: 'fixed' | 'percentage';
    rewardMinor?: string;
    basisPoints?: number;
    autoApply: boolean;
    enabled: boolean;
  }
) {
  const t = c.actor.tenantId;
  retentionGuard(c, 'AP-026', 'write');
  if (
    i.rewardKind === 'fixed'
      ? !i.rewardMinor ||
        !/^\d{1,16}$/.test(i.rewardMinor) ||
        BigInt(i.rewardMinor) <= 0n ||
        i.basisPoints != null
      : i.rewardKind !== 'percentage' ||
        !Number.isInteger(i.basisPoints) ||
        i.basisPoints! < 1 ||
        i.basisPoints! > 10000 ||
        i.rewardMinor != null
  )
    fail('INVALID_INPUT', 'Set a positive fixed reward or a percentage through 100%.');
  return fieldCommand(db, c, i.commandId, 'retention.rewards.configure', i, async () => {
    await db.query(
      `UPDATE referral_programs SET retired_at=${retentionClock} WHERE tenant_id=$1 AND retired_at IS NULL`,
      [t]
    );
    const id = randomUUID();
    await db.query(
      `INSERT INTO referral_programs(tenant_id,id,reward_kind,reward_minor,basis_points,currency,effective_at,retired_at,auto_apply,configured_by) SELECT id,$2,$3,$4,$5,currency,${retentionClock},CASE WHEN $6 THEN NULL ELSE ${retentionClock} END,$7,$8 FROM tenants WHERE id=$1`,
      [
        t,
        id,
        i.rewardKind,
        i.rewardMinor ?? null,
        i.basisPoints ?? null,
        i.enabled,
        i.autoApply,
        c.actor.memberId
      ]
    );
    return { id };
  });
}
export async function linkReferrer(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; clientId: string; referrerId: string }
) {
  const t = c.actor.tenantId,
    client = await fieldParent(db, c, { kind: 'client', id: uuid(i.clientId) });
  await fieldParent(db, c, { kind: 'client', id: uuid(i.referrerId) });
  retentionGuard(c, 'AP-029', 'write', client.target);
  if (i.clientId === i.referrerId) fail('INVALID_INPUT', 'Choose another client as the referrer.');
  return fieldCommand(db, c, i.commandId, 'retention.referrer.link', i, async () => {
    if (
      (await db.query('SELECT FROM referral_credits WHERE tenant_id=$1 AND referred_id=$2', [t, i.clientId]))
        .rowCount
    )
      fail('CONFLICT', 'A reward has already been earned for this client.');
    await db.query(
      `INSERT INTO retention_referrers(tenant_id,client_id,referrer_id,linked_by,linked_at) VALUES($1,$2,$3,$4,${retentionClock}) ON CONFLICT(tenant_id,client_id) DO UPDATE SET referrer_id=excluded.referrer_id,linked_by=excluded.linked_by,source_request_id=NULL,linked_at=excluded.linked_at`,
      [t, i.clientId, i.referrerId, c.actor.memberId]
    );
    return { id: i.clientId };
  });
}
export async function earnReward(db: PoolClient, t: string, job: string, at: Date, event: string) {
  const program = (
    await db.query(
      'SELECT * FROM referral_programs WHERE tenant_id=$1 AND effective_at<=$2 AND (retired_at IS NULL OR retired_at>$2) ORDER BY effective_at DESC,id DESC LIMIT 1',
      [t, at]
    )
  ).rows[0];
  if (!program) return;
  const sponsor = await serviceMember(db, t, program.configured_by);
  if (!sponsor) return;
  const r = (
    await db.query(
      `SELECT j.client_id,j.status,r.id request_id,l.client_id captured FROM jobs j
 LEFT JOIN requests r ON(r.tenant_id,r.id)=(j.tenant_id,j.request_id) LEFT JOIN hub_referral_links l ON(l.tenant_id,l.id)=(r.tenant_id,r.referral_link_id)
 WHERE j.tenant_id=$1 AND j.id=$2`,
      [t, job]
    )
  ).rows[0];
  if (!r || r.status !== 'closed') return;
  const scope = await fieldParent(db, sponsor, { kind: 'job', id: job });
  await workerPermission(db, sponsor, 'AP-030', 'write', scope.target, event);
  if (r.captured && r.captured !== r.client_id)
    await db.query(
      'INSERT INTO retention_referrers(tenant_id,client_id,referrer_id,source_request_id,linked_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [t, r.client_id, r.captured, r.request_id, at]
    );
  const ref = (
    await db.query(
      'SELECT referrer_id FROM retention_referrers WHERE tenant_id=$1 AND client_id=$2 FOR UPDATE',
      [t, r.client_id]
    )
  ).rows[0];
  if (!ref) return;
  await db.query(
    `INSERT INTO referral_credits(tenant_id,program_id,referrer_id,referred_id,qualifying_job_id,earned_at,currency,reward_minor,basis_points)
 SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 WHERE NOT EXISTS(SELECT FROM referral_credits WHERE tenant_id=$1 AND referred_id=$4) ON CONFLICT DO NOTHING`,
    [
      t,
      program.id,
      ref.referrer_id,
      r.client_id,
      job,
      at,
      program.currency,
      program.reward_minor,
      program.basis_points
    ]
  );
}
async function apply(
  db: PoolClient,
  t: string,
  invoiceId: string,
  requested: string | null,
  sponsor: string | null,
  when: string,
  auto: boolean
) {
  await db.query('SELECT FROM invoices WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, invoiceId]);
  const invoice = await readInvoiceMoney(db, t, invoiceId);
  if (invoice.state !== 'issued') {
    if (auto) return null;
    fail('CONFLICT', 'Apply a credit to an issued invoice.');
  }
  if (
    (
      await db.query(
        'SELECT FROM referral_redemptions WHERE tenant_id=$1 AND invoice_id=$2 AND removed_at IS NULL',
        [t, invoiceId]
      )
    ).rowCount
  ) {
    if (auto) return null;
    fail('CONFLICT', 'This invoice already has a referral credit.');
  }
  const credit = (
    await db.query(
      `SELECT c.id,coalesce(c.reward_minor,round(greatest(i.subtotal_minor-i.discount_minor,0)::numeric*c.basis_points/10000))::bigint::text amount
 FROM referral_credits c JOIN invoices i ON i.tenant_id=c.tenant_id AND i.id=$2 AND i.client_id=c.referrer_id AND i.currency=c.currency
 WHERE c.tenant_id=$1 AND ($3::uuid IS NULL OR c.id=$3) AND NOT EXISTS(SELECT FROM referral_redemptions r WHERE(r.tenant_id,r.credit_id)=(c.tenant_id,c.id) AND r.removed_at IS NULL)
 AND coalesce(c.reward_minor,round(greatest(i.subtotal_minor-i.discount_minor,0)::numeric*c.basis_points/10000)) BETWEEN 1 AND $4::numeric
 ORDER BY c.earned_at,c.id LIMIT 1 FOR UPDATE OF c`,
      [t, invoiceId, requested,invoice.availableMinor]
    )
  ).rows[0];
  if (!credit || BigInt(credit.amount) <= 0n || BigInt(credit.amount) > BigInt(invoice.availableMinor)) {
    if (auto) return null;
    fail('CONFLICT', 'The full selected credit is unavailable for this balance.');
  }
  const id = randomUUID(),
    amount = BigInt(credit.amount),
    journal = await postJournal(db, {
      tenantId: t,
      key: 'referral/' + id,
      document: 'invoice/' + invoiceId,
      event: 'referral.applied',
      date: when,
      currency: invoice.currency,
      actor: sponsor,
      memo: 'Referral reward',
      lines: [
        { account: 'referral_incentives', amount, clientId: invoice.clientId },
        { account: 'accounts_receivable', amount: -amount, clientId: invoice.clientId }
      ]
    });
  await db.query(
    `INSERT INTO referral_redemptions(tenant_id,id,credit_id,invoice_id,journal_id,amount_minor,applied_at) VALUES($1,$2,$3,$4,$5,$6,${retentionClock})`,
    [t, id, credit.id, invoiceId, journal, credit.amount]
  );
  await updateInvoicePaid(db, t, invoiceId, journal, sponsor);
  return { id, journalId: journal, amountMinor: credit.amount };
}
export async function applyReferral(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; creditId: string; invoiceId: string }
) {
  const target = await fieldParent(db, c, { kind: 'invoice', id: i.invoiceId });
  retentionGuard(c, 'AP-030', 'write', target.target);
  return financialCommand(db, c, 'referral.apply', i, async () =>
    apply(
      db,
      c.actor.tenantId,
      uuid(i.invoiceId),
      uuid(i.creditId),
      c.actor.memberId,
      await localDay(db, c.actor.tenantId, (await retentionNow(db)).toISOString()),
      false
    )
  );
}
export async function applyAutomaticReferral(
  db: PoolClient,
  i: {
    tenantId: string;
    invoiceId: string;
    clientId: string;
    memberId?: string | null;
    issuedOn: string;
    currency: string;
    eligibleManualReferral?: boolean;
  }
) {
  if(i.eligibleManualReferral===false)return null;
  const config = (
    await db.query(
      `SELECT configured_by,auto_apply FROM referral_programs WHERE tenant_id=$1 AND retired_at IS NULL AND effective_at<=${retentionClock} ORDER BY effective_at DESC,id DESC LIMIT 1`,
      [i.tenantId]
    )
  ).rows[0];
  if (!config?.auto_apply) return null;
  const c = await serviceMember(db, i.tenantId, config.configured_by);
  if (!c) return null;
  try {
    const b = await fieldParent(db, c, { kind: 'invoice', id: i.invoiceId });
    await workerPermission(db, c, 'AP-030', 'write', b.target, 'issue/' + i.invoiceId);
  } catch (e) {
    if (['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) return null;
    throw e;
  }
  return apply(db, i.tenantId, i.invoiceId, null, config.configured_by, i.issuedOn, true);
}
export async function removeReferral(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; invoiceId: string; redemptionId: string }
) {
  const t = c.actor.tenantId,
    target = await fieldParent(db, c, { kind: 'invoice', id: i.invoiceId });
  retentionGuard(c, 'AP-030', 'write', target.target);
  return financialCommand(db, c, 'referral.remove', i, async () => {
    await db.query('SELECT FROM invoices WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, i.invoiceId]);
    const inv = await readInvoiceMoney(db, t, i.invoiceId);
    const r = (
      await db.query(
        'SELECT id,journal_id,amount_minor::text amount FROM referral_redemptions WHERE tenant_id=$1 AND invoice_id=$2 AND id=$3 AND removed_at IS NULL FOR UPDATE',
        [t, i.invoiceId, uuid(i.redemptionId)]
      )
    ).rows[0];
    if (!r || !r.journal_id || !['issued', 'paid'].includes(inv.state))
      fail('CONFLICT', 'This credit cannot be reversed.');
    const amount = BigInt(r.amount),
      when = await retentionNow(db),
      journal = await postJournal(db, {
        tenantId: t,
        key: 'referral/remove/' + r.id,
        document: 'invoice/' + inv.id,
        event: 'referral.removed',
        date: await localDay(db, t, when.toISOString()),
        currency: inv.currency,
        actor: c.actor.memberId,
        reversalOf: r.journal_id,
        memo: 'Referral credit removed',
        lines: [
          { account: 'accounts_receivable', amount, clientId: inv.clientId },
          { account: 'referral_incentives', amount: -amount, clientId: inv.clientId }
        ]
      });
    await db.query(
      'UPDATE referral_redemptions SET removed_at=$4,reversal_journal_id=$5 WHERE tenant_id=$1 AND invoice_id=$2 AND id=$3',
      [t, inv.id, r.id, when, journal]
    );
    if (inv.state === 'paid') {
      const changed = (
        await db.query(
          "UPDATE invoices SET state='issued',revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING revision",
          [t, inv.id]
        )
      ).rows[0];
      await db.query(
        "INSERT INTO invoice_changes(tenant_id,invoice_id,revision,reason,actor_id,entry_id,previous_state,new_state) VALUES($1,$2,$3,'Referral reward reversed',$4,$5,'paid','issued')",
        [t, inv.id, changed.revision, c.actor.memberId, journal]
      );
    }
    return { id: r.id, amountMinor: r.amount, journalId: journal };
  });
}
