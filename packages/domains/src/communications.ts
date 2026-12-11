import { clientPolicyTarget,normalizePhoneE164 } from './crm.ts';
import { classifySmsConsentReply } from './sms-opt-out.ts';
import { bindTextImages } from './message-images.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, grantedScope, type TrustedPolicyContext, type Target } from '../../policy/src/index.ts';
import {
  agentPolicy,
  appendTurn,
  configuration,
  conv,
  fail,
  phone,
  reveal,
  seal,
  type Binding
} from './receptionist-core.ts';
import { telephonyMode } from '../../connectors/src/telephony.ts';
export async function smsConsent(db: PoolClient, t: string, n: string, replyNumber?: string) {
  const r = (
    await db.query<{ allowed: boolean; stopped: boolean }>(
      `SELECT EXISTS(SELECT FROM contact_methods m JOIN contacts c ON(c.tenant_id,c.id)=(m.tenant_id,m.contact_id) WHERE m.tenant_id=$1 AND m.kind='phone' AND fsm.contact_phone(m.normalized_value,(SELECT country FROM tenants WHERE id=$1))=fsm.contact_phone($2,(SELECT country FROM tenants WHERE id=$1)) AND c.communication_preferences->>'smsAllowed'='true') OR ($3::uuid IS NOT NULL AND EXISTS(SELECT FROM communication_threads th JOIN communication_messages im ON(im.tenant_id,im.thread_id)=(th.tenant_id,th.id) WHERE th.tenant_id=$1 AND th.remote_address=$2 AND th.local_number_id=$3 AND im.direction='inbound' AND im.source IN ('manual','receptionist') AND im.sent_at>now()-interval '24 hours') AND NOT EXISTS(SELECT FROM contact_methods cm JOIN contacts opt ON(opt.tenant_id,opt.id)=(cm.tenant_id,cm.contact_id) WHERE cm.tenant_id=$1 AND cm.kind='phone' AND fsm.contact_phone(cm.normalized_value,(SELECT country FROM tenants WHERE id=$1))=fsm.contact_phone($2,(SELECT country FROM tenants WHERE id=$1)) AND opt.communication_preferences->>'smsAllowed'='false')) allowed,EXISTS(SELECT FROM channel_suppressions WHERE tenant_id=$1 AND fsm.contact_phone(address,(SELECT country FROM tenants WHERE id=$1))=fsm.contact_phone($2,(SELECT country FROM tenants WHERE id=$1)) AND channel='sms' AND scope='all' AND resumed_at IS NULL) stopped`,
      [t, n, replyNumber ?? null]
    )
  ).rows[0];
  return { purposeAllowed: r.allowed, optedOut: r.stopped, verifiedSender: true };
}
export async function consentForThread(
  db: PoolClient,
  t: string,
  address: string,
  line: string,
  client?: string | null
) {
  const live = await smsConsent(db, t, address, line);
  if (!client) return live;
  const consent = await db.query(
    `SELECT FROM contacts c JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id)
    WHERE c.tenant_id=$1 AND c.client_id=$2 AND m.kind='phone' AND fsm.contact_phone(m.normalized_value,(SELECT country FROM tenants WHERE id=$1))=fsm.contact_phone($3,(SELECT country FROM tenants WHERE id=$1))
    AND (c.communication_preferences->>'smsAllowed'='true' OR (c.communication_preferences->>'smsAllowed' IS DISTINCT FROM 'false' AND EXISTS(SELECT FROM communication_threads th JOIN communication_messages im ON(im.tenant_id,im.thread_id)=(th.tenant_id,th.id) WHERE th.tenant_id=$1 AND th.local_number_id=$4 AND th.remote_address=$3 AND im.direction='inbound' AND im.sent_at>now()-interval '24 hours')))`,
    [t, client, address, line]
  );
  return { ...live, purposeAllowed: live.purposeAllowed && !!consent.rowCount };
}
export async function message(
  db: PoolClient,
  t: string,
  i: {
    number: string;
    remote: string;
    client?: string | null;
    staff?: string;
    source: 'manual' | 'receptionist' | 'transactional';
    direction: 'inbound' | 'outbound';
    body: string;
    mediaOnly?: boolean;
    key: string;
    providerId?: string;
    visitId?: string;
    alertMemberId?: string;
  }
) {
  if (i.direction==='outbound' && !/^\+[1-9]\d{6,14}$/.test(i.remote)) {
    i={...i,remote:normalizePhoneE164(i.remote,(await db.query('SELECT country FROM tenants WHERE id=$1',[t])).rows[0]?.country)};
  }
  if ([...i.body].length > 1600 || (!i.body.trim() && !i.mediaOnly))
    fail('INVALID_INPUT', 'SMS supports 1 to 1,600 characters.');
  const prior = (
    await db.query<{ id: string; thread_id: string }>(
      'SELECT id,thread_id FROM communication_messages WHERE tenant_id=$1 AND command_key=$2',
      [t, i.key]
    )
  ).rows[0];
  if (prior) {
    const previous = (
      await db.query(
        'SELECT m.body_ciphertext,m.staff_id,m.alert_member_id,m.direction,th.remote_address,th.local_number_id FROM communication_messages m JOIN communication_threads th ON(th.tenant_id,th.id)=(m.tenant_id,m.thread_id) WHERE m.tenant_id=$1 AND m.id=$2',
        [t, prior.id]
      )
    ).rows[0];
    if (
      previous.staff_id !== (i.staff ?? null) ||
      previous.alert_member_id !== (i.alertMemberId ?? null) ||
      previous.direction !== i.direction ||
      previous.remote_address !== i.remote ||
      previous.local_number_id !== i.number ||
      (await reveal(db, t, prior.id, previous.body_ciphertext)) !== i.body
    )
      fail('CONFLICT', 'Message ID already used.');
    return { id: prior.id, threadId: prior.thread_id };
  }
  const thread = (
    await db.query<{ id: string }>(
      `INSERT INTO communication_threads(tenant_id,remote_address,local_number_id,client_id,unread) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,local_number_id,remote_address) DO UPDATE SET latest_activity_at=now(),client_id=CASE WHEN communication_threads.removed AND NOT $6 THEN excluded.client_id ELSE communication_threads.client_id END,unread=communication_threads.unread OR excluded.unread,archived_at=NULL,removed=CASE WHEN $6 THEN communication_threads.removed ELSE false END RETURNING id`,
      [t, i.remote, i.number, i.client ?? null, i.direction === 'inbound', !!i.alertMemberId]
    )
  ).rows[0];
  const id = randomUUID(),
    provider = telephonyMode() === 'simulator' ? 'simulated_twilio' : 'twilio';
  await db.query(
    `INSERT INTO communication_messages(tenant_id,id,thread_id,staff_id,source,channel,direction,body_ciphertext,sms_chars,command_key,provider,provider_message_id,visit_id,sent_at,body_key_version,alert_member_id,sent_for_client) VALUES($1,$2,$3,$4,$5,'sms',$6,$7,$8,$9,$10,$11,$12,CASE WHEN $6='inbound' THEN now() END,1,$13,$14)`,
    [
      t,
      id,
      thread.id,
      i.staff ?? null,
      i.source,
      i.direction,
      await seal(db, t, id, i.body),
      [...i.body].length,
      i.key,
      provider,
      i.providerId ?? null,
      i.visitId ?? null,
      i.alertMemberId ?? null,
      i.direction === 'outbound' && i.source === 'manual' ? (i.client ?? null) : null
    ]
  );
  if (i.direction === 'outbound') {
    await db.query(
      'INSERT INTO comms_sms_queue(tenant_id,message_id,local_number,remote_address) VALUES($1,$2,$3,$4)',
      [t, id, i.number, i.remote]
    );
    await db.query(
      "INSERT INTO message_recipients(tenant_id,message_id,address,kind,channel_consent_at) VALUES($1,$2,$3,'to',now())",
      [t, id, i.remote]
    );
    await db.query(
      "INSERT INTO message_delivery_events(tenant_id,message_id,event_type,provider_event_key,occurred_at) VALUES($1,$2,'queued',$3,now())",
      [t, id, 'queued:' + id]
    );
  }
  return { id, threadId: thread.id };
}
export async function finishCall(db: PoolClient, t: string, sid: string) {
  const row = (
    await db.query<{ id: string }>(
      "SELECT id FROM receptionist_conversations WHERE tenant_id=$1 AND channel='voice' AND provider_session_id=$2",
      [t, sid]
    )
  ).rows[0];
  if (!row) return false;
  const c = await conv(db, t, row.id);
  if (!['offered', 'engaged'].includes(c.state)) return false;
  if (c.state === 'offered' && !c.is_test) {
    const consent = await smsConsent(db, t, c.remote_address);
    const settings = await configuration(db, t);
    let disposition: 'reserved' | 'suppressed' | 'throttled' = 'suppressed';
    if (settings.recovery_enabled && consent.purposeAllowed && !consent.optedOut) {
      await agentPolicy(db, t, c.id, 'AP-078', c.state, consent);
      const recent = await db.query(
        "SELECT FROM missed_call_recoveries WHERE tenant_id=$1 AND e164=$2 AND disposition IN ('reserved','sent') AND reserved_at>now()-interval '24 hours'",
        [t, c.remote_address]
      );
      disposition = recent.rowCount ? 'throttled' : 'reserved';
    }
    const msg =
      disposition === 'reserved'
        ? await message(db, t, {
            number: c.number_id,
            remote: c.remote_address,
            client: c.client_id,
            source: 'receptionist',
            direction: 'outbound',
            body: 'We missed your call. Reply here if you would like help from our team. Reply STOP to opt out.',
            key: 'missed:' + c.id
          })
        : null;
    await db.query(
      'INSERT INTO missed_call_recoveries(tenant_id,conversation_id,e164,reserved_at,message_id,disposition) VALUES($1,$2,$3,now(),$4,$5) ON CONFLICT DO NOTHING',
      [t, c.id, c.remote_address, msg?.id, disposition]
    );
  }
  await db.query(
    'UPDATE receptionist_conversations SET state=$3,outcome=coalesce(outcome,$4),ended_at=now(),stream_hash=NULL WHERE tenant_id=$1 AND id=$2',
    [
      t,
      c.id,
      c.state === 'offered' ? 'disconnected' : 'completed',
      c.state === 'offered' ? 'missed' : c.booking_visit_id ? 'booked' : 'answered'
    ]
  );
  await appendTurn(
    db,
    t,
    c.id,
    'ended',
    'tool',
    c.state === 'offered' ? 'Call ended before engagement.' : 'Conversation completed.'
  );
  return true;
}
export async function inboundStop(
  db: PoolClient,
  t: string,
  to: string,
  from: string,
  sid: string,
  body: string
) {
  const n = (
    await db.query<{ id: string }>(
      "SELECT id FROM phone_numbers WHERE tenant_id=$1 AND e164=$2 AND registration_state='verified'",
      [t, phone(to)]
    )
  ).rows[0];
  if (!n) fail('NOT_FOUND', 'Unknown recipient.');
  const addr = phone(from);
  const consent = classifySmsConsentReply(body);
  if (consent === 'none') return false;
  if (consent === 'opt_in')
    await db.query(
      "UPDATE channel_suppressions SET resumed_at=now() WHERE tenant_id=$1 AND fsm.contact_phone(address,(SELECT country FROM tenants WHERE id=$1))=fsm.contact_phone($2,(SELECT country FROM tenants WHERE id=$1)) AND channel='sms' AND scope='all' AND resumed_at IS NULL",
      [t, addr]
    );
  else
    await db.query(
      "INSERT INTO channel_suppressions(tenant_id,address,channel,scope,suppressed_at,reason) VALUES($1,$2,'sms','all',now(),'STOP') ON CONFLICT (tenant_id,address,channel,scope) WHERE resumed_at IS NULL DO NOTHING",
      [t, addr]
    );
  await message(db, t, {
    number: n.id,
    remote: addr,
    source: 'transactional',
    direction: 'inbound',
    body,
    key: 'inbound:' + sid,
    providerId: sid
  });
  return true;
}
export async function deliverStatus(db: PoolClient, t: string, id: string, sid: string, status: string) {
  const r = (
    await db.query(
      'SELECT state,provider_sid FROM comms_sms_queue WHERE tenant_id=$1 AND message_id=$2 FOR NO KEY UPDATE',
      [t, id]
    )
  ).rows[0];
  if (
    !r ||
    ['queued', 'suppressed'].includes(r.state) ||
    (r.provider_sid && r.provider_sid !== sid) ||
    !/^SM[0-9a-f]{32}$/i.test(sid)
  )
    fail('FORBIDDEN', 'Unexpected delivery callback.');
  const state = ['delivered', 'read'].includes(status)
    ? 'delivered'
    : ['failed', 'undelivered'].includes(status)
      ? 'failed'
      : 'accepted';
  await db.query(
    "UPDATE comms_sms_queue SET provider_sid=$3,state=CASE WHEN state IN ('delivered','failed') THEN state ELSE $4 END WHERE tenant_id=$1 AND message_id=$2",
    [t, id, sid, state]
  );
  await db.query(
    'UPDATE communication_messages SET sent_at=coalesce(sent_at,now()) WHERE tenant_id=$1 AND id=$2',
    [t, id]
  );
  await db.query(
    'INSERT INTO message_delivery_events(tenant_id,message_id,event_type,provider_event_key,occurred_at) VALUES($1,$2,$3,$4,now()) ON CONFLICT DO NOTHING',
    [t, id, state === 'accepted' ? 'sent' : state, sid + ':' + state]
  );
  await db.query(
    "UPDATE missed_call_recoveries SET disposition=$3 WHERE tenant_id=$1 AND message_id=$2 AND disposition='reserved'",
    [t, id, state === 'failed' ? 'failed' : 'sent']
  );
}
export async function humanNumber(db: PoolClient, t: string, id?: string) {
  return (
    await db.query<{ id: string; e164: string }>(
      "SELECT id,e164 FROM phone_numbers WHERE tenant_id=$1 AND registration_state='verified' AND provisioned_for IN ('human','both') AND ($2::uuid IS NULL OR id=$2) ORDER BY id LIMIT 1",
      [t, id ?? null]
    )
  ).rows[0];
}
export function permission(
  p: TrustedPolicyContext,
  feature: string,
  kind: 'read' | 'write',
  target: Target,
  evidence: TrustedPolicyContext['evidence'] = {}
) {
  const r = authorize(
    { ...p, evidence: { ...p.evidence, ...evidence } },
    { featureId: feature, surface: 'api', operation: kind, target }
  );
  if (!r.allowed) fail('FORBIDDEN', 'You do not have access to this operation.');
  return r;
}
export async function threadTarget(db: PoolClient, p: TrustedPolicyContext, id: string) {
  const t = p.account.id;
  const r = (
    await db.query<{
      id: string;
      remote_address: string;
      client_id: string | null;
      local_number_id: string;
      owner: string;
      assigned: boolean;
    }>(
      `SELECT th.id,th.remote_address,th.client_id,th.local_number_id,cl.created_by owner,EXISTS(SELECT FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) JOIN schedule_assignments a ON(a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id) WHERE j.tenant_id=th.tenant_id AND j.client_id=th.client_id AND a.member_id=$3) assigned FROM communication_threads th LEFT JOIN clients cl ON(cl.tenant_id,cl.id)=(th.tenant_id,th.client_id) WHERE th.tenant_id=$1 AND th.id=$2 AND NOT th.removed`,
      [t, id, p.principal.id]
    )
  ).rows[0];
  if (!r) fail('NOT_FOUND', 'Conversation unavailable.');
  const facts = r.client_id ? await clientPolicyTarget(db, { tenantId: t }, r.client_id) : {};
  const target = { tenantId: t, id, ...facts };
  if (r.client_id) permission(p, 'OPS001', 'read', { ...target, id: r.client_id });
  return { r, target };
}
export async function staffThreads(
  db: PoolClient,
  p: TrustedPolicyContext,
  q: {
    search?: string;
    unread?: boolean;
    after?: string;
    limit?: number;
    archived?: boolean;
    smsOnly?: boolean;
  },
  human: boolean,
) {
  const t = p.account.id,
    hn = await humanNumber(db, t),
    id = human ? 'AP-100' : 'CC-017';
  permission(p, id, 'read', { tenantId: t, id: t, collection: true }, { humanBoundNumber: !!hn });
  const limit = Math.min(100, Math.max(1, q.limit ?? 25));
  const allowed: { id: string; name: string | null; remote: string; unread: boolean; archived: boolean }[] =
    [];
  let cursor: string | null = q.after ?? null;
  const batchSize = Math.max(32, limit);
  while (allowed.length < limit) {
    const rows = (
      await db.query<{ id: string; name: string | null; remote: string; unread: boolean; archived: boolean }>(
        `SELECT th.id,cl.display_name name,th.remote_address remote,th.unread,th.archived_at IS NOT NULL archived FROM communication_threads th LEFT JOIN clients cl ON(cl.tenant_id,cl.id)=(th.tenant_id,th.client_id) WHERE th.tenant_id=$1 AND NOT th.removed AND (NOT $9::boolean OR EXISTS(SELECT FROM communication_messages sms WHERE sms.tenant_id=th.tenant_id AND sms.thread_id=th.id AND sms.channel IN ('sms','mms') AND sms.direction='inbound' AND sms.alert_member_id IS NULL AND sms.recorded_at>th.hidden_through)) AND ($2::text IS NULL OR position(lower($2) in lower(coalesce(cl.display_name,'')||' '||th.remote_address))>0) AND ($3::boolean IS NULL OR th.unread=$3) AND (th.archived_at IS NOT NULL)=$4 AND ($5::uuid IS NULL OR (th.latest_activity_at,th.id)<(SELECT latest_activity_at,id FROM communication_threads WHERE tenant_id=$1 AND id=$5)) AND ($6::uuid IS NULL OR EXISTS(SELECT FROM phone_numbers pn WHERE pn.tenant_id=th.tenant_id AND pn.id=th.local_number_id AND pn.registration_state='verified' AND pn.provisioned_for IN('human','both'))) AND (EXISTS(SELECT FROM communication_messages m WHERE m.tenant_id=th.tenant_id AND m.thread_id=th.id AND m.alert_member_id IS NULL AND m.recorded_at>th.hidden_through AND ($7 OR m.direction='outbound')) OR ($7 AND NOT EXISTS(SELECT FROM communication_messages m WHERE m.tenant_id=th.tenant_id AND m.thread_id=th.id AND m.recorded_at>th.hidden_through))) ORDER BY th.latest_activity_at DESC,th.id DESC LIMIT $8`,
        [
          t,
          q.search ?? null,
          q.unread ?? null,
          q.archived ?? false,
          cursor,
          human ? (hn?.id ?? null) : null,
          human,
          batchSize,
          !!q.smsOnly,
        ],
      )
    ).rows;
    for (const row of rows) {
      try {
        const { target } = await threadTarget(db, p, row.id);
        permission(p, id, 'read', target, { humanBoundNumber: !!hn });
        allowed.push(row);
      } catch (e) {
        if (!(e instanceof Error && (e as { code?: string }).code === 'FORBIDDEN')) throw e;
      }
      if (allowed.length === limit) return allowed;
    }
    if (rows.length < batchSize) break;
    cursor = rows[rows.length - 1].id;
  }
  return allowed;
}
export async function staffMessages(
  db: PoolClient,
  p: TrustedPolicyContext,
  id: string,
  human: boolean,
  page: { before?: string; limit?: number; onlyId?: string } = {}
) {
  const { r, target } = await threadTarget(db, p, id),
    hn = await humanNumber(db, p.account.id, r.local_number_id);
  permission(p, human ? 'AP-103' : 'CC-017', 'read', target, {
    humanBoundNumber: !!hn && r.local_number_id === hn.id
  });
  const rows = (
    await db.query(
      `SELECT m.id,m.staff_id AS "staffId",mem.display_name author,m.inbound_issue,m.body_ciphertext,m.direction,m.channel,m.source,m.invoice_id,m.quote_id,coalesce(m.job_id,CASE WHEN $7 AND $10 THEN visit.job_id END) job_id,m.body_key_version,m.recorded_at,m.sent_at,(SELECT e.event_type FROM message_delivery_events e WHERE(e.tenant_id,e.message_id)=(m.tenant_id,m.id) ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1) event,(SELECT count(*)::int FROM message_delivery_events e WHERE(e.tenant_id,e.message_id)=(m.tenant_id,m.id) AND e.event_type='opened') opens,(SELECT max(e.occurred_at) FROM message_delivery_events e WHERE(e.tenant_id,e.message_id)=(m.tenant_id,m.id) AND e.event_type='opened') latest_open,(SELECT max(e.occurred_at) FROM message_delivery_events e WHERE(e.tenant_id,e.message_id)=(m.tenant_id,m.id) AND e.event_type='bounced') bounced,ARRAY(SELECT mm.asset_id FROM message_media mm WHERE mm.tenant_id=m.tenant_id AND mm.message_id=m.id ORDER BY mm.position) AS images FROM communication_messages m LEFT JOIN visits visit ON(visit.tenant_id,visit.id)=(m.tenant_id,m.visit_id) LEFT JOIN members mem ON(mem.tenant_id,mem.id)=(m.tenant_id,m.staff_id) WHERE m.tenant_id=$1 AND m.thread_id=$2 AND m.alert_member_id IS NULL AND m.recorded_at>(SELECT hidden_through FROM communication_threads WHERE tenant_id=$1 AND id=$2) AND ($9::uuid IS NULL OR m.id=$9) AND ($3 OR direction='outbound') AND (m.invoice_id IS NULL OR $6) AND (m.job_id IS NULL OR $7) AND (m.quote_id IS NULL OR $8) AND ($4::uuid IS NULL OR (m.recorded_at,m.id)<(SELECT recorded_at,id FROM communication_messages WHERE tenant_id=$1 AND thread_id=$2 AND id=$4 AND alert_member_id IS NULL)) ORDER BY m.recorded_at DESC,m.id DESC LIMIT $5`,
      [
        p.account.id,
        id,
        human,
        page.before ?? null,
        Math.max(1, Math.min(page.limit ?? 500, 500)),
        grantedScope(p.grants, 'invoices', 'read') === 'all',
        grantedScope(p.grants, 'jobs', 'read') === 'all',
        grantedScope(p.grants, 'quotes', 'read') === 'all',
        page.onlyId ?? null,
        grantedScope(p.grants, 'schedule', 'read') === 'all'
      ]
    )
  ).rows;
  const result = [];
  for (const m of rows.reverse()) {
    const body = (
      m.body_key_version === 1
        ? await reveal(db, p.account.id, m.id, m.body_ciphertext)
        : 'The message body is archived.'
    ).replace(/https?:\/\/\S*(?:#verify=|[?&](?:token|receipt)=)\S+/gi, '[private client link]');
    result.push({
      id: m.id,
      staffId: m.staffId,
      author: m.author,
      body,
      inboundIssue: m.inbound_issue,
      images: m.images,
      direction: m.direction,
      channel: m.channel,
      source: m.source,
      at: (m.sent_at ?? m.recorded_at).toISOString(),
      delivery: m.event ?? (m.sent_at ? 'sent' : null),
      openCount: m.opens,
      lastOpenedAt: m.latest_open?.toISOString() ?? null,
      bouncedAt: m.bounced?.toISOString() ?? null,
      work: [
        ...(m.job_id ? [{ kind: 'job', path: '/jobs/' + m.job_id }] : []),
        ...(m.quote_id ? [{ kind: 'quote', path: '/quotes/' + m.quote_id }] : []),
        ...(m.invoice_id ? [{ kind: 'invoice', path: '/billing?invoice=' + m.invoice_id }] : [])
      ].map((link) => ({
        ...link,
        href: process.env.FSM_WEB_ORIGIN ? new URL(link.path, process.env.FSM_WEB_ORIGIN).href : null
      }))
    });
  }
  return result;
}
export async function sendStaff(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { threadId: string; commandId: string; body: string; mediaIds?: string[] }
) {
  const { r, target } = await threadTarget(db, p, i.threadId);
  const n = await humanNumber(db, p.account.id, r.local_number_id),
    consent = await consentForThread(db, p.account.id, r.remote_address, r.local_number_id, r.client_id);
  permission(p, 'AP-099', 'write', target, {
    humanBoundNumber: n?.id === r.local_number_id,
    communication: consent
  });
  if (i.mediaIds?.length)
    permission(p, 'AP-102', 'write', target, {
      humanBoundNumber: n?.id === r.local_number_id,
      communication: consent
    });
  const sent = await message(db, p.account.id, {
    number: n!.id,
    remote: r.remote_address,
    client: r.client_id,
    staff: p.principal.id,
    source: 'manual',
    direction: 'outbound',
    body: i.body,
    mediaOnly: !!i.mediaIds?.length,
    key: 'staff:' + i.commandId
  });
  await bindTextImages(db, p.account.id, i.threadId, sent.id, p.principal.id, i.mediaIds ?? []);
  return sent;
}

export async function startCustomerThread(
  db: PoolClient,
  p: TrustedPolicyContext,
  clientId: string,
  contactId: string
) {
  const t = p.account.id,
    facts = await clientPolicyTarget(db, { tenantId: t }, clientId),
    target = { tenantId: t, id: clientId, ...facts };
  permission(p, 'OPS001', 'read', target);
  const line = await humanNumber(db, t);
  const method = (
    await db.query<{ phone: string }>(
      "SELECT m.normalized_value phone FROM contacts c JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id) WHERE c.tenant_id=$1 AND c.client_id=$2 AND c.id=$3 AND m.kind='phone' ORDER BY m.is_primary DESC,m.id LIMIT 1",
      [t, clientId, contactId]
    )
  ).rows[0];
  if (!method) fail('NOT_FOUND', 'A telephone contact is required.');
  method.phone=normalizePhoneE164(method.phone,p.account.country);
  permission(p, 'AP-099', 'write', target, {
    humanBoundNumber: !!line,
    communication: await smsConsent(db, t, method.phone, line?.id)
  });
  const r = (
    await db.query(
      'INSERT INTO communication_threads(tenant_id,remote_address,local_number_id,client_id,unread) VALUES($1,$2,$3,$4,false) ON CONFLICT(tenant_id,local_number_id,remote_address) DO UPDATE SET client_id=CASE WHEN communication_threads.removed THEN excluded.client_id ELSE coalesce(communication_threads.client_id,excluded.client_id) END,removed=false,archived_at=NULL RETURNING id,client_id',
      [t, method.phone, line!.id, clientId]
    )
  ).rows[0];
  if (r.client_id !== clientId) fail('CONFLICT', 'The phone number already belongs to another conversation.');
  return r.id;
}
