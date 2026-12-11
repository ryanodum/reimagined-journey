import { createHmac } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  ProductionQuoteMessenger,
  simulatedMessagingFailure,
  quoteSenderAvailable,
  canUseCampaignSender,
  type DeliveryResult,
  type Envelope,
  type QuoteMessenger
} from '../../../packages/connectors/src/quote-messenger.ts';
import { prepareMarketingDispatch } from '../../../packages/domains/src/marketing-sender.ts';
import { nextSmsWindow } from '../../../packages/domains/src/comms-provisioning.ts';
import { fieldParent } from '../../../packages/domains/src/field-records-access.ts';
import {
  retentionClock,
  retentionNow,
  serviceMember,
  workerPermission
} from '../../../packages/domains/src/retention-core.ts';
import { addressPermission } from '../../../packages/domains/src/retention-campaigns.ts';
import { attributeBooking, refreshRevenue } from '../../../packages/domains/src/retention-attribution.ts';
import { updateCampaignRun } from '../../../packages/domains/src/retention-receipts.ts';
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
  async function review(clientId: string, topic: string) {
    try {
      await queueReview(db, t, event.id, topic, clientId, event.retention_clock_at ?? event.recorded_at);
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  const topic = event.topic;
  let clientId: string | null = null;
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
    const invoices = topic === 'payment.settled'
      ? [...new Set<string>([event.payload.invoiceId, ...(event.payload.invoiceIds ?? [])].filter(Boolean))]
      : [event.aggregate_id];
    for (const inv of invoices) {
      try {
        await refreshRevenue(db, t, inv);
      } catch (e) {
        if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
      }
      if (topic !== 'invoice.issued') {
        const paid = (
          await db.query("SELECT client_id FROM invoices WHERE tenant_id=$1 AND id=$2 AND state='paid'", [
            t,
            inv
          ])
        ).rows[0];
        if (paid) await review(paid.client_id,'invoice.paid');
      }
    }
  }
  if (clientId) await review(clientId,topic);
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
interface SendClaim {
  envelope: Envelope;
  campaignRecipient: string | null;
  reviewAsk: string | null;
  initial: boolean;
  attempt: number;
}
async function claimDelivery(db: PoolClient, t: string): Promise<SendClaim | boolean> {
  const lease = (
    await db.query(
      `SELECT id,campaign_recipient_id FROM retention_deliveries WHERE tenant_id=$1 AND state='submitting'
     AND claim_expires_at<=${retentionClock} ORDER BY claim_expires_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [t]
    )
  ).rows[0];
  if (lease) {
    await db.query(
      "UPDATE retention_deliveries SET state='uncertain',claim_expires_at=NULL,last_error='submission_interrupted' WHERE tenant_id=$1 AND id=$2",
      [t, lease.id]
    );
    if (lease.campaign_recipient_id) await updateCampaignRun(db, t, lease.campaign_recipient_id);
    return true;
  }
  const d = (
    await db.query(
      `SELECT d.*, NOT EXISTS (
         SELECT FROM campaign_recipients r
         JOIN campaign_matches m ON (m.tenant_id,m.run_id)=(r.tenant_id,r.run_id)
         JOIN campaign_triggers tr ON (tr.tenant_id,tr.id)=(m.tenant_id,m.trigger_id)
         WHERE (r.tenant_id,r.id)=(d.tenant_id,d.campaign_recipient_id) AND tr.trigger_kind='awaiting_quote'
           AND NOT EXISTS (SELECT FROM quotes q WHERE (q.tenant_id,q.id,q.client_id)=(m.tenant_id,m.source_id,r.client_id)
                           AND q.status='awaiting_response')
       ) AS source_eligible
       FROM retention_deliveries d WHERE d.tenant_id=$1 AND d.state='queued' AND d.due_at<=${retentionClock}
 AND (coalesce(d.reminder_no,0)=0 OR EXISTS(SELECT FROM retention_deliveries prior WHERE(prior.tenant_id,prior.review_ask_id,prior.reminder_no)=(d.tenant_id,d.review_ask_id,d.reminder_no-1) AND prior.state IN('delivered','failed','uncertain','cancelled')))
 ORDER BY d.due_at,d.id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [t]
    )
  ).rows[0];
  if (!d) return false;
  // Campaigns and review reminders share this delivery queue.
  if (d.channel === 'sms') {
    const due = await nextSmsWindow(db, t, await retentionNow(db));
    if (due) {
      await db.query('UPDATE retention_deliveries SET due_at=$3 WHERE tenant_id=$1 AND id=$2', [t, d.id, due]);
      return true;
    }
  }
  const contact = await currentAddress(db, t, d.client_id, d.channel, !!d.campaign_recipient_id),
    c = await serviceMember(db, t, d.requested_by);
  let active =
    d.source_eligible && c != null &&
    contact?.id === d.contact_id &&
    contact?.address === d.address &&
    await quoteSenderAvailable(t, d.channel, db);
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
 LEFT JOIN fsm.retention_outbox src ON(src.tenant_id,src.id)=(a.tenant_id,a.source_event_id)
 WHERE a.tenant_id=$1 AND a.id=$2 AND r.enabled AND (a.rule_activation IS NULL OR a.rule_activation=r.activated_at)
 AND (r.event_name<>'job.closed' OR (src.topic='job.closed' AND EXISTS(
   SELECT FROM jobs j WHERE j.tenant_id=src.tenant_id AND j.id=src.aggregate_id AND j.status='closed'
     AND NOT EXISTS(SELECT FROM fsm.retention_outbox later WHERE later.tenant_id=src.tenant_id
       AND later.topic='job.closed' AND later.aggregate_id=src.aggregate_id
       AND (later.payload->>'revision')::bigint>(src.payload->>'revision')::bigint))))
 AND a.completed_at IS NULL AND p.verification_state='verified' AND s.revoked_at IS NULL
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
  if (active && d.review_ask_id && d.reminder_no === 0) {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/review/' + d.client_id]);
    const reserved = await db.query(
      `UPDATE review_asks a SET dispatch_reserved_at=${retentionClock},next_eligible_at=${retentionClock}+interval '6 months'
       WHERE tenant_id=$1 AND id=$2 AND NOT EXISTS(SELECT FROM review_asks other WHERE other.tenant_id=a.tenant_id
       AND other.client_id=a.client_id AND other.id<>a.id AND other.dispatch_reserved_at IS NOT NULL
       AND other.next_eligible_at>${retentionClock}) RETURNING id`,
      [t, d.review_ask_id]
    );
    active = !!reserved.rowCount;
  }
  if (!active) {
    await db.query(
      "UPDATE retention_deliveries SET state='cancelled',last_error=$3 WHERE tenant_id=$1 AND id=$2",
      [t, d.id, d.source_eligible ? 'permission_or_consent' : 'quote_no_longer_pending']
    );
    if (d.campaign_recipient_id) await updateCampaignRun(db, t, d.campaign_recipient_id);
    return true;
  }
  const link = await trackingLink(db, t, d.id, d.public_token, d.review_ask_id ? 'review' : 'unsubscribe');
  const envelope: Envelope = {
    tenantId: t,
    id: d.id,
    channel: d.channel,
    callbackKind: 'retention',
    recipient: d.address,
    subject: d.subject,
    body: d.body + '\n\n' + (d.review_ask_id ? 'Already left a review? ' : 'Unsubscribe: ') + link,
    ...(d.body_html ? { html: d.body_html + '<p><a href="' + link + '">Unsubscribe</a></p>' } : {}),
    files: []
  };
  await db.query(
    `UPDATE retention_deliveries SET state='submitting',attempts=attempts+1,
       first_attempt_at=coalesce(first_attempt_at,${retentionClock}),claim_expires_at=${retentionClock}+interval '5 minutes'
       WHERE tenant_id=$1 AND id=$2`,
    [t, d.id]
  );
  return {
    envelope,
    campaignRecipient: d.campaign_recipient_id,
    reviewAsk: d.review_ask_id,
    initial: d.reminder_no === 0,
    attempt: d.attempts + 1
  };
}
async function finishDelivery(db: PoolClient, t: string, claim: SendClaim, result: DeliveryResult) {
  const id = claim.envelope.id;
  const state =
    result.state === 'sent'
      ? 'accepted'
      : result.state === 'uncertain'
        ? 'uncertain'
        : result.state === 'retryable' && claim.attempt < 6
          ? 'queued'
          : 'failed';
  const stored = await db.query(
    `UPDATE retention_deliveries SET state=$3,claim_expires_at=NULL,provider_ref=$4,last_error=$5,
       due_at=${retentionClock}+make_interval(secs=>10*power(2,attempts-1)::int)
       WHERE tenant_id=$1 AND id=$2 AND state='submitting' AND attempts=$6 RETURNING id`,
    [
      t,
      id,
      state,
      result.state === 'sent' ? result.providerRef : null,
      result.state === 'sent' ? null : result.code,
      claim.attempt
    ]
  );
  if (!stored.rowCount) {
    // A signed delivery receipt may settle an in-flight submission before the HTTP result returns.
    if (result.state === 'sent') {
      await db.query(
        "UPDATE retention_deliveries SET provider_ref=$3 WHERE tenant_id=$1 AND id=$2 AND provider_ref IS NULL AND state IN('delivered','failed','uncertain')",
        [t, id, result.providerRef]
      );
      if (claim.campaignRecipient)
        await db.query(
          'UPDATE campaign_recipients SET provider_message_id=coalesce(provider_message_id,$3) WHERE tenant_id=$1 AND id=$2',
          [t, claim.campaignRecipient, result.providerRef]
        );
    }
    if (claim.campaignRecipient) await updateCampaignRun(db, t, claim.campaignRecipient);
    return;
  }
  if (claim.reviewAsk && claim.initial && (state === 'queued' || state === 'failed'))
    await db.query('UPDATE review_asks SET dispatch_reserved_at=NULL WHERE tenant_id=$1 AND id=$2', [
      t,
      claim.reviewAsk
    ]);
  const now = await retentionNow(db);
  if (claim.campaignRecipient) {
    if (result.state === 'sent')
      await db.query('UPDATE campaign_recipients SET provider_message_id=$3 WHERE tenant_id=$1 AND id=$2', [
        t,
        claim.campaignRecipient,
        result.providerRef
      ]);
    if (state === 'failed')
      await db.query(
        "INSERT INTO campaign_receipts(tenant_id,recipient_id,event_type,provider_event_id,occurred_at) VALUES($1,$2,'failed',$3,$4) ON CONFLICT DO NOTHING",
        [t, claim.campaignRecipient, 'failure/' + id, now]
      );
    await updateCampaignRun(db, t, claim.campaignRecipient);
  }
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
    return event || booked;
  });
  const claim = await transaction(pool, t, (db) => claimDelivery(db, t));
  if (typeof claim !== 'boolean') {
    const rail =
      opts.messenger ??
      (process.env.FSM_QUOTE_MESSAGES_MODE === 'production'
        ? new ProductionQuoteMessenger()
        : new SimulatedRetentionMessenger());
    let outcome: DeliveryResult;
    try {
      const dispatch = await transaction(pool, t, db => prepareMarketingDispatch(db, claim.envelope, rail));
      outcome = await dispatch(work => transaction(pool, t, work));
    } catch {
      outcome = { state: 'uncertain', code: 'submission_interrupted' };
    }
    await transaction(pool, t, (db) => finishDelivery(db, t, claim, outcome));
  }
  const callback = await drainRetentionCallback(pool, t, opts.apiOrigin, opts.post);
  return processed || !!claim || callback;
}
