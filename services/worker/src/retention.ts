import { createHmac } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  ProductionQuoteMessenger,
  simulatedMessagingFailure,
  quoteSenderAvailable,
  canUseCampaignSender,
  type Envelope,
  type QuoteMessenger
} from '../../../packages/connectors/src/quote-messenger.ts';
import { fieldParent } from '../../../packages/domains/src/field-records-access.ts';
import {
  retentionClock,
  retentionNow,
  serviceMember,
  workerPermission
} from '../../../packages/domains/src/retention-core.ts';
import { addressPermission } from '../../../packages/domains/src/retention-campaigns.ts';
import { attributeBooking, refreshRevenue } from '../../../packages/domains/src/retention-attribution.ts';
import { earnReward } from '../../../packages/domains/src/retention-rewards.ts';
import {
  queueReview,
  currentAddress,
  trackingLink
} from '../../../packages/domains/src/retention-reviews.ts';
async function transaction<T>(pool: Pool, t: string, fn: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const out = await fn(db);
    await db.query('COMMIT');
    return out;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
async function processEvent(db: PoolClient, t: string) {
  if (
    !(
      await db.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired', [
        t + '/retention-events'
      ])
    ).rows[0].acquired
  )
    return false;
  const event = (
    await db.query(
      `SELECT e.* FROM fsm.retention_outbox e WHERE e.tenant_id=$1 AND e.topic IN('job.closed','visit.completed','invoice.paid','invoice.issued','payment.settled')
 AND NOT EXISTS(SELECT FROM retention_events r WHERE(r.tenant_id,r.id)=(e.tenant_id,e.id)) ORDER BY e.recorded_at,e.id LIMIT 1`,
      [t]
    )
  ).rows[0];
  if (!event) return false;
  await db.query(`INSERT INTO retention_events(tenant_id,id,processed_at) VALUES($1,$2,${retentionClock})`, [
    t,
    event.id
  ]);
  let clientId: string | null = null,
    topic = event.topic;
  if (topic === 'job.closed') {
    const j = (
      await db.query("SELECT client_id FROM jobs WHERE tenant_id=$1 AND id=$2 AND status='closed'", [
        t,
        event.aggregate_id
      ])
    ).rows[0];
    if (j) {
      clientId = j.client_id;
      try {
        await earnReward(db, t, event.aggregate_id, event.retention_clock_at ?? event.recorded_at, event.id);
      } catch (e) {
        if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
      }
    }
  } else if (topic === 'visit.completed')
    clientId = (
      await db.query(
        'SELECT j.client_id FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) WHERE v.tenant_id=$1 AND v.id=$2 AND v.completed_at IS NOT NULL',
        [t, event.aggregate_id]
      )
    ).rows[0]?.client_id;
  else {
    const inv = topic === 'payment.settled' ? event.payload.invoiceId : event.aggregate_id;
    if (inv) {
      try {
        await refreshRevenue(db, t, inv);
      } catch (e) {
        if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
      }
      if (topic !== 'invoice.issued') {
        clientId = (
          await db.query("SELECT client_id FROM invoices WHERE tenant_id=$1 AND id=$2 AND state='paid'", [
            t,
            inv
          ])
        ).rows[0]?.client_id;
        topic = 'invoice.paid';
      }
    }
  }
  if (clientId)
    try {
      await queueReview(db, t, event.id, topic, clientId, event.retention_clock_at ?? event.recorded_at);
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  return true;
}
export class SimulatedRetentionMessenger implements QuoteMessenger {
  async send(db: PoolClient, m: Envelope) {
    const failure = await simulatedMessagingFailure(db, m);
    if (failure) return failure;
    await db.query(
      `INSERT INTO retention_mailbox(tenant_id,id,recipient,channel,subject,body,body_html,accepted_at) VALUES($1,$2,$3,$4,$5,$6,$7,${retentionClock}) ON CONFLICT DO NOTHING`,
      [m.tenantId, m.id, m.recipient, m.channel, m.subject, m.body, m.html ?? null]
    );
    await db.query(
      `INSERT INTO retention_callbacks(tenant_id,id,event_type,due_at) VALUES($1,$2,'delivered',${retentionClock}) ON CONFLICT DO NOTHING`,
      [m.tenantId, m.id]
    );
    return { state: 'sent' as const, providerRef: 'retention-' + m.id };
  }
}
async function updateCampaignRun(db: PoolClient, t: string, recipientId: string) {
  await db.query(
    'SELECT d.id FROM campaign_drafts d JOIN campaign_runs run ON(run.tenant_id,run.campaign_id)=(d.tenant_id,d.id) JOIN campaign_recipients r ON(r.tenant_id,r.run_id)=(run.tenant_id,run.id) WHERE r.tenant_id=$1 AND r.id=$2 FOR UPDATE OF d',
    [t, recipientId]
  );
  await db.query(
    `UPDATE campaign_drafts d SET state=CASE WHEN EXISTS(SELECT FROM campaign_recipients recipient JOIN retention_deliveries m ON(m.tenant_id,m.campaign_recipient_id)=(recipient.tenant_id,recipient.id) WHERE recipient.tenant_id=run.tenant_id AND recipient.run_id=run.id AND m.state='queued') THEN 'running' ELSE 'complete' END FROM campaign_runs run JOIN campaign_recipients r ON(r.tenant_id,r.run_id)=(run.tenant_id,run.id) WHERE(d.tenant_id,d.id)=(run.tenant_id,run.campaign_id) AND NOT run.automated AND r.tenant_id=$1 AND r.id=$2`,
    [t, recipientId]
  );
  await db.query(
    "UPDATE marketing_activities a SET status=CASE WHEN EXISTS(SELECT FROM campaign_recipients cr JOIN retention_deliveries m ON(m.tenant_id,m.campaign_recipient_id)=(cr.tenant_id,cr.id) WHERE cr.tenant_id=$1 AND cr.run_id=run.id AND m.state IN('accepted','delivered')) THEN 'published' ELSE 'missed' END FROM campaign_runs run JOIN campaign_recipients r ON(r.tenant_id,r.run_id)=(run.tenant_id,run.id) JOIN campaign_drafts d ON(d.tenant_id,d.id)=(run.tenant_id,run.campaign_id) WHERE(a.tenant_id,a.campaign_id)=(d.tenant_id,d.id) AND d.state='complete' AND a.status='scheduled' AND r.tenant_id=$1 AND r.id=$2",
    [t, recipientId]
  );
}
async function sendDelivery(db: PoolClient, t: string, transport?: QuoteMessenger) {
  const d = (
    await db.query(
      `SELECT d.* FROM retention_deliveries d WHERE d.tenant_id=$1 AND d.state='queued' AND d.due_at<=${retentionClock}
 AND (coalesce(d.reminder_no,0)=0 OR EXISTS(SELECT FROM retention_deliveries prior WHERE(prior.tenant_id,prior.review_ask_id,prior.reminder_no)=(d.tenant_id,d.review_ask_id,d.reminder_no-1) AND prior.state IN('delivered','failed','uncertain','cancelled')))
 ORDER BY d.due_at,d.id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [t]
    )
  ).rows[0];
  if (!d) return false;
  const contact = await currentAddress(db, t, d.client_id, d.channel, !!d.campaign_recipient_id),
    c = await serviceMember(db, t, d.requested_by);
  let active =
    c != null &&
    contact?.id === d.contact_id &&
    contact?.address === d.address &&
    quoteSenderAvailable(t, d.channel);
  if (active && d.campaign_sender_id) {
    const sender = (
      await db.query(
        'SELECT email FROM sender_identities WHERE tenant_id=$1 AND id=$2 AND verified_at IS NOT NULL',
        [t, d.campaign_sender_id]
      )
    ).rows[0];
    active = !!sender && canUseCampaignSender(t, sender.email);
  }
  if (active && d.review_ask_id) {
    const verified = (
      await db.query(
        `SELECT FROM review_asks a JOIN review_request_rules r ON(r.tenant_id,r.id)=(a.tenant_id,a.rule_id)
 JOIN business_profiles p ON(p.tenant_id,p.id)=(r.tenant_id,r.profile_id) JOIN social_accounts s ON(s.tenant_id,s.id)=(p.tenant_id,p.social_account_id)
 WHERE a.tenant_id=$1 AND a.id=$2 AND r.enabled AND a.completed_at IS NULL AND p.verification_state='verified' AND s.revoked_at IS NULL
 AND ($3=0 OR EXISTS(SELECT FROM retention_deliveries prev WHERE(prev.tenant_id,prev.review_ask_id,prev.reminder_no)=(a.tenant_id,a.id,$3-1) AND prev.state='delivered'))`,
        [t, d.review_ask_id, d.reminder_no]
      )
    ).rowCount;
    active = !!verified;
  }
  if (active && c)
    try {
      const b = await fieldParent(db, c, { kind: 'client', id: d.client_id });
      if (d.includes_referral)
        await workerPermission(db, c, 'AP-028', 'write', b.target, d.id, addressPermission(true, true));
      await workerPermission(
        db,
        c,
        d.campaign_recipient_id ? 'AP-011' : d.reminder_no ? 'AP-021' : 'AP-020',
        'write',
        b.target,
        d.id,
        addressPermission(true, true)
      );
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
      active = false;
    }
  if (!active) {
    await db.query(
      "UPDATE retention_deliveries SET state='cancelled',last_error='permission_or_consent' WHERE tenant_id=$1 AND id=$2",
      [t, d.id]
    );
    if (d.campaign_recipient_id) await updateCampaignRun(db, t, d.campaign_recipient_id);
    return true;
  }
  const now = await retentionNow(db),
    expired = d.first_attempt_at && now.getTime() - d.first_attempt_at.getTime() > 23 * 3600000;
  const messenger =
    transport ??
    (process.env.FSM_QUOTE_MESSAGES_MODE === 'production'
      ? new ProductionQuoteMessenger()
      : new SimulatedRetentionMessenger());
  const link = await trackingLink(db, t, d.id, d.public_token, d.review_ask_id ? 'review' : 'unsubscribe');
  const result = expired
    ? { state: 'uncertain' as const, code: 'receipt_window_expired' }
    : await messenger.send(db, {
        tenantId: t,
        id: d.id,
        channel: d.channel,
        callbackKind: 'retention',
        recipient: d.address,
        subject: d.subject,
        body: d.body + '\n\n' + (d.review_ask_id ? 'Already left a review? ' : 'Unsubscribe: ') + link,
        ...(d.body_html ? { html: d.body_html + '<p><a href="' + link + '">Unsubscribe</a></p>' } : {}),
        files: []
      });
  const state =
    result.state === 'sent'
      ? 'accepted'
      : result.state === 'uncertain'
        ? 'uncertain'
        : result.state === 'retryable' && d.attempts < 5
          ? 'queued'
          : 'failed';
  await db.query(
    `UPDATE retention_deliveries SET state=$3,first_attempt_at=coalesce(first_attempt_at,${retentionClock}),attempts=attempts+1,
 provider_ref=$4,last_error=$5,due_at=${retentionClock}+make_interval(secs=>10*power(2,attempts)::int) WHERE tenant_id=$1 AND id=$2`,
    [
      t,
      d.id,
      state,
      result.state === 'sent' ? result.providerRef : null,
      result.state === 'sent' ? null : result.code
    ]
  );
  if (d.campaign_recipient_id) {
    if (result.state === 'sent')
      await db.query('UPDATE campaign_recipients SET provider_message_id=$3 WHERE tenant_id=$1 AND id=$2', [
        t,
        d.campaign_recipient_id,
        result.providerRef
      ]);
    if (state === 'failed' || state === 'uncertain')
      await db.query(
        "INSERT INTO campaign_receipts(tenant_id,recipient_id,event_type,provider_event_id,occurred_at) VALUES($1,$2,'failed',$3,$4) ON CONFLICT DO NOTHING",
        [t, d.campaign_recipient_id, 'failure/' + d.id, now]
      );
    await updateCampaignRun(db, t, d.campaign_recipient_id);
  }
  return true;
}
export async function drainRetentionCallback(
  pool: Pool,
  t: string,
  apiOrigin = process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000),
  post: typeof fetch = fetch
) {
  if (process.env.NODE_ENV === 'production' || process.env.FSM_QUOTE_MESSAGES_MODE === 'production')
    return false;
  const origin = new URL(apiOrigin);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))
    throw new Error('Local mail callbacks require a loopback API origin.');
  return transaction(pool, t, async (db) => {
    const d = (
      await db.query(
        `SELECT * FROM retention_callbacks WHERE tenant_id=$1 AND acknowledged_at IS NULL AND due_at<=${retentionClock} AND attempts<8 ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [t]
      )
    ).rows[0];
    if (!d) return false;
    const secret = (await db.query('SELECT secret FROM fsm_hub_mail.quote_link_key WHERE singleton')).rows[0]
        .secret,
      sig = createHmac('sha256', secret)
        .update('retention-callback/' + t + '/' + d.id + '/' + d.event_type)
        .digest('hex');
    let ack = false;
    try {
      ack =
        (
          await post(
            new URL('/webhooks/retention/simulator/' + t + '/' + d.id + '/' + d.event_type, origin),
            {
              method: 'POST',
              headers: { 'x-fsm-simulator-signature': sig },
              redirect: 'error',
              signal: AbortSignal.timeout(5000)
            }
          )
        ).status === 204;
    } catch {}
    await db.query(
      `UPDATE retention_callbacks SET attempts=attempts+1,acknowledged_at=CASE WHEN $4 THEN ${retentionClock} END,due_at=${retentionClock}+make_interval(secs=>3*power(2,attempts)::int) WHERE tenant_id=$1 AND id=$2 AND event_type=$3`,
      [t, d.id, d.event_type, ack]
    );
    return true;
  });
}
export async function drainRetention(
  pool: Pool,
  t: string,
  opts: { messenger?: QuoteMessenger; apiOrigin?: string; post?: typeof fetch } = {}
) {
  const processed = await transaction(pool, t, async (db) => {
    if (
      !(
        await db.query(
          'SELECT 1 WHERE EXISTS(SELECT FROM review_request_rules WHERE tenant_id=$1) OR EXISTS(SELECT FROM referral_programs WHERE tenant_id=$1) OR EXISTS(SELECT FROM campaign_runs WHERE tenant_id=$1)',
          [t]
        )
      ).rowCount
    )
      return false;
    const event = await processEvent(db, t);
    let booked = false;
    try {
      booked = await attributeBooking(db, t);
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
    const sent = await sendDelivery(db, t, opts.messenger);
    return event || booked || sent;
  });
  const callback = await drainRetentionCallback(pool, t, opts.apiOrigin, opts.post);
  return processed || callback;
}
