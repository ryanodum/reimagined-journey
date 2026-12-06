import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import {
  access,
  bad,
  command,
  conflict,
  id,
  lost,
  note,
  tenantTarget,
  type WorkContext,
} from './workforce-access.ts';
import { browserVoiceToken, dialVoip, voicemailTranscript } from '../../connectors/src/voip.ts';
import { telephonyMode } from '../../connectors/src/telephony.ts';

function guard(c: WorkContext, op: 'read' | 'edit' | 'configure') {
  access(
    c,
    'OPS001',
    tenantTarget(c),
    op === 'read' ? 'read' : 'write',
    { read: 'readVoip', edit: 'editVoip', configure: 'configureVoip' }[op],
  );
  return c.actor.tenantId;
}
function phone(value: string) {
  if (!/^\+[1-9]\d{6,14}$/.test(value)) return bad('Enter a phone number in E.164 format.');
  return value;
}
export async function listRingGroups(db: PoolClient, c: WorkContext) {
  const t = guard(c, 'read');
  return (
    await db.query(
      `SELECT g.*,ARRAY(SELECT member_id FROM voip_ring_group_members m WHERE(m.tenant_id,m.ring_group_id)=(g.tenant_id,g.id)
     AND active ORDER BY position,id) members FROM voip_ring_groups g WHERE tenant_id=$1 ORDER BY name`,
      [t],
    )
  ).rows;
}
export async function saveRingGroup(
  db: PoolClient,
  c: WorkContext,
  i: {
    id?: string;
    name: string;
    strategy?: string;
    ringTimeoutSeconds?: number;
    fallbackAction?: string;
    fallbackTarget?: string;
    memberIds: string[];
    phoneNumberId?: string;
    active?: boolean;
  },
) {
  const t = guard(c, 'configure'),
    key = i.id ? id(i.id) : randomUUID();
  if (
    !i.name?.trim() ||
    !i.memberIds?.length ||
    i.memberIds.length > 10 ||
    new Set(i.memberIds).size !== i.memberIds.length
  )
    return bad('Choose a name and one to ten distinct members.');
  if (i.fallbackAction === 'forward') phone(i.fallbackTarget ?? '');
  const members = await db.query(
    "SELECT id FROM members WHERE tenant_id=$1 AND id=ANY($2) AND state='active'",
    [t, i.memberIds.map(id)],
  );
  if (members.rowCount !== i.memberIds.length) return bad('Choose active members.');
  await db.query(
    `INSERT INTO voip_ring_groups(tenant_id,id,name,strategy,ring_timeout_seconds,fallback_action,fallback_target,active)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,id) DO UPDATE SET name=excluded.name,strategy=excluded.strategy,
    ring_timeout_seconds=excluded.ring_timeout_seconds,fallback_action=excluded.fallback_action,fallback_target=excluded.fallback_target,active=excluded.active,updated_at=now()`,
    [
      t,
      key,
      i.name.trim(),
      i.strategy ?? 'simultaneous',
      i.ringTimeoutSeconds ?? 25,
      i.fallbackAction ?? 'voicemail',
      i.fallbackTarget,
      i.active ?? true,
    ],
  );
  await db.query('DELETE FROM voip_ring_group_members WHERE tenant_id=$1 AND ring_group_id=$2', [t, key]);
  await db.query(
    'INSERT INTO voip_ring_group_members(tenant_id,ring_group_id,member_id,position) SELECT $1,$2,m,p FROM unnest($3::uuid[]) WITH ORDINALITY v(m,p)',
    [t, key, i.memberIds],
  );
  if (
    i.phoneNumberId &&
    !(
      await db.query(
        "UPDATE phone_numbers SET inbound_target='ring_group',ring_group_id=$3 WHERE tenant_id=$1 AND id=$2 AND registration_state='verified'",
        [t, id(i.phoneNumberId), key],
      )
    ).rowCount
  )
    return lost('Verified phone number unavailable.');
  return { id: key };
}
export async function listCallTrackingSources(db: PoolClient, c: WorkContext) {
  return (
    await db.query('SELECT * FROM call_tracking_sources WHERE tenant_id=$1 ORDER BY name', [guard(c, 'read')])
  ).rows;
}
export async function saveCallTrackingSource(
  db: PoolClient,
  c: WorkContext,
  i: {
    phoneNumberId: string;
    name: string;
    leadSource?: string;
    utmSource?: string;
    utmMedium?: string;
    utmCampaign?: string;
    active?: boolean;
  },
) {
  if (!i.name?.trim()) return bad('Enter a tracking source name.');
  return (
    await db.query(
      `INSERT INTO call_tracking_sources(tenant_id,phone_number_id,name,lead_source,utm_source,utm_medium,utm_campaign,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT(tenant_id,phone_number_id) DO UPDATE SET name=excluded.name,lead_source=excluded.lead_source,utm_source=excluded.utm_source,
    utm_medium=excluded.utm_medium,utm_campaign=excluded.utm_campaign,active=excluded.active RETURNING id`,
      [
        guard(c, 'configure'),
        id(i.phoneNumberId),
        i.name.trim(),
        i.leadSource,
        i.utmSource,
        i.utmMedium,
        i.utmCampaign,
        i.active ?? true,
      ],
    )
  ).rows[0];
}
async function identify(db: PoolClient, t: string, address: string) {
  const matches = (
    await db.query(
      `SELECT ct.id contact_id,ct.client_id,ct.display_name FROM contact_methods m JOIN contacts ct ON(ct.tenant_id,ct.id)=(m.tenant_id,m.contact_id)
    JOIN clients cl ON(cl.tenant_id,cl.id)=(ct.tenant_id,ct.client_id) WHERE m.tenant_id=$1 AND m.kind='phone' AND m.normalized_value=$2 AND cl.merged_into IS NULL
    ORDER BY m.is_primary DESC,ct.id`,
      [t, phone(address)],
    )
  ).rows;
  return new Set(matches.map((m) => m.client_id)).size === 1 ? matches[0] : undefined;
}
type Inbound = { providerCallSid: string; fromE164: string; toE164: string };
export async function logInbound(db: PoolClient, t: string, i: Inbound) {
  const target = (
    await db.query(
      `SELECT p.id,p.ring_group_id,s.id source FROM phone_numbers p LEFT JOIN call_tracking_sources s ON(s.tenant_id,s.phone_number_id)=(p.tenant_id,p.id) AND s.active
    WHERE p.tenant_id=$1 AND e164=$2 AND registration_state='verified' AND inbound_target<>'disabled'`,
      [t, phone(i.toE164)],
    )
  ).rows[0];
  if (!target || !i.providerCallSid?.trim()) return lost('Inbound number unavailable.');
  const contact = await identify(db, t, i.fromE164);
  const r = (
    await db.query(
      `INSERT INTO voip_calls(tenant_id,phone_number_id,ring_group_id,call_tracking_source_id,provider_call_sid,direction,from_e164,to_e164,state,client_id,contact_id)
    VALUES($1,$2,$3,$4,$5,'inbound',$6,$7,'ringing',$8,$9) ON CONFLICT(tenant_id,provider_call_sid) DO NOTHING RETURNING id`,
      [
        t,
        target.id,
        target.ring_group_id,
        target.source,
        i.providerCallSid,
        i.fromE164,
        i.toE164,
        contact?.client_id,
        contact?.contact_id,
      ],
    )
  ).rows[0];
  return (
    r ??
    (
      await db.query(
        "SELECT id FROM voip_calls WHERE tenant_id=$1 AND provider_call_sid=$2 AND direction='inbound' AND from_e164=$3 AND to_e164=$4",
        [t, i.providerCallSid, i.fromE164, i.toE164],
      )
    ).rows[0] ??
    conflict('Call identity mismatch.')
  );
}
export async function receiveInboundVoipCall(db: PoolClient, c: WorkContext, i: Inbound) {
  const t = guard(c, 'edit');
  if (telephonyMode() !== 'simulator') return bad('Local call simulation is disabled.');
  const call = await logInbound(db, t, i);
  return callerIdScreenPop(db, c, { callId: call.id });
}
export async function placeOutboundVoipCall(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; phoneNumberId: string; toE164: string },
) {
  const t = guard(c, 'edit');
  return command(db, c, 'voip.outbound', i, async () => {
    const from = (
      await db.query(
        "SELECT e164 FROM phone_numbers WHERE tenant_id=$1 AND id=$2 AND registration_state='verified'",
        [t, id(i.phoneNumberId)],
      )
    ).rows[0];
    if (!from) return lost('Verified phone number unavailable.');
    const who = await identify(db, t, i.toE164);
    const sid = await dialVoip(t, i.commandId, from.e164, i.toE164, c.actor.memberId);
    return (
      await db.query(
        `INSERT INTO voip_calls(tenant_id,phone_number_id,provider_call_sid,direction,from_e164,to_e164,state,initiated_by_member_id,client_id,contact_id)
      VALUES($1,$2,$3,'outbound',$4,$5,'ringing',$6,$7,$8) RETURNING id,state`,
        [t, i.phoneNumberId, sid, from.e164, i.toE164, c.actor.memberId, who?.client_id, who?.contact_id],
      )
    ).rows[0];
  });
}
export async function answerVoipCall(db: PoolClient, c: WorkContext, i: { callId: string }) {
  return (
    (
      await db.query(
        `UPDATE voip_calls SET state='in_progress',answered_at=coalesce(answered_at,now()),answered_by_member_id=$3,updated_at=now()
    WHERE tenant_id=$1 AND id=$2 AND (state='ringing' OR (state='in_progress' AND answered_by_member_id=$3)) RETURNING id,state`,
        [guard(c, 'edit'), id(i.callId), c.actor.memberId],
      )
    ).rows[0] ?? conflict('Call unavailable to answer.')
  );
}
export async function completeVoipCall(
  db: PoolClient,
  c: WorkContext,
  i: { callId: string; durationSeconds?: number; recordingRef?: string },
) {
  return (
    (
      await db.query(
        `UPDATE voip_calls SET state=CASE WHEN state IN ('ringing','missed') THEN 'missed' ELSE 'completed' END,ended_at=coalesce(ended_at,now()),
    duration_seconds=coalesce(duration_seconds,$3,greatest(0,extract(epoch FROM now()-answered_at)::int)),recording_ref=coalesce(recording_ref,$4),updated_at=now()
    WHERE tenant_id=$1 AND id=$2 AND state IN ('ringing','in_progress','missed','completed') RETURNING id,state`,
        [guard(c, 'edit'), id(i.callId), i.durationSeconds, i.recordingRef],
      )
    ).rows[0] ?? conflict('Call unavailable to complete.')
  );
}
type Voicemail = {
  callId: string;
  audioRef: string;
  durationSeconds?: number;
  transcript?: string;
  failed?: boolean;
};
export async function storeVoicemail(db: PoolClient, t: string, i: Voicemail) {
  const audio = note(i.audioRef, 2000);
  if (!audio) return bad('Missing voicemail recording.');
  const call = (
    await db.query(
      `UPDATE voip_calls SET state='voicemail',ended_at=coalesce(ended_at,now()),recording_ref=$3,updated_at=now()
    WHERE tenant_id=$1 AND id=$2 AND direction='inbound' AND state IN ('ringing','missed','voicemail') RETURNING client_id,from_e164`,
      [t, id(i.callId), audio],
    )
  ).rows[0];
  if (!call) return conflict('Call unavailable for voicemail.');
  const transcript = voicemailTranscript(audio, i.transcript);
  return (
    await db.query(
      `INSERT INTO voip_voicemails(tenant_id,call_id,client_id,from_e164,audio_ref,duration_seconds,transcript,transcription_status)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,call_id) DO UPDATE SET transcript=coalesce(excluded.transcript,voip_voicemails.transcript),
    duration_seconds=greatest(excluded.duration_seconds,voip_voicemails.duration_seconds),transcription_status=CASE WHEN voip_voicemails.transcript IS NOT NULL THEN 'completed' WHEN excluded.transcription_status='pending' THEN voip_voicemails.transcription_status ELSE excluded.transcription_status END RETURNING *`,
      [
        t,
        i.callId,
        call.client_id,
        call.from_e164,
        audio,
        i.durationSeconds ?? 0,
        transcript,
        transcript ? 'completed' : i.failed ? 'failed' : 'pending',
      ],
    )
  ).rows[0];
}
export async function recordVoipVoicemail(db: PoolClient, c: WorkContext, i: Voicemail) {
  return storeVoicemail(db, guard(c, 'edit'), i);
}
export async function recordingForPlayback(db: PoolClient, c: WorkContext, voicemail: string) {
  const record = (
    await db.query(
      'UPDATE voip_voicemails SET listened_at=now(),listened_by=$3 WHERE tenant_id=$1 AND id=$2 RETURNING audio_ref',
      [guard(c, 'read'), id(voicemail), c.actor.memberId],
    )
  ).rows[0];
  if (!record) return lost('Voicemail unavailable.');
  return record.audio_ref as string;
}
export async function voipDeviceToken(_db: PoolClient, c: WorkContext) {
  return browserVoiceToken(guard(c, 'edit'), c.actor.memberId);
}
export async function voipWorkspace(db: PoolClient, c: WorkContext) {
  const t = guard(c, 'read');
  return {
    simulation: telephonyMode() === 'simulator',
    numbers: (
      await db.query(
        "SELECT id,e164 FROM phone_numbers WHERE tenant_id=$1 AND registration_state='verified' ORDER BY e164",
        [t],
      )
    ).rows,
    members: (
      await db.query(
        "SELECT id,display_name FROM members WHERE tenant_id=$1 AND state='active' ORDER BY display_name",
        [t],
      )
    ).rows,
    groups: await listRingGroups(db, c),
    sources: await listCallTrackingSources(db, c),
    calls: (
      await db.query('SELECT * FROM voip_calls WHERE tenant_id=$1 ORDER BY started_at DESC LIMIT 100', [t])
    ).rows,
    voicemails: (
      await db.query('SELECT * FROM voip_voicemails WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 100', [
        t,
      ])
    ).rows,
  };
}
export async function callerIdScreenPop(
  db: PoolClient,
  c: WorkContext,
  i: { callId?: string; phoneE164?: string },
) {
  const t = guard(c, 'read');
  const matched = i.callId ? undefined : await identify(db, t, phone(i.phoneE164 ?? ''));
  const call = i.callId
    ? (await db.query('SELECT * FROM voip_calls WHERE tenant_id=$1 AND id=$2', [t, id(i.callId)])).rows[0]
    : (
        await db.query(
          `SELECT * FROM voip_calls WHERE tenant_id=$1 AND direction='inbound' AND from_e164=$2
      AND client_id IS NOT DISTINCT FROM $3 ORDER BY started_at DESC,id DESC LIMIT 1`,
          [t, i.phoneE164, matched?.client_id],
        )
      ).rows[0];
  if (i.callId && !call) return lost('Call unavailable.');
  const who = i.callId ? call : matched;
  const client = who?.client_id;
  const q = async (sql: string, v: unknown = client) => (await db.query(sql, [t, v ?? null])).rows;
  return {
    call,
    client: (await q('SELECT id,display_name FROM clients WHERE tenant_id=$1 AND id=$2'))[0] ?? null,
    contact:
      (await q('SELECT id,display_name FROM contacts WHERE tenant_id=$1 AND id=$2', who?.contact_id))[0] ??
      null,
    jobs: await q(
      "SELECT id,title,status FROM jobs WHERE tenant_id=$1 AND client_id=$2 AND status NOT IN ('closed','archived') ORDER BY starts_on,id",
    ),
    visits:
      await q(`SELECT v.id,s.title,s.local_day,s.starts_at FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id)
      JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) WHERE j.tenant_id=$1 AND j.client_id=$2 AND s.state='open' AND (s.local_day IS NULL OR s.local_day>=current_date) ORDER BY s.local_day`),
    quotes: await q(
      "SELECT id,quote_number,status FROM quotes WHERE tenant_id=$1 AND client_id=$2 AND status IN ('draft','awaiting_response','changes_requested') ORDER BY quote_number",
    ),
    unpaid: await q(
      "SELECT currency,sum(invoice_unallocated(tenant_id,id))::text AS amount_minor FROM invoices WHERE tenant_id=$1 AND client_id=$2 AND state='issued' GROUP BY currency",
    ),
    tracking: call?.call_tracking_source_id
      ? (
          await q(
            'SELECT * FROM call_tracking_sources WHERE tenant_id=$1 AND id=$2',
            call.call_tracking_source_id,
          )
        )[0]
      : null,
    calls: await q(
      'SELECT v.*,m.transcript,m.audio_ref FROM voip_calls v LEFT JOIN voip_voicemails m ON(m.tenant_id,m.call_id)=(v.tenant_id,v.id) WHERE v.tenant_id=$1 AND v.client_id=$2 ORDER BY started_at DESC LIMIT 20',
    ),
    messages: await q(
      "SELECT m.id,m.direction,m.sent_at,m.channel FROM communication_messages m JOIN communication_threads th ON(th.tenant_id,th.id)=(m.tenant_id,m.thread_id) WHERE th.tenant_id=$1 AND th.client_id=$2 AND m.channel IN ('sms','mms') ORDER BY m.sent_at DESC LIMIT 20",
    ),
  };
}
