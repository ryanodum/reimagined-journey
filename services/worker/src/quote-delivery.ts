import {prepareSms,nextSmsWindow} from '../../../packages/domains/src/comms-provisioning.ts';
import {documentReplyRoute,liveNoticePolicy} from '../../../packages/domains/src/service-notices.ts';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  authorize,
  type TrustedPolicyContext,
  type AccountState,
  type Grant
} from '../../../packages/policy/src/index.ts';
import { staffQuoteContext } from '../../../packages/domains/src/quotes-access.ts';
import { quoteRecipient, type QuoteChannel } from '../../../packages/domains/src/quote-delivery.ts';
import { requireHubOrigin } from '../../../packages/domains/src/hub-origin.ts';
import {
  prepareDispatch,
  tenantSenderAvailable,
  type QuoteMessenger
} from '../../../packages/connectors/src/quote-messenger.ts';

interface Work {
  depositLink: boolean;
  customerMessage: string | null;
  id: string;
  deliveryId: string;
  reminder: string | null;
  kind: 'internal' | 'client' | null;
  quoteId: string;
  clientId: string;
  contactId: string;
  memberId: string;
  revision: number;
  currentRevision: number;
  status: string;
  deliveryStatus: string;
  firstAttempt: Date;
  reverify: string | null;
  requesterDigest: Buffer | null;
  channel: QuoteChannel;
  recipient: string;
  timezone: string;
  number: string;
  term: string;
  company: string;
  attempts: number;
  dueAt: Date;
  external: number[];
  internal: number[];
}
const clock = "coalesce(nullif(current_setting('fsm.quote_as_of',true),'')::timestamptz,clock_timestamp())";
async function transaction<T>(pool: Pool, t: string, fn: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
async function authority(db: PoolClient, t: string, m: Work) {
  if (m.reverify) {
    const verified = await db.query(
      `SELECT 1 FROM portal_sessions ps JOIN portal_grants g ON (g.tenant_id,g.id,g.contact_id,g.client_id)=(ps.tenant_id,ps.grant_id,ps.contact_id,ps.client_id)
   JOIN tenants t ON t.id=ps.tenant_id JOIN subscriptions s ON s.tenant_id=t.id AND s.state IN('paid','trial') AND s.valid_during @> ${clock}
   WHERE t.id=$1 AND t.access_state='open' AND ps.id=$2 AND ps.contact_id=$3 AND ps.client_id=$4 AND ps.revoked_at IS NULL
   AND g.document_id=$5 AND g.document_kind='quote' AND g.redeemed_at IS NOT NULL AND g.revoked_at IS NULL`,
      [t, m.reverify, m.contactId, m.clientId, m.quoteId]
    );
    const recipient = await quoteRecipient(db, t, m.clientId, m.contactId, m.channel, m.quoteId);
    return (
      !!verified.rowCount &&
      m.deliveryStatus === 'sent' &&
      !['archived', 'draft'].includes(m.status) &&
      !!recipient?.allowed &&
      !recipient.optedOut &&
      recipient.address === m.recipient
    );
  }
  const row = (
    await db.query<{
      account: AccountState;
      grants: Grant[];
      role: NonNullable<TrustedPolicyContext['principal']['role']>;
      asOf: Date;
    }>(
      `SELECT ${clock} AS "asOf",m.role_key AS role,
  jsonb_build_object('id',t.id,'access',t.access_state,'country',t.country,'channel',t.channel,'addons',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('name',a.addon,'startsAt',lower(a.effective_during),'endsAt',upper(a.effective_during))),'[]'::jsonb)
      FROM addon_subscriptions a WHERE a.tenant_id=t.id AND a.effective_during @> ${clock}),
   'subscription',jsonb_build_object('plan',s.plan,'status',s.state,'startsAt',lower(s.valid_during),'endsAt',upper(s.valid_during),'customAgreement',
     CASE WHEN s.plan='Custom' THEN jsonb_build_object('signed',s.signed_contract_ref IS NOT NULL,'basePlan',s.custom_base_plan,'seats',s.included_seats) END)) account,
  (SELECT coalesce(jsonb_agg(to_jsonb(g)),'[]') FROM (SELECT capability resource,action,scope,'allow' effect,'preset' source FROM role_capabilities WHERE role_key=m.role_key
    UNION ALL SELECT capability,action,scope,effect,'override' FROM member_permissions WHERE member_id=m.id AND tenant_id=m.tenant_id) g) grants
  FROM tenants t JOIN members m ON m.tenant_id=t.id AND m.id=$2 AND m.state='active' JOIN subscriptions s ON s.tenant_id=t.id AND s.valid_during @> ${clock}
  WHERE t.id=$1`,
      [t, m.memberId]
    )
  ).rows[0];
  if (
    !row ||
    m.status !== (m.depositLink ? 'approved' : 'awaiting_response') ||
    m.revision !== m.currentRevision ||
    (m.reminder && m.deliveryStatus !== 'sent')
  )
    return false;
  if (m.depositLink && !(await db.query('SELECT FROM contacts WHERE tenant_id=$1 AND id=$2 AND hub_access',[t,m.contactId])).rowCount) return false;
  const recipient = await quoteRecipient(db, t, m.clientId, m.contactId, m.channel, m.quoteId);
  if (
    m.kind !== 'internal' &&
    (!recipient || recipient.address !== m.recipient || !recipient.allowed || recipient.optedOut)
  )
    return false;
  const ctx: TrustedPolicyContext = {
    asOf: row.asOf.toISOString(),
    account: row.account,
    grants: row.grants,
    transport: 'authenticated_service',
    principal: {
      id: m.memberId,
      memberId: m.memberId,
      tenantId: t,
      kind: 'member',
      role: row.role,
      active: true,
      expiresAt: new Date(row.asOf.getTime() + 60000).toISOString()
    },
    evidence: {
      transition: { expected: String(m.revision), current: String(m.currentRevision), permitted: true },
      communication: {
        purposeAllowed: !!recipient?.allowed,
        optedOut: !!recipient?.optedOut,
        verifiedSender: await tenantSenderAvailable(db, t, m.channel)
      }
    }
  };
  const a = await staffQuoteContext(
    db,
    { actor: { tenantId: t, memberId: m.memberId }, policy: ctx },
    m.quoteId
  );
  const approval = authorize(a.policy, {
    featureId: m.kind === 'internal' ? 'FIN-014' : 'FIN-008',
    operation: 'write',
    surface: 'api',
    target: a.target
  });
  if (!approval.allowed) return false;
  if (m.kind !== 'client') return true;
  if((await db.query("SELECT FROM contact_notice_preferences WHERE tenant_id=$1 AND contact_id=$2 AND purpose='quote_followup' AND NOT allowed",[t,m.contactId])).rowCount)return false;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    t + '/quote-follow-up/' + m.quoteId + '/' + m.contactId
  ]);
  const history = (
    await db.query<{ latest: string; count: number }>(
      `SELECT (SELECT id FROM quote_deliveries WHERE tenant_id=$1
  AND quote_id=$2 AND contact_id=$3 AND revision=$4 AND sent_at IS NOT NULL ORDER BY sent_at DESC,created_at DESC,id DESC LIMIT 1) latest,
  (SELECT count(*)::int FROM quote_reminders r JOIN quote_deliveries d ON (d.tenant_id,d.id)=(r.tenant_id,r.delivery_id)
  WHERE d.tenant_id=$1 AND d.quote_id=$2 AND d.contact_id=$3 AND d.revision=$4 AND r.kind='client' AND r.state='sent') count`,
      [t, m.quoteId, m.contactId, m.revision]
    )
  ).rows[0];
  if (history.latest !== m.deliveryId || history.count >= 2) return false;
  const target = { id: t, tenantId: t };
  const staff = authorize(a.policy, { featureId: 'FIN-015', operation: 'write', surface: 'api', target });
  const workerGrants = (
    await db.query<Grant>(
      "SELECT capability resource,action,'all' scope,'allow' effect FROM principal_capabilities WHERE principal='worker'"
    )
  ).rows;
  const worker: TrustedPolicyContext = {
    ...ctx,
    grants: workerGrants,
    principal: {
      ...ctx.principal,
      id: m.id,
      memberId: undefined,
      role: undefined,
      kind: 'worker',
      featureScopes: ['FIN-015']
    },
    evidence: {
      ...ctx.evidence,
      worker: {
        eventId: m.id,
        tenantId: t,
        featureId: 'FIN-015',
        targetId: t,
        initiatorActive: true,
        duplicate: false
      }
    }
  };
  return (
    staff.allowed &&
    authorize(worker, { featureId: 'FIN-015', operation: 'write', surface: 'worker', target }).allowed
  );
}
async function finish(
  db: PoolClient,
  t: string,
  m: Work,
  state: 'sent' | 'suppressed' | 'failed' | 'retry' | 'uncertain',
  code: string | null,
  ref: string | null = null
) {
  await db.query(
    `UPDATE quote_message_queue SET state=$3,provider_ref=$4,failure_code=$5,lease_token=NULL,lease_until=NULL,
   due_at=CASE WHEN $3='retry' THEN ${clock}+make_interval(secs=>least(300,5*(2^attempts)::int)) ELSE due_at END,
   sent_at=CASE WHEN $3='sent' THEN ${clock} END WHERE tenant_id=$1 AND id=$2`,
    [t, m.id, state, ref, code]
  );
  if (state === 'retry' || m.reverify) return;
  if (m.reminder) {
    await db.query(
      "UPDATE quote_reminders SET state=CASE WHEN $3='sent' THEN 'sent' ELSE 'skipped' END WHERE tenant_id=$1 AND id=$2",
      [t, m.reminder, state]
    );
    return;
  }
  await db.query(
    `UPDATE quote_deliveries SET delivery_state=$3,provider_message_id=$4,sent_at=CASE WHEN $3='sent' THEN ${clock} END WHERE tenant_id=$1 AND id=$2`,
    [t, m.deliveryId, state, ref]
  );
  if (state !== 'sent') return;
  for (const [kind, days] of [
    ['client', m.external],
    ['internal', m.internal]
  ] as const) {
    for (const [index, day] of days.entries()) {
      const result = await db.query<{ id: string; due_at: Date }>(
        `INSERT INTO quote_reminders(tenant_id,delivery_id,kind,sequence,delay_days,due_at,state)
    VALUES($1,$2,$3,$4,$5,((${clock} AT TIME ZONE $6)+make_interval(days=>$5)) AT TIME ZONE $6,'scheduled')
    ON CONFLICT DO NOTHING RETURNING id,due_at`,
        [t, m.deliveryId, kind, index + 1, day, m.timezone]
      );
      if (result.rowCount)
        await db.query(
          'INSERT INTO quote_message_queue(tenant_id,delivery_id,reminder_id,due_at,recipient) VALUES($1,$2,$3,$4,$5)',
          [t, m.deliveryId, result.rows[0].id, result.rows[0].due_at, m.recipient]
        );
    }
  }
}
async function grant(db: PoolClient, t: string, m: Work) {
  const secret = (
    await db.query<{ secret: Buffer }>('SELECT secret FROM fsm_hub_mail.quote_link_key WHERE singleton')
  ).rows[0].secret;
  const token =
    'hi1.' +
    t +
    '.' +
    m.id +
    '.' +
    createHmac('sha256', secret)
      .update(t + '/' + m.id)
      .digest('base64url');
  const sha = (v: string) => createHash('sha256').update(v).digest();
  await db.query(
    `INSERT INTO portal_grants(tenant_id,id,client_id,contact_id,token_digest,address_digest,document_kind,document_id,challenge_channel,requester_digest)
  VALUES($1,$2,$3,$4,$5,$6,'quote',$7,$8,$9) ON CONFLICT(tenant_id,id) DO NOTHING`,
    [t, m.id, m.clientId, m.contactId, sha(token), sha(m.recipient), m.quoteId, m.channel,m.requesterDigest]
  );
  const portal = requireHubOrigin({
    production: process.env.FSM_QUOTE_MESSAGES_MODE === 'production',
    message: 'Quote delivery requires an HTTPS Client Hub',
  });
  const url = new URL('/', portal.origin);
  url.searchParams.set('tenant', t);
  url.searchParams.set('kind', 'quote');
  url.searchParams.set('document', m.quoteId);
  url.hash = 'verify=' + token;
  return url.toString();
}
async function readWork(db: PoolClient, t: string, id: string, lease: string | null) {
  return (
    await db.query<Work>(
      `SELECT z.id,z.delivery_id AS "deliveryId",z.reminder_id reminder,r.kind,d.quote_id AS "quoteId",d.client_id AS "clientId",
    d.deposit_link AS "depositLink",d.customer_message AS "customerMessage",d.contact_id AS "contactId",d.requested_by AS "memberId",d.revision,q.revision AS "currentRevision",q.status,d.delivery_state AS "deliveryStatus",z.reverification_session_id AS reverify,z.requester_digest AS "requesterDigest",z.first_attempt AS "firstAttempt",d.channel,CASE WHEN d.channel='sms' THEN coalesce(fsm.contact_phone(z.recipient,t.country),z.recipient) ELSE z.recipient END recipient,t.timezone,
    coalesce(v.render_input->>'number',q.quote_number) number,coalesce(v.render_input->>'label','Quote') term,coalesce(v.render_input#>>'{brand,businessName}','Your service team') company,
    z.attempts,z.due_at AS "dueAt",d.email_reminder_days external,d.staff_reminder_days internal FROM quote_message_queue z
    JOIN quote_deliveries d ON(d.tenant_id,d.id)=(z.tenant_id,z.delivery_id) JOIN quotes q ON(q.tenant_id,q.id)=(d.tenant_id,d.quote_id)
    JOIN quote_revisions v ON(v.tenant_id,v.quote_id,v.revision)=(d.tenant_id,d.quote_id,d.revision) JOIN tenants t ON t.id=z.tenant_id
    LEFT JOIN quote_reminders r ON(r.tenant_id,r.id)=(z.tenant_id,z.reminder_id)
    WHERE z.tenant_id=$1 AND z.id=$2 AND ($3::uuid IS NULL OR z.lease_token=$3) FOR UPDATE OF z`,
      [t, id, lease]
    )
  ).rows[0];
}
export async function drainQuoteDelivery(
  pool: Pool,
  t: string,
  options: { messenger?: QuoteMessenger } = {}
): Promise<boolean> {
  const lease = randomUUID();
  const claim = await transaction(pool, t, async (db) => {
    const candidate = (
      await db.query<{ id: string; stale: boolean; ambiguous_sms: boolean }>(
        `SELECT id,state='leased' AS stale,ambiguous_sms FROM quote_message_queue
    WHERE tenant_id=$1 AND ((state IN ('pending','retry') AND due_at<=${clock}) OR (state='leased' AND lease_until<=${clock}))
    ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [t]
      )
    ).rows[0];
    if (!candidate) return null;
    await db.query(
      `UPDATE quote_message_queue q SET state='leased',lease_token=$3,lease_until=${clock}+interval '2 minutes',
    first_attempt=coalesce(first_attempt,${clock}),attempts=least(8,attempts+1),ambiguous_sms=($4 AND d.channel='sms' AND coalesce(r.kind,'client')<>'internal')
    FROM quote_deliveries d LEFT JOIN quote_reminders r ON r.tenant_id=d.tenant_id AND r.delivery_id=d.id AND r.kind='internal' AND r.id=(SELECT reminder_id FROM quote_message_queue WHERE tenant_id=$1 AND id=$2)
    WHERE q.tenant_id=$1 AND q.id=$2 AND(d.tenant_id,d.id)=(q.tenant_id,q.delivery_id)`,
      [t, candidate.id, lease, process.env.FSM_QUOTE_MESSAGES_MODE === 'production']
    );
    return candidate;
  });
  if (!claim) return false;
  const prepared=await transaction(pool, t, async (db) => {
    const m = await readWork(db, t, claim.id, lease);
    if (!m) return false;
    if (
      claim.stale &&
      (claim.ambiguous_sms ||
        (process.env.FSM_QUOTE_MESSAGES_MODE === 'production' &&
          Date.now() - m.firstAttempt.getTime() >= 86400000))
    ) {
      await finish(db, t, m, 'uncertain', 'delivery_receipt_required');
      return true;
    }
    if (claim.stale && m.attempts >= 8) {
      await finish(db, t, m, 'failed', 'delivery_attempts_exhausted');
      return true;
    }
    if (!(await authority(db, t, m))) {
      await finish(db, t, m, 'suppressed', 'eligibility_changed');
      return true;
    }
    if (m.kind === 'internal') {
      const item = (
        await db.query<{ id: string }>('SELECT fsm.materialize_quote_reminder($1,$2) id', [m.id, lease])
      ).rows[0].id;
      await db.query('UPDATE quote_reminders SET scheduled_item_id=$3 WHERE tenant_id=$1 AND id=$2', [
        t,
        m.reminder,
        item
      ]);
      await finish(db, t, m, 'sent', null);
      return true;
    }
    if (m.channel==='sms' && m.reminder) {
      const due=await nextSmsWindow(db,t);
      if(due) {
        await db.query("UPDATE quote_message_queue SET state='retry',attempts=greatest(0,attempts-1),due_at=$3,ambiguous_sms=false,lease_token=NULL,lease_until=NULL WHERE tenant_id=$1 AND id=$2",[t,m.id,due]);
        return true;
      }
    }
    const link = await grant(db, t, m);
    const files = (
      await db.query<{ name: string; mime: string; bytes: Buffer }>(
        'SELECT name,mime_type mime,content bytes FROM quote_message_files WHERE tenant_id=$1 AND message_id=$2 ORDER BY id',
        [t, m.id]
      )
    ).rows;
    let replyTo: string|undefined;
    if(m.channel==='email' && !m.reverify) {
      const current=await liveNoticePolicy(db,t,m.memberId);
      if(current){const scoped=await staffQuoteContext(db,{actor:{tenantId:t,memberId:m.memberId},policy:current},m.quoteId);replyTo=await documentReplyRoute(db,t,m.memberId,m.clientId,scoped.target,'quote',m.id,m.term+' '+m.number);}
    }
    const message = {
      replyTo,
      tenantId: t,
      id: m.id,
      channel: m.channel,
      recipient: m.recipient,
      subject: (m.reminder ? 'Reminder · ' : '') + m.term + ' ' + m.number + ' from ' + m.company,
      body: m.reverify
        ? 'Verify your access to ' + m.term.toLowerCase() + ' ' + m.number + ' within 30 minutes.\n\n' + link
        : m.depositLink ? 'Open your approved quote to pay the deposit in Client Hub:\n\n' + link
        : (!m.reminder && m.customerMessage ? m.customerMessage + '\n\n' : '') + m.company +
          (m.reminder ? ' is following up on ' : ' sent you ') +
          m.term.toLowerCase() +
          ' ' +
          m.number +
          '.\n\nReview your ' +
          m.term.toLowerCase() +
          ' in Client Hub:\n' +
          link,
      files
    };
    if(message.channel==='sms'){
      const sms=await prepareSms(db,t,m.id,message.recipient,message.body);
      if(sms.address===undefined){await finish(db,t,m,'failed',sms.error);return true;}
      message.recipient=sms.address;
    }
    return await prepareDispatch(db,message,options.messenger);
  });
  if(typeof prepared!=='function') return prepared;
  const sent=await prepared(fn=>transaction(pool,t,fn));
  return transaction(pool,t,async db=>{
    const m=await readWork(db,t,claim.id,lease);
    if(!m) return true;
    if (sent.state === 'sent') await finish(db, t, m, 'sent', null, sent.providerRef);
    else
      await finish(
        db,
        t,
        m,
        sent.state === 'retryable' && m.attempts < 8
          ? 'retry'
          : sent.state === 'uncertain'
            ? 'uncertain'
            : 'failed',
        sent.code
      );
    return true;
  });
}

export async function drainQuoteReceipt(pool: Pool, t: string): Promise<boolean> {
  return transaction(pool, t, async (db) => {
    const receipt = (
      await db.query<{
        id: string;
        message_id: string;
        provider_ref: string;
        status: 'accepted' | 'delivered' | 'failed';
      }>(
        `SELECT id,message_id,provider_ref,status
   FROM quote_provider_receipts WHERE tenant_id=$1 AND processed_at IS NULL ORDER BY received_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [t]
      )
    ).rows[0];
    if (!receipt) return false;
    const m = await readWork(db, t, receipt.message_id, null);
    const queue = (
      await db.query<{ state: string; provider_ref: string | null; last_provider_status: string | null }>(
        'SELECT state,provider_ref,last_provider_status FROM quote_message_queue WHERE tenant_id=$1 AND id=$2',
        [t, receipt.message_id]
      )
    ).rows[0];
    if (
      m &&
      (!queue.provider_ref || queue.provider_ref === receipt.provider_ref) &&
      queue.last_provider_status !== 'failed' &&
      !(queue.last_provider_status === 'delivered')
    ) {
      if (receipt.status === 'failed')
        await finish(db, t, m, 'failed', 'provider_delivery_failed', receipt.provider_ref);
      else if (queue.state !== 'sent' && queue.state !== 'suppressed' && (await authority(db, t, m))) {
        // A provider can accept an SMS even when its HTTP response never reaches us.
        // Recreate its exact one-use capability and reconcile the accepted send once.
        await grant(db, t, m);
        await finish(db, t, m, 'sent', null, receipt.provider_ref);
      }
      await db.query('UPDATE quote_message_queue SET last_provider_status=$3 WHERE tenant_id=$1 AND id=$2', [
        t,
        m.id,
        receipt.status
      ]);
    }
    await db.query(`UPDATE quote_provider_receipts SET processed_at=${clock} WHERE tenant_id=$1 AND id=$2`, [
      t,
      receipt.id
    ]);
    return true;
  });
}
export async function drainSimQuoteCallback(
  pool: Pool,
  t: string,
  origin = process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:' + (process.env.FSM_PORT ?? '4000')
): Promise<boolean> {
  if (process.env.NODE_ENV === 'production' || process.env.FSM_QUOTE_MESSAGES_MODE === 'production')
    return false;
  const host = new URL(origin);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host.hostname))
    throw new Error('Simulator callbacks require a loopback API origin');
  return transaction(pool, t, async (db) => {
    const r = (
      await db.query<{ id: string }>(
        `SELECT id FROM quote_sim_callbacks WHERE tenant_id=$1 AND acknowledged_at IS NULL AND attempts<8 AND due_at<=${clock}
   ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [t]
      )
    ).rows[0];
    if (!r) return false;
    const secret = (
      await db.query<{ secret: Buffer }>('SELECT secret FROM fsm_hub_mail.quote_link_key WHERE singleton')
    ).rows[0].secret;
    const sig = createHmac('sha256', secret)
      .update('callback/' + t + '/' + r.id + '/delivered')
      .digest('hex');
    let received = false;
    try {
      const res = await fetch(new URL('/webhooks/quotes/simulator/' + t + '/' + r.id, host.origin), {
        method: 'POST',
        headers: { 'x-fsm-simulator-signature': sig },
        signal: AbortSignal.timeout(5000),
        redirect: 'error'
      });
      received = res.status === 204;
    } catch {
      /* The same callback id is retried on the durable schedule. */
    }
    await db.query(
      `UPDATE quote_sim_callbacks SET attempts=attempts+1,acknowledged_at=CASE WHEN $3 THEN ${clock} END,due_at=${clock}+make_interval(secs=>5*(2^attempts)::int)
   WHERE tenant_id=$1 AND id=$2`,
      [t, r.id, received]
    );
    return true;
  });
}
