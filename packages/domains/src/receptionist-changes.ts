import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  agentPolicy,
  appendTurn,
  configuration,
  fail,
  reveal,
  sha,
  type Binding
} from './receptionist-core.ts';
import { bookingSlots } from './booking.ts';
import { pruneRouteStops } from './dispatch-commands.ts';
export function confirmsVisitChange(words: string, action: string) {
  const normalized = words.trim().toLowerCase().replace(/[.!]+$/, '').replace(/[,]/g,'').replace(/\s+/g,' ');
  if (['yes','yes please','confirm','i confirm','confirmed'].includes(normalized)) return true;
  return new RegExp('^(?:yes )?(?:please |i confirm (?:the )?)?' + (action === 'cancel' ? 'cancel(?:lation)?' : 'reschedul(?:e|ing)') +
    '(?: (?:it|(?:my|the) (?:visit|appointment)))?' + (action === 'reschedule' ? '(?: to that time)?' : '') + '(?: please)?$').test(normalized);
}
export async function issueCallerChallenge(db: PoolClient, t: string, c: Binding) {
  await agentPolicy(db, t, c.id, 'AP-075', c.state);
  const s = await configuration(db, t);
  if (!s.cancel_enabled && !s.reschedule_enabled) fail('FORBIDDEN', 'Appointment changes are disabled.');
  if (!c.recognized_contact) fail('FORBIDDEN', 'Request a callback to verify your account.');
  const code = randomBytes(5).toString('hex').toUpperCase();
  const r = await db.query(
    "UPDATE receptionist_conversations SET challenge_hash=$3,challenge_expires=now()+interval '10 minutes',challenge_attempts=challenge_attempts+1 WHERE tenant_id=$1 AND id=$2 AND challenge_attempts<3 RETURNING id",
    [t, c.id, sha(code)]
  );
  if (!r.rowCount) fail('CONFLICT', 'Use the client hub or ask for a callback.');
  return {
    instructions: `Send CALL ${code} by text from the phone you are calling with to ${s.number}, then say you have sent it.`
  };
}
export async function proveCallerPhone(db: PoolClient, t: string, to: string, from: string, body: string) {
  const match = body.trim().match(/^CALL ([A-F0-9]{10})$/i);
  if (!match) return false;
  const row = (
    await db.query<{ id:string;channel:string }>(
      `UPDATE receptionist_conversations c SET possession_verified_at=now(),challenge_hash=NULL,challenge_expires=NULL FROM phone_numbers n WHERE n.tenant_id=$1 AND n.e164=$2 AND n.registration_state='verified' AND c.tenant_id=n.tenant_id AND c.number_id=n.id AND c.remote_address=$3 AND c.state='engaged' AND c.challenge_expires>now() AND c.challenge_hash=$4 RETURNING c.id,c.channel`,
      [t, to, from, sha(match[1].toUpperCase())]
    )
  ).rows[0];
  if (row)
    await appendTurn(
      db,
      t,
      row.id,
      'phone-verified',
      'tool',
      'Caller verified through the registered SMS line.'
    );
  return { conversationId:row?.id,channel:row?.channel };
}
async function requireProof(db: PoolClient, t: string, c: Binding) {
  await agentPolicy(db, t, c.id, 'AP-075', c.state);
  if (
    !(
      await db.query(
        `SELECT FROM receptionist_conversations WHERE tenant_id=$1 AND id=$2 AND recognized_contact IS NOT NULL AND possession_verified_at>now()-interval '15 minutes'`,
        [t, c.id]
      )
    ).rowCount
  )
    fail('FORBIDDEN', 'Verify the caller through the SMS challenge first.');
}
const records = `SELECT v.id,j.id job,s.id item,s.version::int revision,s.title,s.starts_at,r.form_id,r.id request_id,p.postal_code,ST_Y(p.location::geometry) latitude,ST_X(p.location::geometry) longitude,s.duration_minutes,s.tzid FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) JOIN requests r ON(r.tenant_id,r.id)=(j.tenant_id,j.request_id) JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id) WHERE v.tenant_id=$1 AND j.client_id=$2 AND r.submitted_contact_id=$3 AND s.state='open' AND s.starts_at>now() AND j.status IN('active','action_required')`;
export async function appointmentsForCaller(db: PoolClient, t: string, c: Binding) {
  await requireProof(db, t, c);
  const rows = (
    await db.query(records + ' ORDER BY s.starts_at LIMIT 5', [t, c.client_id, c.recognized_contact])
  ).rows;
  return {
    appointments: rows.map((r) => ({
      visitId: r.id,
      title: r.title,
      startsAt: r.starts_at.toISOString(),
      revision: r.revision,
      timezone: r.tzid
    }))
  };
}
export async function changeCallerAppointment(
  db: PoolClient,
  t: string,
  c: Binding,
  i: Record<string, unknown>
) {
  await requireProof(db, t, c);
  const s = await configuration(db, t);
  if (
    (i.action !== 'cancel' && i.action !== 'reschedule') ||
    (i.action === 'cancel' && !s.cancel_enabled) ||
    (i.action === 'reschedule' && !s.reschedule_enabled)
  )
    fail('FORBIDDEN', 'This appointment change is unavailable.');
  const row = (
    await db.query(records + ' AND v.id=$4 AND s.version=$5 FOR UPDATE OF s', [
      t,
      c.client_id,
      c.recognized_contact,
      i.visitId,
      i.revision
    ])
  ).rows[0];
  if (!row) fail('CONFLICT', 'The requested appointment is unavailable or changed.');
  const latest = (
    await db.query(
      "SELECT transcript_ciphertext FROM receptionist_turns WHERE tenant_id=$1 AND conversation_id=$2 AND speaker='caller' ORDER BY sequence DESC LIMIT 1",
      [t, c.id]
    )
  ).rows[0];
  const words = latest ? await reveal(db, t, c.id, latest.transcript_ciphertext) : '';
  if (!confirmsVisitChange(words,i.action))
    fail('CONFLICT', 'Ask the caller to explicitly confirm.');
  let starts: Date | null = null,
    ends: Date | null = null,
    day: string | null = null;
  if (i.action === 'reschedule') {
    if (
      typeof i.startsAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(i.startsAt) ||
      !Number.isFinite(Date.parse(i.startsAt))
    )
      fail('INVALID_INPUT', 'Select an exact appointment time.');
    starts = new Date(i.startsAt);
    day = (
      await db.query<{ day: string }>("SELECT to_char($1::timestamptz AT TIME ZONE $2,'YYYY-MM-DD') AS day", [
        starts,
        row.tzid
      ])
    ).rows[0].day;
    const members = (
      await db.query<{ member_id: string }>(
        'SELECT member_id FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2 ORDER BY member_id',
        [t, row.item]
      )
    ).rows;
    if (!members.length) fail('CONFLICT', 'Ask a dispatcher to assign this visit first.');
    const services = (
      await db.query<{ serviceId: string; quantity: number }>(
        'SELECT service_id AS "serviceId",quantity FROM requested_services WHERE tenant_id=$1 AND request_id=$2',
        [t, row.request_id]
      )
    ).rows;
    for (const { member_id } of members) {
      const choices = await bookingSlots(db, t, {
        postalCode: row.postal_code,
        latitude: row.latitude,
        longitude: row.longitude,
        formId: row.form_id,
        fromDay: day,
        days: 1,
        memberId: member_id,
        services
      });
      const choice = choices.find((ch) => ch.startsAt === starts!.toISOString());
      if (!choice || Date.parse(choice.endsAt) - starts.valueOf() !== row.duration_minutes * 60000)
        fail('CONFLICT', 'The team is unavailable at that time.');
      ends = new Date(choice.endsAt);
    }
  }
  const updated = await db.query(
    'UPDATE schedule_items SET local_day=$3,starts_at=$4,ends_at=$5,version=version+1 WHERE tenant_id=$1 AND id=$2 RETURNING version::int revision',
    [t, row.item, day, starts, ends]
  );
  await pruneRouteStops(db, t, [row.item]);
  const note =
    i.action === 'cancel'
      ? `The receptionist recorded that the verified caller cancelled the ${row.starts_at.toISOString()} visit. The visit is now unscheduled.`
      : `The receptionist recorded that the verified caller moved the visit from ${row.starts_at.toISOString()} to ${starts!.toISOString()}.`;
  await db.query(
    'INSERT INTO receptionist_visit_changes(tenant_id,conversation_id,visit_id,job_id,note,prior_start,new_start) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [t, c.id, row.id, row.job, note, row.starts_at, starts]
  );
  return {
    visitId: row.id,
    action: i.action,
    startsAt: starts?.toISOString() ?? null,
    revision: updated.rows[0].revision
  };
}

export async function replacementOptions(db: PoolClient, t: string, c: Binding, i: Record<string, unknown>) {
  await requireProof(db, t, c);
  if (!(await configuration(db, t)).reschedule_enabled) fail('FORBIDDEN', 'Rescheduling is disabled.');
  const r = (await db.query(records + ' AND v.id=$4', [t, c.client_id, c.recognized_contact, i.visitId]))
    .rows[0];
  if (!r) fail('NOT_FOUND', 'Eligible visit unavailable.');
  const members = (
    await db.query<{ member_id: string }>(
      'SELECT member_id FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2 ORDER BY member_id',
      [t, r.item]
    )
  ).rows;
  const services = (
    await db.query<{ serviceId: string; quantity: number }>(
      'SELECT service_id AS "serviceId",quantity FROM requested_services WHERE tenant_id=$1 AND request_id=$2',
      [t, r.request_id]
    )
  ).rows;
  const day = (await db.query("SELECT to_char(now() AT TIME ZONE $1,'YYYY-MM-DD') AS day", [r.tzid])).rows[0]
    .day;
  let common: Set<string> | null = null;
  for (const m of members) {
    const options = await bookingSlots(db, t, {
      formId: r.form_id,
      postalCode: r.postal_code,
      latitude: r.latitude,
      longitude: r.longitude,
      memberId: m.member_id,
      services,
      fromDay: day,
      days: 7
    });
    const available = new Set(
      options
        .filter((o) => Date.parse(o.endsAt) - Date.parse(o.startsAt) === r.duration_minutes * 60000)
        .map((o) => o.startsAt)
    );
    common =
      common === null
        ? available
        : new Set(Array.from(common as Set<string>).filter((v) => available.has(v)));
  }
  return {
    visitId: r.id,
    revision: r.revision,
    timezone: r.tzid,
    startsAt: Array.from(common ?? [])
      .sort()
      .slice(0, 5)
  };
}
