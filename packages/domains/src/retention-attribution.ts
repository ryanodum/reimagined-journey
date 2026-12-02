import { grantedScope } from '../../policy/src/facts.ts';
import type { PoolClient } from 'pg';
import { fieldParent, fail, type FieldScopeContext } from './field-records-access.ts';
import { retentionGuard, workerPermission, serviceMember, retentionClock } from './retention-core.ts';
export async function jobRevenue(db: PoolClient, t: string, job: string) {
  return (
    await db.query<{ amount: string }>(
      `SELECT coalesce(sum(l.net_minor),0)::text amount FROM invoice_lines l JOIN invoices i ON(i.tenant_id,i.id)=(l.tenant_id,l.invoice_id) WHERE l.tenant_id=$1 AND l.job_id=$2 AND i.state IN('issued','paid','written_off')`,
      [t, job]
    )
  ).rows[0].amount;
}
export async function attributeBooking(db: PoolClient, t: string) {
  const booking = (
    await db.query(
      `SELECT b.*,j.client_id,j.currency FROM retention_job_bookings b JOIN jobs j ON(j.tenant_id,j.id)=(b.tenant_id,b.job_id) WHERE b.tenant_id=$1 AND b.examined_at IS NULL ORDER BY b.booked_at,b.job_id LIMIT 1 FOR UPDATE OF b SKIP LOCKED`,
      [t]
    )
  ).rows[0];
  if (!booking) return false;
  await db.query(
    `UPDATE retention_job_bookings SET examined_at=${retentionClock} WHERE tenant_id=$1 AND job_id=$2`,
    [t, booking.job_id]
  );
  const r = (
    await db.query(
      `SELECT r.id,r.received_at,d.approved_by FROM campaign_recipients r JOIN campaign_runs run ON(run.tenant_id,run.id)=(r.tenant_id,r.run_id) JOIN campaign_drafts d ON(d.tenant_id,d.id)=(run.tenant_id,run.campaign_id)
 WHERE r.tenant_id=$1 AND r.client_id=$2 AND r.received_at<=$3 AND $3::timestamptz<r.received_at+interval '30 days' ORDER BY r.received_at DESC,r.id DESC LIMIT 1`,
      [t, booking.client_id, booking.booked_at]
    )
  ).rows[0];
  if (!r) return true;
  const c = await serviceMember(db, t, r.approved_by);
  if (!c) return true;
  const b = await fieldParent(db, c, { kind: 'job', id: booking.job_id });
  const proof = b.proof;
  if (!proof.allowed) return true;
  await workerPermission(db, c, 'AP-057', 'read', b.target, 'booked/' + booking.job_id, {
    requiredChecks: [{ kind: 'source', featureId: proof.featureId, targetId: proof.targetId }],
    nestedChecks: [{ kind: 'source', decision: proof }]
  });
  await db.query(
    `INSERT INTO campaign_attributions(tenant_id,job_id,recipient_id,booked_at,freeze_at,revenue_minor,currency) VALUES($1,$2,$3,$4,$5::timestamptz+interval '90 days',$6,$7) ON CONFLICT(tenant_id,job_id) DO UPDATE SET recipient_id=excluded.recipient_id,freeze_at=excluded.freeze_at,revenue_minor=excluded.revenue_minor WHERE campaign_attributions.freeze_at>${retentionClock}`,
    [
      t,
      booking.job_id,
      r.id,
      booking.booked_at,
      r.received_at,
      await jobRevenue(db, t, booking.job_id),
      booking.currency
    ]
  );
  return true;
}
export async function refreshRevenue(db: PoolClient, t: string, invoice: string) {
  const rows = (
    await db.query(
      `SELECT DISTINCT a.job_id,d.approved_by FROM invoice_lines l JOIN campaign_attributions a ON(a.tenant_id,a.job_id)=(l.tenant_id,l.job_id)
 JOIN campaign_recipients r ON(r.tenant_id,r.id)=(a.tenant_id,a.recipient_id) JOIN campaign_runs run ON(run.tenant_id,run.id)=(r.tenant_id,r.run_id) JOIN campaign_drafts d ON(d.tenant_id,d.id)=(run.tenant_id,run.campaign_id)
 WHERE l.tenant_id=$1 AND l.invoice_id=$2 AND ${retentionClock}<a.freeze_at`,
      [t, invoice]
    )
  ).rows;
  for (const r of rows) {
    const c = await serviceMember(db, t, r.approved_by);
    if (!c) continue;
    const b = await fieldParent(db, c, { kind: 'job', id: r.job_id }),
      bill = await fieldParent(db, c, { kind: 'invoice', id: invoice });
    if (!b.proof.allowed || !bill.proof.allowed) continue;
    await workerPermission(db, c, 'AP-057', 'read', b.target, 'income/' + invoice, {
      requiredChecks: [
        { kind: 'source', featureId: b.proof.featureId, targetId: b.proof.targetId },
        { kind: 'source', featureId: bill.proof.featureId, targetId: bill.proof.targetId }
      ],
      nestedChecks: [
        { kind: 'source', decision: b.proof },
        { kind: 'source', decision: bill.proof }
      ]
    });
    await db.query(
      `UPDATE campaign_attributions SET revenue_minor=$3 WHERE tenant_id=$1 AND job_id=$2 AND ${retentionClock}<freeze_at`,
      [t, r.job_id, await jobRevenue(db, t, r.job_id)]
    );
  }
}
async function visibleRevenue(db: PoolClient, c: FieldScopeContext, job: string) {
  const t = c.actor.tenantId;
  if (!grantedScope(c.policy.grants, 'pricing', 'read')) return { complete: false, amount: 0n };
  const inv = (
    await db.query(
      "SELECT i.id,sum(l.net_minor)::text amount FROM invoice_lines l JOIN invoices i ON(i.tenant_id,i.id)=(l.tenant_id,l.invoice_id) WHERE l.tenant_id=$1 AND l.job_id=$2 AND i.state IN('issued','paid','written_off') GROUP BY i.id",
      [t, job]
    )
  ).rows;
  let complete = true,
    amount = 0n;
  for (const r of inv) {
    try {
      await fieldParent(db, c, { kind: 'invoice', id: r.id });
      amount += BigInt(r.amount);
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
      complete = false;
    }
  }
  return { complete, amount };
}
export async function retentionDashboard(db: PoolClient, c: FieldScopeContext) {
  const t = c.actor.tenantId;
  retentionGuard(c, 'AP-031', 'read');
  retentionGuard(c, 'AP-019', 'read');
  const visibleClients: string[] = [];
  const allClients = grantedScope(c.policy.grants, 'clients', 'read') === 'all';
  if (!allClients) {
    for (const r of (
      await db.query('SELECT DISTINCT client_id FROM campaign_recipients WHERE tenant_id=$1', [t])
    ).rows) {
      try {
        await fieldParent(db, c, { kind: 'client', id: r.client_id });
        visibleClients.push(r.client_id);
      } catch (e) {
        if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
      }
    }
  }
  const campaigns = (
    await db.query(
      `SELECT d.id,d.name,d.state,d.revision,coalesce(count(DISTINCT r.id),0)::int recipients,
 count(DISTINCT r.id) FILTER(WHERE r.received_at IS NOT NULL)::int delivered,count(DISTINCT r.id) FILTER(WHERE cr.event_type='opened')::int opens,count(DISTINCT r.id) FILTER(WHERE cr.event_type='clicked')::int clicks,count(DISTINCT r.id) FILTER(WHERE cr.event_type='failed' AND r.received_at IS NULL)::int failures,count(DISTINCT r.id) FILTER(WHERE cr.event_type='unsubscribed')::int unsubscribes
 FROM campaign_drafts d LEFT JOIN campaign_runs run ON(run.tenant_id,run.campaign_id)=(d.tenant_id,d.id) LEFT JOIN campaign_recipients r ON(r.tenant_id,r.run_id)=(run.tenant_id,run.id) AND ($2::boolean OR r.client_id=ANY($3::uuid[])) LEFT JOIN campaign_receipts cr ON(cr.tenant_id,cr.recipient_id)=(r.tenant_id,r.id) WHERE d.tenant_id=$1 GROUP BY d.id,d.name,d.state,d.revision ORDER BY d.name,d.id`,
      [t, allClients, visibleClients]
    )
  ).rows;
  const credits = (
    await db.query(
      `SELECT c.id,c.referrer_id "referrerId",cl.display_name referrer,c.referred_id "referredId",c.qualifying_job_id "jobId",c.currency,c.reward_minor::text "rewardMinor",c.basis_points "basisPoints",r.id "redemptionId",r.invoice_id "invoiceId",r.amount_minor::text "appliedMinor" FROM referral_credits c JOIN clients cl ON(cl.tenant_id,cl.id)=(c.tenant_id,c.referrer_id) LEFT JOIN referral_redemptions r ON(r.tenant_id,r.credit_id)=(c.tenant_id,c.id) AND r.removed_at IS NULL WHERE c.tenant_id=$1 ORDER BY c.earned_at,c.id`,
      [t]
    )
  ).rows;
  const allowed = [];
  for (const r of credits) {
    try {
      await fieldParent(db, c, { kind: 'client', id: r.referrerId });
      await fieldParent(db, c, { kind: 'job', id: r.jobId });
      await fieldParent(db, c, { kind: 'client', id: r.referredId });
      if (r.invoiceId) await fieldParent(db, c, { kind: 'invoice', id: r.invoiceId });
      if (grantedScope(c.policy.grants, 'pricing', 'read')) allowed.push(r);
    } catch (e) {
      if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
    }
  }
  const referrals = (
    await db.query(
      `WITH candidate AS (
 SELECT client_id,referrer_id,0 priority,linked_at at FROM retention_referrers WHERE tenant_id=$1
 UNION ALL SELECT req.client_id,l.client_id,1,req.created_at FROM requests req JOIN hub_referral_links l ON(l.tenant_id,l.id)=(req.tenant_id,req.referral_link_id)
 WHERE req.tenant_id=$1 AND req.client_id<>l.client_id
 ), refs AS (SELECT DISTINCT ON(client_id) $1::uuid tenant_id,client_id,referrer_id,at linked_at FROM candidate ORDER BY client_id,priority,at,referrer_id)
 SELECT r.client_id "clientId",r.referrer_id "referrerId",cl.display_name name,j.id "jobId" FROM refs r JOIN clients cl ON(cl.tenant_id,cl.id)=(r.tenant_id,r.client_id) LEFT JOIN jobs j ON(j.tenant_id,j.client_id)=(r.tenant_id,r.client_id) WHERE r.tenant_id=$1 ORDER BY r.linked_at,r.client_id,j.id`,
      [t]
    )
  ).rows;
  const clients = new Set<string>(),
    jobs = new Set<string>();
  let total = 0n;
  for (const r of referrals) {
    try {
      await fieldParent(db, c, { kind: 'client', id: r.clientId });
      await fieldParent(db, c, { kind: 'client', id: r.referrerId });
      clients.add(r.clientId);
      if (r.jobId) {
        await fieldParent(db, c, { kind: 'job', id: r.jobId });
        jobs.add(r.jobId);
        total += (await visibleRevenue(db, c, r.jobId)).amount;
      }
    } catch (e) {
      if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
    }
  }
  const attributions = [];
  for (const a of (
    await db.query(
      `SELECT a.job_id "jobId",j.title,a.revenue_minor::text "revenueMinor",run.campaign_id "campaignId",a.currency,to_char(a.booked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') "bookedAt",to_char(a.freeze_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') "freezeAt" FROM campaign_attributions a JOIN campaign_recipients r ON(r.tenant_id,r.id)=(a.tenant_id,a.recipient_id) JOIN campaign_runs run ON(run.tenant_id,run.id)=(r.tenant_id,r.run_id) JOIN jobs j ON(j.tenant_id,j.id)=(a.tenant_id,a.job_id) WHERE a.tenant_id=$1 ORDER BY a.booked_at`,
      [t]
    )
  ).rows) {
    try {
      const b = await fieldParent(db, c, { kind: 'job', id: a.jobId });
      if (!b.proof.allowed) continue;
      retentionGuard(c, 'AP-057', 'read', b.target, {
        requiredChecks: [{ kind: 'source', featureId: b.proof.featureId, targetId: b.proof.targetId }],
        nestedChecks: [{ kind: 'source', decision: b.proof }]
      });
      if ((await visibleRevenue(db, c, a.jobId)).complete) attributions.push(a);
    } catch (e) {
      if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
    }
  }
  const listings = (
    await db.query(
      'SELECT id,display_name name,verification_state state FROM business_profiles WHERE tenant_id=$1 AND social_account_id IS NOT NULL ORDER BY display_name',
      [t]
    )
  ).rows;
  return {
    draftScope: t+'/'+c.actor.memberId,
    campaigns,
    credits: allowed,
    attributions,
    listings,
    referredClients: clients.size,
    referredJobs: jobs.size,
    referralRevenueMinor: total.toString(),
    earnedCredits: allowed.length,
    currency: (await db.query('SELECT currency FROM tenants WHERE id=$1', [t])).rows[0].currency
  };
}
