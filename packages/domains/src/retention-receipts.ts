import type { PoolClient } from 'pg';
import { retentionClock } from './retention-core.ts';
export async function updateCampaignRun(db: PoolClient, t: string, recipientId: string) {
  await db.query(
    'SELECT d.id FROM campaign_drafts d JOIN campaign_runs run ON(run.tenant_id,run.campaign_id)=(d.tenant_id,d.id) JOIN campaign_recipients r ON(r.tenant_id,r.run_id)=(run.tenant_id,run.id) WHERE r.tenant_id=$1 AND r.id=$2 FOR UPDATE OF d',
    [t, recipientId]
  );
  await db.query(
    `UPDATE campaign_drafts d SET state=CASE WHEN EXISTS(SELECT FROM campaign_recipients recipient JOIN retention_deliveries m ON(m.tenant_id,m.campaign_recipient_id)=(recipient.tenant_id,recipient.id) WHERE recipient.tenant_id=run.tenant_id AND recipient.run_id=run.id AND m.state IN('queued','submitting','uncertain')) THEN 'running' ELSE 'complete' END FROM campaign_runs run JOIN campaign_recipients r ON(r.tenant_id,r.run_id)=(run.tenant_id,run.id) WHERE(d.tenant_id,d.id)=(run.tenant_id,run.campaign_id) AND NOT run.automated AND NOT EXISTS(SELECT FROM campaign_drip_steps s WHERE s.tenant_id=d.tenant_id AND s.campaign_id=d.id) AND r.tenant_id=$1 AND r.id=$2`,
    [t, recipientId]
  );
  await db.query(
    "UPDATE marketing_activities a SET status=CASE WHEN EXISTS(SELECT FROM campaign_recipients cr JOIN retention_deliveries m ON(m.tenant_id,m.campaign_recipient_id)=(cr.tenant_id,cr.id) WHERE cr.tenant_id=$1 AND cr.run_id=run.id AND m.state IN('accepted','delivered')) THEN 'published' ELSE 'missed' END FROM campaign_runs run JOIN campaign_recipients r ON(r.tenant_id,r.run_id)=(run.tenant_id,run.id) JOIN campaign_drafts d ON(d.tenant_id,d.id)=(run.tenant_id,run.campaign_id) WHERE(a.tenant_id,a.campaign_id)=(d.tenant_id,d.id) AND d.state='complete' AND a.status='scheduled' AND r.tenant_id=$1 AND r.id=$2",
    [t, recipientId]
  );
}
export type RetentionEvent = 'delivered' | 'failed' | 'opened' | 'clicked' | 'unsubscribed';
export async function receiveRetentionEvent(
  db: PoolClient,
  t: string,
  i: { deliveryId?: string; providerRef?: string; event: RetentionEvent; eventId: string; at: Date }
) {
  if (
    !i.eventId ||
    i.eventId.length > 256 ||
    !Number.isFinite(i.at.getTime()) ||
    (!i.deliveryId && !i.providerRef)
  )
    return false;
  const d = (
    await db.query(
      `SELECT * FROM retention_deliveries WHERE tenant_id=$1 AND ($2::uuid IS NULL OR id=$2) AND ($3::text IS NULL OR provider_ref=$3 OR ($2::uuid IS NOT NULL AND provider_ref IS NULL AND state IN('submitting','uncertain'))) AND state IN('submitting','uncertain','accepted','delivered','failed') FOR UPDATE`,
      [t, i.deliveryId ?? null, i.providerRef ?? null]
    )
  ).rows[0];
  if (!d) return false;
  const insert = await db.query(
    'INSERT INTO retention_receipts(tenant_id,provider_event_id,delivery_id,event_type,received_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING delivery_id',
    [t, i.eventId, d.id, i.event, i.at]
  );
  if (!insert.rowCount) {
    const replay = await db.query(
      'SELECT FROM retention_receipts WHERE tenant_id=$1 AND provider_event_id=$2 AND delivery_id=$3 AND event_type=$4',
      [t, i.eventId, d.id, i.event]
    );
    return !!replay.rowCount;
  }
  if (i.event === 'delivered' || i.event === 'failed')
    await db.query(
      `UPDATE retention_deliveries SET state=$3,provider_ref=coalesce(provider_ref,$4),claim_expires_at=NULL,
         last_error=CASE WHEN $3='delivered' THEN NULL ELSE last_error END
         WHERE tenant_id=$1 AND id=$2 AND (state IN('submitting','uncertain','accepted') OR state='failed' AND $3='delivered')`,
      [t, d.id, i.event, i.providerRef ?? null]
    );
  if (d.campaign_recipient_id) {
    await db.query(
      'INSERT INTO campaign_receipts(tenant_id,recipient_id,event_type,provider_event_id,occurred_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [t, d.campaign_recipient_id, i.event, i.eventId, i.at]
    );
    if (i.event === 'delivered') {
      await db.query(
        'UPDATE campaign_recipients SET received_at=least(coalesce(received_at,$3::timestamptz),$3) WHERE tenant_id=$1 AND id=$2',
        [t, d.campaign_recipient_id, i.at]
      );
      // Late provider callbacks can change last-touch selection only during the attribution window.
      await db.query(
        `UPDATE retention_job_bookings b SET examined_at=NULL FROM jobs j WHERE(b.tenant_id,b.job_id)=(j.tenant_id,j.id) AND b.tenant_id=$1 AND j.client_id=$2 AND b.booked_at>=$3 AND b.booked_at<$3::timestamptz+interval '30 days' AND ${retentionClock}<$3::timestamptz+interval '90 days'`,
        [t, d.client_id, i.at]
      );
    }
    if (i.event === 'unsubscribed')
      await db.query(
        "INSERT INTO channel_suppressions(tenant_id,address,channel,scope,suppressed_at,reason) VALUES($1,$2,$4,'marketing',$3,'Provider unsubscribe') ON CONFLICT DO NOTHING",
        [t, d.address, i.at,d.channel]
      );
    if (i.event === 'delivered' || i.event === 'failed') await updateCampaignRun(db,t,d.campaign_recipient_id);
  } else if (d.review_ask_id && i.event === 'delivered' && d.reminder_no > 0)
    await db.query(
      'UPDATE review_asks SET follow_ups_sent=greatest(follow_ups_sent,$3) WHERE tenant_id=$1 AND id=$2',
      [t, d.review_ask_id, d.reminder_no]
    );
  return true;
}
