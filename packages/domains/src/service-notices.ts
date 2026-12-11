import type { Pool, PoolClient } from 'pg';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';
import {
  authorize,
  grantedScope,
  type TrustedPolicyContext,
  type Target,
} from '../../policy/src/index.ts';
import { configuredBookingRoutes } from './booking-routing.ts';
import { withCurrentCrews } from './dispatch-read.ts';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from './member-policy.ts';
import { clientPolicyTarget, normalizePhoneE164 } from './crm.ts';
import { tenantSenderAvailable, tenantSmsSender } from '../../connectors/src/quote-messenger.ts';
import { seal, sha } from './receptionist-core.ts';
import { requireHubOrigin } from './hub-origin.ts';
const emptyBrand = {displayName:'Client Hub',logoUrl:null,primaryColor:null,accentColor:null,phone:null,email:null,website:null};
export async function customerBrand(db: PoolClient, tenant: string, publicOnly=false) {
  const row = (await db.query(`SELECT coalesce(p.public_business_name,t.display_name) AS name,
    p.brand_primary,p.brand_accent,p.public_contact,encode(m.sha256,'hex') AS logo_version,CASE WHEN NOT $2 THEN c.office_phone END office_phone,
    CASE WHEN NOT $2 THEN c.company_reply_email END company_reply_email
    FROM tenants t LEFT JOIN portal_settings p ON p.tenant_id=t.id
    LEFT JOIN media_assets m ON (m.tenant_id,m.id)=(p.tenant_id,p.logo_asset_id) AND m.scan_state='ready'
    LEFT JOIN communication_settings c ON c.tenant_id=t.id AND NOT $2 WHERE t.id=$1 AND t.access_state='open'`,[tenant,publicOnly])).rows[0];
  if (!row) return emptyBrand;
  const contact = String(row.public_contact ?? '').trim();
  return {displayName:String(row.name),logoUrl:row.logo_version ? '/v1/hub/brand/logo?tenant='+tenant+'&v='+row.logo_version : null,
    primaryColor:row.brand_primary,accentColor:row.brand_accent,
    phone:(/^[+\d(][\d() .+-]{5,}$/.test(contact) ? contact : row.office_phone) ?? null,
    email:(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) ? contact : row.company_reply_email) ?? null,
    website:/^https?:\/\//i.test(contact) ? contact : null};
}

export type Channel = 'email' | 'sms';
export type Purpose = 'booking' | 'reminder' | 'reschedule' | 'on_my_way' | 'followup' | 'general';
export const features: Record<Purpose, string> = {
  booking: 'CC-009',
  reminder: 'CC-010',
  reschedule: 'CC-011',
  on_my_way: 'CC-012',
  followup: 'CC-013',
  general: 'CC-014',
};
const allPrefs = [
  'booking',
  'reminder',
  'reschedule',
  'on_my_way',
  'followup',
  'quote_followup',
  'invoice_followup',
  'receipt',
];
export class NoticeError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
export function deny(code: string, s: string): never {
  throw new NoticeError(code, s);
}
const uuid = (v: string) => {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v))
    deny('INVALID_INPUT', 'Choose an existing record.');
  return v;
};
const mail = (v: string) => {
  if (typeof v !== 'string' || v.length > 254 || !/^[-.\w+]+@[a-z0-9.-]+\.[a-z]{2,63}$/i.test(v))
    deny('INVALID_INPUT', 'Enter a valid email address.');
  return v.trim().toLowerCase();
};
export function sameCountryNumber(value: string, country: string) {
  if (!['US', 'CA', 'GB'].includes(country)) return null;
  try {
    const phone = parsePhoneNumberFromString(normalizePhoneE164(value,country), country as CountryCode);
    return phone?.isValid() && phone.country === country ? phone.number : null;
  } catch {
    return null;
  }
}
export async function liveNoticePolicy(db: PoolClient, t: string, m: string | null) {
  if (!m) return null;
  const r = (
    await db.query<LiveRow>(
      `SELECT now() AS "asOf",now()+interval '1 minute' AS "expiresAt",${memberPolicyColumns} FROM tenants t JOIN members m ON m.tenant_id=t.id AND m.state='active' WHERE t.id=$1 AND m.id=$2`,
      [t, m]
    )
  ).rows[0];
  return r ? withCurrentCrews(db, policyFromMemberRow(r, t, m, 'authenticated_service', true)) : null;
}
export function decide(
  p: TrustedPolicyContext,
  id: string,
  target: Target,
  send?: { purposeAllowed: boolean; optedOut: boolean; verifiedSender: boolean },
  read = false
) {
  const result = authorize(
    { ...p, evidence: { ...p.evidence, communication: send } },
    { featureId: id, operation: read ? 'read' : 'write', surface: 'api', target }
  );
  if (!result.allowed) deny('FORBIDDEN', 'Your account or permissions do not allow this notice.');
  return result;
}
type Appointment = {
  item: string;
  revision: number;
  kind: 'visit' | 'assessment';
  title: string;
  starts: Date | null;
  day: string | null;
  zone: string;
  arrivalWindowMinutes: number | null;
  state: string;
  client: string;
  property: string;
  job: string | null;
  visit: string | null;
  request: string | null;
  members: string[];
  crews: string[];
};
export async function appointment(db: PoolClient, t: string, id: string) {
  const r = (
    await db.query<Appointment>(
      `SELECT s.id item,s.version::int revision,s.kind,s.title,s.starts_at starts,s.local_day::text AS day,s.tzid zone,fsm.visit_arrival_window(s.tenant_id,j.id) AS "arrivalWindowMinutes",s.state,coalesce(j.client_id,r.client_id) client,coalesce(j.property_id,r.property_id) property,j.id job,v.id visit,r.id request,ARRAY(SELECT member_id FROM schedule_assignments a WHERE a.tenant_id=s.tenant_id AND a.schedule_item_id=s.id ORDER BY member_id) members,ARRAY(SELECT crew_id FROM schedule_crews c WHERE c.tenant_id=s.tenant_id AND c.schedule_item_id=s.id) crews FROM schedule_items s LEFT JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id) LEFT JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) LEFT JOIN assessments a ON(a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id) LEFT JOIN requests r ON(r.tenant_id,r.id)=(s.tenant_id,a.request_id) WHERE s.tenant_id=$1 AND (s.id=$2 OR v.id=$2 OR a.id=$2) AND s.kind IN('assessment','visit')`,
      [t, uuid(id)],
    )
  ).rows[0];
  if (!r || !r.client) deny('NOT_FOUND', 'Scheduled work is unavailable.');
  return r;
}
export const appointmentTarget = async (db: PoolClient, t: string, slot: Appointment) => ({
  ...(await clientPolicyTarget(db, { tenantId: t }, slot.client)),
  tenantId: t,
  id: slot.item,
  memberIds: slot.members,
  crewIds: slot.crews,
});
async function clientTarget(db: PoolClient, t: string, id: string): Promise<Target> {
  return { ...(await clientPolicyTarget(db, { tenantId: t }, id)), id, tenantId: t };
}
export async function noticeSettings(db: PoolClient, t: string) {
  return (
    await db.query(
      `SELECT ss.id,coalesce(ss.suppress_appointment_link,false) suppress,coalesce(ss.confirm_approved_assessments,false) booking,coalesce(ss.automatic_followup,false) followup,coalesce(ss.include_survey,false) survey,coalesce(ss.company_reply_email,'') email,ss.office_phone AS "officePhone",ss.configured_by author,ss.last_eta_minutes AS "lastEta",t.timezone,t.display_name business,t.country FROM tenants t LEFT JOIN communication_settings ss ON ss.tenant_id=t.id WHERE t.id=$1`,
      [t]
    )
  ).rows[0];
}
export async function eligibleRecipient(
  db: PoolClient,
  t: string,
  client: string,
  contact: string,
  channel: Channel,
  purpose: Purpose | 'invoice_followup'
) {
  if (!['email', 'sms'].includes(channel)) deny('INVALID_INPUT', 'Choose email or SMS.');
  const r = (
    await db.query<{
      id: string;
      name: string;
      address: string;
      country: string;
      allowed: boolean;
      optout: boolean;
      billing: boolean;
    }>(
      `SELECT c.id,c.display_name name,m.normalized_value address,t.country,c.billing_contact billing,coalesce((c.communication_preferences->>CASE WHEN $4='email' THEN 'emailAllowed' ELSE 'smsAllowed' END)::boolean,$4='email') AND coalesce(pref.allowed,true) allowed,EXISTS(SELECT FROM channel_suppressions sup WHERE sup.tenant_id=c.tenant_id AND (sup.address=m.normalized_value OR ($4='sms' AND fsm.contact_phone(sup.address,t.country)=fsm.contact_phone(m.normalized_value,t.country))) AND sup.channel=$4 AND sup.scope='all' AND sup.resumed_at IS NULL) optout FROM contacts c JOIN tenants t ON t.id=c.tenant_id JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id) LEFT JOIN contact_notice_preferences pref ON pref.tenant_id=c.tenant_id AND pref.contact_id=c.id AND pref.purpose=$5 WHERE c.tenant_id=$1 AND c.client_id=$2 AND c.id=$3 AND m.kind=CASE WHEN $4='email' THEN 'email' ELSE 'phone' END ORDER BY m.is_primary DESC,m.id LIMIT 1`,
      [t, client, uuid(contact), channel, purpose]
    )
  ).rows[0];
  if (!r) return null;
  const normalized = channel === 'sms' ? sameCountryNumber(r.address.replace(/^00/,'+'), r.country) : r.address;
  if (!normalized) return null;
  return {
    ...r,
    address: normalized,
    consent: {
      purposeAllowed: r.allowed,
      optedOut: r.optout,
      verifiedSender: await tenantSenderAvailable(db, t, channel),
    },
  };
}
const vars = [
  'client_name',
  'contact_name',
  'business_name',
  'appointment_day',
  'appointment_time',
  'job_title',
  'eta_minutes',
  'callback_number',
];
export function templateText(text: string, channel: Channel, kind: string) {
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > (channel === 'email' ? 18000 : 1600) ||
    /[\u0000-\u0008]/.test(text)
  )
    deny('INVALID_INPUT', 'Enter a message within the channel limit.');
  const names = Array.from(text.matchAll(/\{\{\s*(\w+)\s*\}\}/g), (m) => m[1]);
  if (names.some((n) => !vars.includes(n)) || /[{}]/.test(text.replace(/\{\{\s*\w+\s*\}\}/g, '')))
    deny('INVALID_INPUT', 'Use an available template variable.');
  if (
    kind === 'reminder' &&
    channel === 'sms' &&
    ([...text].length > 160 ||
      /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(text) ||
      /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|org|net|co|uk|ca|io)\b/i.test(text))
  )
    deny(
      'INVALID_INPUT',
      'Reminder SMS text must be at most 160 characters and contain no emoji or URLs.'
    );
  return names;
}
const defaults: Record<Purpose, string> = {
  booking:
    'Your appointment with {{business_name}} is scheduled for {{appointment_day}} {{appointment_time}}.',
  reminder:
    'Reminder: your appointment with {{business_name}} is {{appointment_day}} {{appointment_time}}.',
  reschedule: 'Your appointment has moved to {{appointment_day}} {{appointment_time}}.',
  on_my_way:
    'Your service professional is on the way and expects to arrive in {{eta_minutes}} minutes. Callback: {{callback_number}}.',
  followup: 'Thank you for choosing {{business_name}} for {{job_title}}.',
  general: 'Hello {{contact_name}},',
};
async function callbackNumber(db: PoolClient, t: string, m: string, office: string | null) {
  const r = (
    await db.query('SELECT callback_e164 FROM notice_staff_phones WHERE tenant_id=$1 AND member_id=$2', [
      t,
      m,
    ])
  ).rows[0];
  return r?.callback_e164 ?? office ?? '';
}
async function render(
  db: PoolClient,
  p: TrustedPolicyContext,
  purpose: Purpose,
  channel: Channel,
  client: string,
  recipient: NonNullable<Awaited<ReturnType<typeof eligibleRecipient>>>,
  slot: Appointment | null,
  eta?: number,
  override?: string,
  subjectOverride?: string,
  jobTitle?: string
) {
  const t = p.account.id,
    settings = await noticeSettings(db, t),
    name = (await db.query('SELECT display_name FROM clients WHERE tenant_id=$1 AND id=$2', [t, client]))
      .rows[0].display_name,
    template = (
      await db.query(
        'SELECT id,subject,body FROM message_templates WHERE tenant_id=$1 AND kind=$2 AND channel=$3 ORDER BY revision DESC LIMIT 1',
        [t, purpose, channel]
      )
    ).rows[0];
  const callback = await callbackNumber(db, t, p.principal.id, settings.officePhone);
  const clock = slot
    ? new Intl.DateTimeFormat('en', {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: slot.zone,
        timeZoneName: 'short',
      })
    : null;
  const appointmentTime =
    slot?.starts && clock
      ? slot.arrivalWindowMinutes
        ? clock.formatRange(
            slot.starts,
            new Date(slot.starts.getTime() + slot.arrivalWindowMinutes * 60000)
          )
        : clock.format(slot.starts)
      : '';
  const data: Record<string, string> = {
    client_name: name,
    contact_name: recipient.name,
    business_name: settings.business,
    appointment_day: slot?.day ?? '',
    appointment_time: appointmentTime,
    job_title: jobTitle ?? slot?.title ?? '',
    eta_minutes: String(eta ?? ''),
    callback_number: callback,
  };
  const expand = (s: string) => s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => data[k] ?? '');
  const input = override ?? template?.body ?? defaults[purpose];
  templateText(input, channel, purpose);
  const body = expand(input);
  if (purpose === 'reminder' && channel === 'sms' && [...body].length > 160)
    deny('INVALID_INPUT', 'Personalized reminder is longer than 160 characters.');
  const subject = expand(
    subjectOverride ??
      template?.subject ??
      settings.business + ' · ' + (purpose === 'general' ? 'Message' : purpose.replaceAll('_', ' '))
  );
  if (subject.length > 200 || /[\r\n]/.test(subject))
    deny('INVALID_INPUT', 'Use a single-line email subject.');
  return { body, subject, callback, templateId: template?.id ?? null, linkEnabled: !settings.suppress };
}
/** Resize once on profile save. Re-encoding strips image metadata before public delivery. */
export async function arrivalAvatar(db:PoolClient,tenant:string,assetId:string){
  const asset=(await db.query(`SELECT m.id,m.display_name name,m.mime_type "mimeType",m.byte_length::int "byteCount",q.preview,
 (m.storage_offloaded OR EXISTS(SELECT FROM field_asset_chunks f WHERE(f.tenant_id,f.asset_id)=(m.tenant_id,m.id))) AS stored
 FROM media_assets m LEFT JOIN quote_asset_content q ON(q.tenant_id,q.id)=(m.tenant_id,m.id)
 WHERE m.tenant_id=$1 AND m.id=$2 AND m.scan_state='ready' AND m.mime_type IN ('image/png','image/jpeg','image/webp')`,[tenant,assetId])).rows[0];
  if(!asset) return deny('INVALID_INPUT','Choose a scanned technician photo.');
  const {default:sharp}=await import('sharp');
  const preview=(input:string|Buffer)=>sharp(input,{limitInputPixels:64000000}).rotate().resize(256,256,{fit:'cover',withoutEnlargement:true}).jpeg({quality:82}).toBuffer();
  if(asset.preview) return preview(asset.preview);
  if(asset.stored){
    const {withFieldImage}=await import('./field-records-markup.ts');
    return withFieldImage(db,tenant,{id:asset.id,name:asset.name,byteCount:asset.byteCount,mimeType:asset.mimeType},preview);
  }
  return null;
}
export type NoticeInput = {
  commandId: string;
  scheduleId: string;
  contactId: string;
  channel: Channel;
  expectedRevision: number;
  body?: string;
  subject?: string;
  etaMinutes?: number;
  decision?: 'send' | 'skip';
  replyMemberId?: string;
  trackingMemberId?: string;
  includeLiveLink?: boolean;
};
type LocationReport = {
  visitId?: string;
  latitude: number;
  longitude: number;
  headingDeg?: number;
  speedMps?: number;
  accuracyMeters?: number;
  observedAt?: string;
};
export async function reportTechnicianLocation(db: PoolClient, p: TrustedPolicyContext, i: LocationReport) {
  const member = p.principal.memberId;
  if (
    !member ||
    !authorize(p, {
      featureId: 'OPS037',
      surface: 'api',
      operation: 'read',
      target: { tenantId: p.account.id, id: member, memberIds: [member], ownerId: member },
    }).allowed
  )
    deny('FORBIDDEN', 'Schedule access is required to share your location.');
  if (i.visitId && !(await db.query(
    `SELECT FROM visit_arrival_shares a JOIN visits v ON (v.tenant_id,v.id)=(a.tenant_id,a.visit_id)
     JOIN schedule_items s ON (s.tenant_id,s.id,s.version)=(v.tenant_id,v.schedule_item_id,a.schedule_revision)
     JOIN schedule_assignments sa ON (sa.tenant_id,sa.schedule_item_id,sa.member_id)=(s.tenant_id,s.id,a.member_id)
     WHERE (a.tenant_id,a.member_id,a.visit_id)=($1,$2,$3) AND a.expires_at>now()
     AND s.state='open' AND v.completed_at IS NULL`, [p.account.id,member,uuid(i.visitId)],
  )).rowCount) return false;
  const at = i.observedAt ? Date.parse(i.observedAt) : Date.now();
  if (
    !Number.isFinite(at) ||
    at > Date.now() + 30000 ||
    at < Date.now() - 900000 ||
    !Number.isFinite(i.latitude) ||
    Math.abs(i.latitude) > 90 ||
    !Number.isFinite(i.longitude) ||
    Math.abs(i.longitude) > 180 ||
    (i.headingDeg != null && (i.headingDeg < 0 || i.headingDeg >= 360)) ||
    (i.speedMps != null && i.speedMps < 0) ||
    (i.accuracyMeters != null && i.accuracyMeters < 0)
  )
    deny('INVALID_INPUT', 'Supply a recent, valid GPS observation.');
  await db.query(
    `INSERT INTO member_live_locations(tenant_id,member_id,latitude,longitude,heading_deg,speed_mps,accuracy_meters,source,observed_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,'mobile_gps',$8) ON CONFLICT(tenant_id,member_id) DO UPDATE SET
    (latitude,longitude,heading_deg,speed_mps,accuracy_meters,source,observed_at)=
    (excluded.latitude,excluded.longitude,excluded.heading_deg,excluded.speed_mps,excluded.accuracy_meters,excluded.source,excluded.observed_at)
    WHERE excluded.observed_at>=member_live_locations.observed_at`,
    [p.account.id, member, i.latitude, i.longitude, i.headingDeg, i.speedMps, i.accuracyMeters, new Date(at)],
  );
  return true;
}
function trackingMember(slot: Appointment, caller: string, explicit?: string) {
  if (explicit && !slot.members.includes(explicit))
    deny('INVALID_INPUT', 'Choose a technician assigned to this visit.');
  return explicit ?? (slot.members.includes(caller) ? caller : slot.members[0]);
}
async function arrivalEstimate(db: PoolClient, p: TrustedPolicyContext, i: NoticeInput, slot: Appointment) {
  const member = trackingMember(slot, p.principal.id, i.trackingMemberId);
  const point =
    member &&
    (
      await db.query(
        `SELECT l.latitude,l.longitude,ST_Y(pr.location::geometry) lat,ST_X(pr.location::geometry) lon
    FROM properties pr CROSS JOIN fsm.technician_position($1,$2) l WHERE pr.tenant_id=$1 AND pr.id=$3 AND pr.location IS NOT NULL`,
        [p.account.id, member, slot.property],
      )
    ).rows[0];
  if (point) {
    try {
      const seconds = await configuredBookingRoutes().seconds(
        { latitude: point.latitude, longitude: point.longitude },
        { latitude: point.lat, longitude: point.lon },
      );
      if (seconds !== null) return Math.max(1, Math.ceil(seconds / 60));
    } catch {
      // Dispatch can still communicate the technician's own ETA during a provider outage.
    }
  }
  if (!Number.isInteger(i.etaMinutes) || i.etaMinutes! < 5 || i.etaMinutes! > 60)
    deny('INVALID_INPUT', 'Enter a fallback arrival time from 5 to 60 minutes.');
  return i.etaMinutes!;
}
async function noticeContext(db: PoolClient, p: TrustedPolicyContext, i: NoticeInput, purpose: Purpose) {
  const t = p.account.id,
    slot = await appointment(db, t, i.scheduleId);
  if (slot.state !== 'open' || !slot.day || slot.revision !== i.expectedRevision)
    deny('CONFLICT', 'This appointment is unscheduled or has changed.');
  if (
    (purpose === 'reschedule' && slot.kind !== 'visit') ||
    (purpose === 'on_my_way' && (i.channel !== 'sms' || slot.kind !== 'visit'))
  )
    deny('INVALID_INPUT', 'Choose an eligible visit and a 5–60 minute arrival time.');
  const c = await eligibleRecipient(db, t, slot.client, i.contactId, i.channel, purpose);
  if (!c) deny('INVALID_INPUT', 'Choose an eligible contact with an address in the correct country.');
  decide(p, features[purpose], await appointmentTarget(db, t, slot), c.consent);
  if (i.replyMemberId) {
    if (i.channel !== 'email') deny('INVALID_INPUT', 'Reply routing applies to email.');
    const config = await noticeSettings(db, t);
    await replyDelegate(
      db,
      t,
      slot.kind,
      p.principal.id,
      config.email,
      slot.client,
      i.replyMemberId,
      await appointmentTarget(db, t, slot),
    );
  }
  return { slot, c };
}
async function renderPreparedNotice(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: NoticeInput,
  purpose: Purpose,
  { slot, c }: Awaited<ReturnType<typeof noticeContext>>,
  legacyShare = false,
) {
  const eta = purpose === 'on_my_way' && !legacyShare ? await arrivalEstimate(db, p, i, slot) : i.etaMinutes;
  const text = await render(db, p, purpose, i.channel, slot.client, c, slot, eta, i.body, i.subject);
  return { slot, c, text, eta };
}
export async function prepareNotice(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: NoticeInput,
  purpose: Purpose,
) {
  return renderPreparedNotice(db, p, i, purpose, await noticeContext(db, p, i, purpose));
}
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, canonical(x)])
    );
  return v;
}
const digest = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest();
export async function command<T>(
  db: PoolClient,
  p: TrustedPolicyContext,
  id: string,
  op: string,
  input: unknown,
  fn: () => Promise<T>
): Promise<T> {
  uuid(id);
  const t = p.account.id;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + ':notice:' + id]);
  const hash = digest([op, input]),
    row = (
      await db.query(
        'SELECT input_hash,result,member_id FROM service_notice_commands WHERE tenant_id=$1 AND id=$2',
        [t, id]
      )
    ).rows[0];
  if (row) {
    if (row.member_id !== p.principal.id || !row.input_hash.equals(hash))
      deny('CONFLICT', 'This command was already used for a different message.');
    return row.result;
  }
  const out = await fn();
  await db.query(
    'INSERT INTO service_notice_commands(tenant_id,id,member_id,input_hash,result)VALUES($1,$2,$3,$4,$5)',
    [t, id, p.principal.id, hash, JSON.stringify(out)]
  );
  return out;
}
export async function queueAppointment(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: NoticeInput,
  purpose: 'booking' | 'reminder' | 'reschedule' | 'on_my_way',
  legacyShare = false,
) {
  const context = await noticeContext(db, p, i, purpose);
  return command(db, p, i.commandId, purpose, i, async () => {
    if (i.decision === 'skip' && purpose !== 'reschedule')
      deny('INVALID_INPUT', 'Skipping is only available for rescheduling notices.');
    const { slot, eta, text } = await renderPreparedNotice(db, p, i, purpose, context, legacyShare);
    let trackingUrl: string | null = null;
    const member = purpose === 'on_my_way' && trackingMember(slot, p.principal.id, i.trackingMemberId);
    if ((i.includeLiveLink ?? !!i.trackingMemberId) && member && slot.visit && eta && !legacyShare) {
      const token = randomBytes(32).toString('base64url');
      trackingUrl = new URL(
        '/arrival/' + token,
        process.env.FSM_PUBLIC_SITES_ORIGIN ?? process.env.FSM_SITES_ORIGIN ?? 'http://127.0.0.1:3101',
      ).href;
      await db.query(
        `INSERT INTO visit_arrival_shares(tenant_id,id,visit_id,member_id,schedule_revision,token_digest,eta_minutes,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,now()+($7::int+15)*interval '1 minute')`,
        [
          p.account.id,
          i.commandId,
          slot.visit,
          member,
          slot.revision,
          createHash('sha256').update(token).digest(),
          eta,
        ],
      );
    }
    const body = trackingUrl ? text.body + ' Track arrival: ' + trackingUrl : i.body;
    if (body) templateText(body, i.channel, purpose);
    const id = (
      await db.query(
        `INSERT INTO appointment_notices(tenant_id,visit_id,request_id,kind,revision,eta_minutes,due_at,status,schedule_item_id,contact_id,channel,sender_id,body_override,subject_override,manual,reply_member_id)VALUES($1,$2,$3,$4,$5,$6,now(),$7,$8,$9,$10,$11,$12,$13,true,$14) RETURNING id`,
        [
          p.account.id,
          slot.visit,
          slot.kind === 'assessment' ? slot.request : null,
          purpose,
          slot.revision,
          eta ?? null,
          i.decision === 'skip' ? 'skipped' : 'scheduled',
          slot.item,
          i.contactId,
          i.channel,
          p.principal.id,
          body ?? null,
          i.subject ?? null,
          i.replyMemberId ?? null,
        ],
      )
    ).rows[0].id;
    if (purpose === 'on_my_way') {
      await ensureSettings(db, p);
      await db.query('UPDATE communication_settings SET last_eta_minutes=$2 WHERE tenant_id=$1', [
        p.account.id,
        eta,
      ]);
    }
    return { id, trackingUrl, etaMinutes: eta, state: i.decision === 'skip' ? 'skipped' : 'scheduled' };
  });
}
export const sendOnMyWay = (db: PoolClient, p: TrustedPolicyContext, i: NoticeInput) =>
  queueAppointment(db, p, i, 'on_my_way');
async function ensureSettings(db: PoolClient, p: TrustedPolicyContext) {
  await db.query(
    "INSERT INTO communication_settings(tenant_id,company_reply_email,business_timezone) SELECT id,coalesce(fsm.notice_member_address($2),''),timezone FROM tenants WHERE id=$1 ON CONFLICT(tenant_id) DO NOTHING",
    [p.account.id, p.principal.id]
  );
}
export async function configureNotices(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    commandId: string;
    suppress: boolean;
    confirmAssessments: boolean;
    automaticFollowup: boolean;
    includeSurvey: boolean;
    companyEmail: string;
    officePhone?: string;
  }
) {
  const t = p.account.id;
  decide(p, 'CC-008', { tenantId: t, id: t });
  if (i.automaticFollowup)
    decide(
      p,
      'CC-013',
      { tenantId: t, id: t },
      { purposeAllowed: true, optedOut: false, verifiedSender: await tenantSenderAvailable(db, t, 'email') }
    );
  if (i.officePhone && !sameCountryNumber(i.officePhone, p.account.country))
    deny('INVALID_INPUT', 'Choose a local office callback number.');
  return command(db, p, i.commandId, 'settings', i, async () => {
    await ensureSettings(db, p);
    await db.query(
      'UPDATE communication_settings SET suppress_appointment_link=$2,confirm_approved_assessments=$3,automatic_followup=$4,include_survey=$5,company_reply_email=$6,office_phone=$7,configured_by=$8 WHERE tenant_id=$1',
      [
        t,
        i.suppress,
        i.confirmAssessments,
        i.automaticFollowup,
        i.includeSurvey,
        mail(i.companyEmail),
        i.officePhone ?? null,
        p.principal.id,
      ]
    );
    return noticeSettings(db, t);
  });
}
export async function setReminderRules(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    commandId: string;
    kind: 'visit' | 'assessment';
    rules: {
      slot: number;
      channel: Channel;
      offsetMinutes: number;
      localTime?: string;
      enabled: boolean;
    }[];
  }
) {
  const t = p.account.id;
  decide(p, 'CC-008', { tenantId: t, id: t });
  decide(
    p,
    'CC-010',
    { tenantId: t, id: t },
    { purposeAllowed: true, optedOut: false, verifiedSender: true }
  );
  if (
    !['visit', 'assessment'].includes(i.kind) ||
    !Array.isArray(i.rules) ||
    i.rules.length > 2 ||
    new Set(i.rules.map((r) => r.slot)).size !== i.rules.length ||
    i.rules.some(
      (r) =>
        ![1, 2].includes(r.slot) ||
        !['email', 'sms'].includes(r.channel) ||
        !Number.isInteger(r.offsetMinutes) ||
        r.offsetMinutes < 0 ||
        r.offsetMinutes > 90 * 1440 ||
        (r.localTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(r.localTime))
    )
  )
    deny('INVALID_INPUT', 'Choose at most two valid reminder schedules.');
  return command(db, p, i.commandId, 'rules', i, async () => {
    await db.query('UPDATE reminder_rules SET enabled=false WHERE tenant_id=$1 AND subject_kind=$2', [
      t,
      i.kind,
    ]);
    for (const r of i.rules)
      await db.query(
        'INSERT INTO reminder_rules(tenant_id,subject_kind,slot,channel,offset_minutes,local_send_time,enabled,configured_by)VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,subject_kind,slot) DO UPDATE SET channel=excluded.channel,offset_minutes=excluded.offset_minutes,local_send_time=excluded.local_send_time,enabled=excluded.enabled,configured_by=excluded.configured_by',
        [t, i.kind, r.slot, r.channel, r.offsetMinutes, r.localTime ?? null, r.enabled, p.principal.id]
      );
    await db.query(
      "INSERT INTO service_notice_events(tenant_id,kind,target_id,record_version)SELECT tenant_id,'rules',id,version FROM schedule_items WHERE tenant_id=$1 AND kind=$2 AND local_day>=(now() AT TIME ZONE tzid)::date AND state='open'",
      [t, i.kind]
    );
    return true;
  });
}
export async function saveNoticeTemplate(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; kind: Purpose; channel: Channel; subject?: string; body: string }
) {
  const t = p.account.id;
  decide(p, 'CC-008', { tenantId: t, id: t });
  if (
    !Object.hasOwn(defaults, i.kind) ||
    !['sms', 'email'].includes(i.channel) ||
    (i.channel === 'sms' && i.kind === 'followup')
  )
    deny('INVALID_INPUT', 'Choose a supported message template.');
  const keys = templateText(i.body, i.channel, i.kind);
  if (i.subject) {
    if (/[\r\n]/.test(i.subject) || i.subject.length > 200)
      deny('INVALID_INPUT', 'Choose a single-line subject.');
    templateText(i.subject, 'email', i.kind);
  }
  return command(db, p, i.commandId, 'template', i, async () => {
    await db.query(
      "INSERT INTO message_templates(tenant_id,kind,channel,locale,revision,subject,body,variable_keys,updated_by)SELECT $1,$2,$3,'en',coalesce(max(revision),0)+1,$4,$5,$6,$7 FROM message_templates WHERE tenant_id=$1 AND kind=$2 AND channel=$3 AND locale='en'",
      [t, i.kind, i.channel, i.subject ?? null, i.body, keys, p.principal.id]
    );
    return true;
  });
}
export async function setPreferences(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; clientId: string; contactId: string; purpose: string; allowed: boolean }
) {
  const t = p.account.id;
  decide(p, 'CC-016', await clientTarget(db, t, i.clientId));
  if (
    !allPrefs.includes(i.purpose) ||
    !(
      await db.query('SELECT FROM contacts WHERE tenant_id=$1 AND id=$2 AND client_id=$3', [
        t,
        uuid(i.contactId),
        uuid(i.clientId),
      ])
    ).rowCount
  )
    deny('INVALID_INPUT', 'Choose a valid contact preference.');
  return command(db, p, i.commandId, 'preference', i, async () => {
    await db.query(
      'INSERT INTO contact_notice_preferences(tenant_id,contact_id,purpose,allowed,changed_by)VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,contact_id,purpose) DO UPDATE SET allowed=excluded.allowed,changed_by=excluded.changed_by',
      [t, i.contactId, i.purpose, i.allowed, p.principal.id]
    );
    return true;
  });
}
export async function updateCallbackPhone(db: PoolClient, p: TrustedPolicyContext, number: string) {
  if (!sameCountryNumber(number, p.account.country))
    deny('INVALID_INPUT', 'Choose a valid local callback number.');
  decide(
    p,
    'CC-012',
    { tenantId: p.account.id, id: p.principal.id, ownerId: p.principal.id },
    { purposeAllowed: true, optedOut: false, verifiedSender: true }
  );
  await db.query(
    'INSERT INTO notice_staff_phones(tenant_id,member_id,callback_e164)VALUES($1,$2,$3) ON CONFLICT(tenant_id,member_id) DO UPDATE SET callback_e164=excluded.callback_e164',
    [p.account.id, p.principal.id, number]
  );
  return true;
}
const workTypes = ['general', 'visit', 'assessment', 'job', 'quote', 'invoice'];
export function canViewReplyWork(
  p: TrustedPolicyContext | null,
  type: string,
  target: Target,
  workTarget?: Target
) {
  if (!p) return false;
  const canSee =
    p && authorize(p, { featureId: 'OPS001', surface: 'api', operation: 'read', target }).allowed;
  const grant =
    type === 'visit' || type === 'assessment'
      ? 'schedule'
      : type === 'job'
        ? 'jobs'
        : type === 'quote'
          ? 'quotes'
          : 'invoices';
  const effective = p && grantedScope(p.grants, grant, 'read'),
    subject = p?.principal.memberId ?? p?.principal.id,
    own = workTarget?.ownerId === subject,
    assigned = own || workTarget?.memberIds?.includes(subject),
    crew = assigned || workTarget?.crewIds?.some((id) => p?.principal.crewIds?.includes(id));
  const hasWork =
    effective === 'all' ||
    (effective === 'own' && own) ||
    (effective === 'assigned' && assigned) ||
    (effective === 'crew' && crew);
  return !!(canSee && hasWork);
}
export async function replyDelegate(
  db: PoolClient,
  t: string,
  type: string,
  member: string,
  company: string,
  client: string,
  override?: string,
  workTarget?: Target
) {
  if (type === 'general') return { address: company, delegate: null };
  const rule = (
    await db.query(
      'SELECT member_id,use_company_mailbox FROM reply_routing_rules WHERE tenant_id=$1 AND work_type=$2',
      [t, type]
    )
  ).rows[0];
  if (!override && rule?.use_company_mailbox) return { address: company, delegate: null };
  const selected = override ?? rule?.member_id ?? member;
  const p = await liveNoticePolicy(db, t, selected),
    target = await clientTarget(db, t, client);
  if (!canViewReplyWork(p, type, target, workTarget)) {
    if (override) deny('FORBIDDEN', 'The selected reply recipient cannot view this work.');
    const address = await db.query('SELECT fsm.notice_member_address($1) email', [member]);
    return { address: address.rows[0].email ?? company, delegate: null };
  }
  const email = (await db.query('SELECT fsm.notice_member_address($1) AS email', [selected])).rows[0]
    .email;
  return { address: email ?? company, delegate: !email || selected === member ? null : selected };
}
export async function setRouting(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; workType: string; memberId?: string; company: boolean }
) {
  const t = p.account.id;
  decide(p, 'CC-015', { tenantId: t, id: t });
  if (
    !workTypes.includes(i.workType) ||
    (i.memberId && i.company) ||
    (i.workType === 'general' && i.memberId)
  )
    deny('INVALID_INPUT', 'Select one eligible reply recipient.');
  if (i.memberId) {
    const delegate = await liveNoticePolicy(db, t, uuid(i.memberId)),
      resource = i.workType === 'visit' || i.workType === 'assessment' ? 'schedule' : i.workType + 's';
    if (
      !delegate?.grants.some(
        (g) => g.resource === resource && g.action === 'read' && g.effect === 'allow'
      ) ||
      delegate.grants.some((g) => g.resource === resource && g.action === 'read' && g.effect === 'deny')
    )
      deny('FORBIDDEN', 'Recipient requires work-record access.');
  }
  return command(db, p, i.commandId, 'routing', i, async () => {
    await db.query(
      'INSERT INTO reply_routing_rules(tenant_id,work_type,member_id,use_company_mailbox)VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,work_type)DO UPDATE SET member_id=excluded.member_id,use_company_mailbox=excluded.use_company_mailbox',
      [t, i.workType, i.memberId ?? null, i.company]
    );
    return true;
  });
}
export async function noticeAdmin(db: PoolClient, p: TrustedPolicyContext) {
  const t = p.account.id;
  decide(p, 'OPS124', { tenantId: t, id: t }, undefined, true);
  return {
    settings: await noticeSettings(db, t),
    rules: (
      await db.query(
        'SELECT subject_kind kind,slot,channel,offset_minutes AS "offsetMinutes",to_char(local_send_time,\'HH24:MI\') AS "localTime",enabled FROM reminder_rules WHERE tenant_id=$1 ORDER BY subject_kind,slot',
        [t]
      )
    ).rows,
    templates: (
      await db.query(
        'SELECT DISTINCT ON(kind,channel) kind,channel,subject,body,revision FROM message_templates WHERE tenant_id=$1 ORDER BY kind,channel,revision DESC',
        [t]
      )
    ).rows,
    routing: (
      await db.query(
        'SELECT work_type AS "workType",r.member_id AS "memberId",r.use_company_mailbox company,m.display_name AS "recipientName" FROM reply_routing_rules r LEFT JOIN members m ON(m.tenant_id,m.id)=(r.tenant_id,r.member_id) AND m.state=\'active\' WHERE r.tenant_id=$1 ORDER BY work_type',
        [t]
      )
    ).rows,
  };
}
export async function contactOptions(db: PoolClient, p: TrustedPolicyContext, client: string) {
  const t = p.account.id,
    target = await clientTarget(db, t, uuid(client));
  decide(p, 'CC-017', target, undefined, true);
  return (
    await db.query(
      `SELECT c.id,c.display_name name,c.billing_contact billing,coalesce((c.communication_preferences->>'emailAllowed')::boolean,true) AS "emailAllowed",coalesce((c.communication_preferences->>'smsAllowed')::boolean,false) AS "smsAllowed",coalesce((SELECT jsonb_object_agg(p.purpose,p.allowed) FROM contact_notice_preferences p WHERE p.tenant_id=c.tenant_id AND p.contact_id=c.id),'{}') preferences,ARRAY(SELECT m.normalized_value FROM contact_methods m WHERE m.tenant_id=c.tenant_id AND m.contact_id=c.id AND kind='email' ORDER BY is_primary DESC,id) emails,ARRAY(SELECT m.normalized_value FROM contact_methods m WHERE m.tenant_id=c.tenant_id AND m.contact_id=c.id AND kind='phone' ORDER BY is_primary DESC,id) phones FROM contacts c WHERE c.tenant_id=$1 AND c.client_id=$2 ORDER BY billing_contact DESC,display_name`,
      [t, client]
    )
  ).rows;
}
export async function noticeAppointment(db: PoolClient, p: TrustedPolicyContext, id: string) {
  const s = await appointment(db, p.account.id, id);
  decide(p, 'CC-017', await appointmentTarget(db, p.account.id, s), undefined, true);
  return {
    ...s,
    trackingMemberId: trackingMember(s, p.principal.id),
    contacts: await contactOptions(db, p, s.client),
    lastEta: (await noticeSettings(db, p.account.id)).lastEta,
    confirmed: !!(
      await db.query(
        'SELECT FROM appointment_confirmations WHERE tenant_id=$1 AND schedule_item_id=$2 AND schedule_revision=$3',
        [p.account.id, s.item, s.revision],
      )
    ).rowCount,
  };
}
type Extras = {
  cc?: string[];
  bcc?: string[];
  fileIds?: string[];
  replyMemberId?: string;
  automatic?: boolean;
  closeVersion?: string;
};
export async function createServiceDelivery(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    purpose: Purpose;
    client: string;
    contact: string;
    channel: Channel;
    job?: string | null;
    notice?: string;
    slot?: Appointment | null;
    body?: string;
    subject?: string;
    eta?: number;
    survey?: boolean;
    workType?: string;
    extra?: Extras;
    id?: string;
  }
) {
  const t = p.account.id,
    c = await eligibleRecipient(db, t, i.client, i.contact, i.channel, i.purpose);
  if (!c) deny('INVALID_INPUT', 'No eligible recipient for this notice.');
  const target = i.slot ? await appointmentTarget(db, t, i.slot) : await clientTarget(db, t, i.client);
  decide(p, features[i.purpose], target, c.consent);
  const settings = await noticeSettings(db, t),
    jobTitle = i.job
      ? (
          await db.query('SELECT title FROM jobs WHERE tenant_id=$1 AND id=$2 AND client_id=$3', [
            t,
            i.job,
            i.client,
          ])
        ).rows[0]?.title
      : null;
  const rendered = await render(
    db,
    p,
    i.purpose,
    i.channel,
    i.client,
    c,
    i.slot ?? null,
    i.eta,
    i.body,
    i.subject,
    jobTitle
  );
  let full = rendered.body;
  const id = i.id ?? randomUUID(),
    type = i.workType ?? i.slot?.kind ?? (i.job ? 'job' : 'general'),
    routing = await replyDelegate(
      db,
      t,
      type,
      p.principal.id,
      settings.email ||
        (await db.query('SELECT fsm.notice_member_address($1) email', [p.principal.id])).rows[0].email,
      i.client,
      i.extra?.replyMemberId,
      i.slot
        ? target
        : i.job
          ? await (await import('./jobs-access.ts')).jobTarget(db, t, i.job)
          : undefined
    );
  let token: string | undefined, kind: 'survey' | 'appointment' | undefined;
  if (i.survey || (i.slot && !settings.suppress && c.allowed)) {
    const portal = requireHubOrigin().origin;
    kind = i.survey ? 'survey' : 'appointment';
    token = randomBytes(32).toString('hex');
    full +=
      '\n' +
      (i.survey ? 'Share your feedback: ' : 'View or confirm your appointment: ') +
      portal +
      '/' +
      (i.survey ? 'feedback' : 'appointment') +
      '/' +
      token;
  }
  if (i.slot && i.channel === 'sms' && i.purpose !== 'on_my_way') full += '\nReply YES or C to confirm.';
  if (i.channel === 'sms' && [...full].length > 1600)
    deny('INVALID_INPUT', 'The SMS message exceeds 1,600 characters.');
  if (process.env.NODE_ENV !== 'production')
    await db.query('INSERT INTO comms_simulator_keys(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [t]);
  const th = (
    await db.query(
      'INSERT INTO communication_threads(tenant_id,client_id,remote_address,unread)VALUES($1,$2,$3,false) ON CONFLICT(tenant_id,local_number_id,remote_address) DO UPDATE SET latest_activity_at=now() RETURNING id,client_id',
      [t, i.client, c.address]
    )
  ).rows[0];
  if (th.client_id !== i.client) deny('CONFLICT', 'This address is shared by different client threads.');
  await db.query(
    "INSERT INTO communication_messages(tenant_id,id,thread_id,staff_id,template_id,source,channel,direction,body_ciphertext,body_key_version,subject,reply_to,scheduled_at,command_key,visit_id,job_id)VALUES($1,$2,$3,$4,$5,$6,$7,'outbound',$8,1,$9,$10,now(),$11,$12,$13)",
    [
      t,
      id,
      th.id,
      p.principal.id,
      rendered.templateId,
      i.survey ? 'survey' : i.purpose === 'general' ? 'manual' : 'transactional',
      i.channel,
      await seal(db, t, id, full),
      rendered.subject,
      routing.address,
      'service:' + id,
      i.slot?.visit ?? null,
      i.job ?? i.slot?.job ?? null,
    ]
  );
  for (const item of [
    { address: c.address, kind: 'to', contact: i.contact },
    ...(i.extra?.cc ?? []).map((address) => ({ address, kind: 'cc', contact: null })),
    ...(i.extra?.bcc ?? []).map((address) => ({ address, kind: 'bcc', contact: null })),
  ])
    await db.query(
      'INSERT INTO message_recipients(tenant_id,message_id,address,kind,contact_id,channel_consent_at)VALUES($1,$2,$3,$4,$5,now())',
      [t, id, item.address, item.kind, item.contact]
    );
  await db.query(
    'INSERT INTO service_notice_deliveries(tenant_id,id,member_id,feature_id,client_id,contact_id,channel,purpose,recipient,notice_id,job_id,include_survey,extra)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
    [
      t,
      id,
      p.principal.id,
      features[i.purpose],
      i.client,
      i.contact,
      i.channel,
      i.purpose,
      c.address,
      i.notice ?? null,
      i.job ?? i.slot?.job ?? null,
      i.survey ?? false,
      {
        ...i.extra,
        workType: type,
        smsFrom: i.channel === 'sms' ? await tenantSmsSender(db,t, p.account.country) : null,
      },
    ]
  );
  if (token && kind) {
    await db.query(
      "INSERT INTO service_notice_links(tenant_id,message_id,kind,token_hash,expires_at)VALUES($1,$2,$3,$4,now()+interval '30 days')",
      [t, id, kind, sha(token)]
    );
    if (i.survey)
      await db.query(
        'INSERT INTO satisfaction_surveys(tenant_id,job_id,client_id,message_id,response_token_hash,scale_min,scale_max)VALUES($1,$2,$3,$4,$5,0,10)',
        [t, i.job, i.client, id, sha(token)]
      );
  }
  if (routing.delegate)
    await db.query(
      'INSERT INTO reply_work_alerts(tenant_id,member_id,message_id,work_type)VALUES($1,$2,$3,$4)ON CONFLICT DO NOTHING',
      [t, routing.delegate, id, type]
    );
  if (i.notice)
    await db.query('UPDATE appointment_notices SET message_id=$3 WHERE tenant_id=$1 AND id=$2', [
      t,
      i.notice,
      id,
    ]);
  return { id, state: 'queued' };
}
export async function sendSurvey(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; jobId: string; contactId: string; includeSurvey: boolean; body?: string }
) {
  const job = (
    await db.query('SELECT client_id,status FROM jobs WHERE tenant_id=$1 AND id=$2', [
      p.account.id,
      uuid(i.jobId),
    ])
  ).rows[0];
  if (!job) deny('NOT_FOUND', 'Job unavailable.');
  if (job.status !== 'closed') deny('CONFLICT', 'Close the job before sending its follow-up.');
  return command(db, p, i.commandId, 'survey', i, () =>
    createServiceDelivery(db, p, {
      purpose: 'followup',
      job: i.jobId,
      client: job.client_id,
      contact: i.contactId,
      channel: 'email',
      survey: i.includeSurvey,
      body: i.body,
    })
  );
}
export async function noticeUpload(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; clientId: string; name: string; mimeType: string; base64: string }
) {
  const t = p.account.id;
  decide(p, 'CC-014', await clientTarget(db, t, i.clientId), {
    purposeAllowed: true,
    optedOut: false,
    verifiedSender: await tenantSenderAvailable(db, t, 'email'),
  });
  if (
    typeof i.base64 !== 'string' ||
    i.base64.length > 2700000 ||
    typeof i.name !== 'string' ||
    !i.name.trim() ||
    i.name.length > 130 ||
    /[\/\\\u0000-\u001f]/.test(i.name)
  )
    deny('INVALID_INPUT', 'Choose an attachment up to 2 MB.');
  const b = Buffer.from(i.base64, 'base64');
  if (!b.length || b.length > 2e6 || b.toString('base64') !== i.base64)
    deny('INVALID_INPUT', 'Choose a complete attachment.');
  if (i.mimeType === 'application/pdf') {
    if (
      b.subarray(0, 5).toString() !== '%PDF-' ||
      !b.subarray(-1024).toString('latin1').includes('%%EOF')
    )
      deny('INVALID_INPUT', 'The PDF is incomplete.');
  } else if (['image/png', 'image/jpeg', 'image/webp'].includes(i.mimeType)) {
    const sharp = (await import('sharp')).default;
    try {
      const im = sharp(b, { limitInputPixels: 20000000, failOn: 'error' }),
        m = await im.metadata();
      if ('image/' + m.format !== i.mimeType || (m.pages && m.pages > 1)) throw Error();
      await im.stats();
    } catch {
      deny('INVALID_INPUT', 'The image cannot be decoded.');
    }
  } else deny('INVALID_INPUT', 'Attach a PDF, PNG, JPEG or WebP.');
  return command(
    db,
    p,
    i.commandId,
    'upload',
    { ...i, base64: createHash('sha256').update(b).digest('hex') },
    async () => {
      const id = (
        await db.query(
          'INSERT INTO service_notice_files(tenant_id,member_id,client_id,file_name,mime_type,bytes)VALUES($1,$2,$3,$4,$5,$6)RETURNING id',
          [t, p.principal.id, i.clientId, i.name, i.mimeType, b]
        )
      ).rows[0].id;
      return id as string;
    }
  );
}
export async function composeMessage(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    commandId: string;
    clientId: string;
    contactId: string;
    subject: string;
    body: string;
    cc?: string[];
    bcc?: string[];
    fileIds?: string[];
    workType?: string;
    replyMemberId?: string;
  }
) {
  if ((i.cc?.length ?? 0) + (i.bcc?.length ?? 0) > 20 || (i.fileIds?.length ?? 0) > 10)
    deny('INVALID_INPUT', 'Use up to 20 copied recipients and 10 files.');
  const cc = (i.cc ?? []).map(mail),
    bcc = (i.bcc ?? []).map(mail),
    fileIds = (i.fileIds ?? []).map(uuid);
  if (new Set([...cc, ...bcc]).size !== cc.length + bcc.length)
    deny('INVALID_INPUT', 'List each copied recipient once.');
  if (
    fileIds.length &&
    (
      await db.query(
        'SELECT id FROM service_notice_files WHERE tenant_id=$1 AND id=ANY($2) AND client_id=$3 AND member_id=$4',
        [p.account.id, fileIds, i.clientId, p.principal.id]
      )
    ).rowCount !== fileIds.length
  )
    deny('FORBIDDEN', 'Only attachments uploaded for this customer can be sent.');
  const type = i.workType ?? 'general';
  if (type !== 'general' || i.replyMemberId)
    deny('INVALID_INPUT', 'General email replies go to the company mailbox.');
  return command(db, p, i.commandId, 'compose', i, () =>
    createServiceDelivery(db, p, {
      purpose: 'general',
      client: i.clientId,
      contact: i.contactId,
      channel: 'email',
      body: i.body,
      subject: i.subject,
      workType: type,
      extra: { cc, bcc, fileIds, replyMemberId: i.replyMemberId },
    })
  );
}
export async function publicNotice<T>(
  pool: Pool,
  token: string,
  kind: 'survey' | 'appointment',
  fn: (db: PoolClient, t: string, id: string) => Promise<T>
) {
  if (!/^[a-f0-9]{64}$/.test(token)) deny('NOT_FOUND', 'This link is unavailable.');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const target = (await db.query('SELECT * FROM fsm.service_notice_lookup($1,$2)', [sha(token), kind]))
      .rows[0];
    if (!target) deny('NOT_FOUND', 'This link has expired or is unavailable.');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [target.tenant_id]);
    const value = await fn(db, target.tenant_id, target.message_id);
    await db.query('COMMIT');
    return value;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export async function publicFeedback(
  db: PoolClient,
  t: string,
  id: string,
  answer?: { score: number; feedback?: string }
) {
  const r = (
    await db.query(
      `SELECT s.id,s.score,s.feedback,s.scale_min minimum,s.scale_max maximum,j.title,t.display_name business FROM satisfaction_surveys s JOIN jobs j ON(j.tenant_id,j.id)=(s.tenant_id,s.job_id) JOIN tenants t ON t.id=s.tenant_id WHERE s.tenant_id=$1 AND s.message_id=$2 FOR UPDATE OF s`,
      [t, id]
    )
  ).rows[0];
  if (!r) deny('NOT_FOUND', 'Survey unavailable.');
  const brand = await customerBrand(db,t);
  if (answer) {
    if (
      !Number.isInteger(answer.score) ||
      answer.score < r.minimum ||
      answer.score > r.maximum ||
      typeof (answer.feedback ?? '') !== 'string' ||
      (answer.feedback?.length ?? 0) > 4000
    )
      deny('INVALID_INPUT', 'Choose 0 to 10 and up to 4,000 characters of feedback.');
    if (r.score !== null && (r.score !== answer.score || (r.feedback ?? '') !== (answer.feedback ?? '')))
      deny('CONFLICT', 'Your survey has already been received.');
    if (r.score === null) await db.query(
      'UPDATE satisfaction_surveys SET score=$3,feedback=$4,responded_at=now() WHERE tenant_id=$1 AND id=$2',
      [t, r.id, answer.score, answer.feedback ?? null]
    );
    r.score = answer.score;
  }
  return {
    brand, business:brand.displayName,
    reviewUrl:r.score !== null ? (await db.query(`SELECT p.review_url FROM business_profiles p JOIN social_accounts a
      ON (a.tenant_id,a.id)=(p.tenant_id,p.social_account_id) WHERE p.tenant_id=$1 AND p.verification_state='verified'
      AND a.channel='google_business' AND a.verified_at IS NOT NULL AND a.revoked_at IS NULL AND p.review_url ~ '^https://' ORDER BY p.id LIMIT 1`,[t])).rows[0]?.review_url ?? null : null,
    title: r.title,
    minimum: r.minimum,
    maximum: r.maximum,
    answered: r.score !== null,
  };
}
export interface ReschedulePreferences { windows: string[]; note?: string }
export async function saveReschedule(db: PoolClient,t:string,client:string,property:string|null,
  item:string,revision:number,contact:string,title:string,day:string,preferences?:ReschedulePreferences) {
  const windows=preferences?.windows.map(w=>w.trim()) ?? [];
  if (preferences && (windows.length<2 || windows.length>3 || windows.some(w=>!w || w.length>160) ||
      new Set(windows).size!==windows.length || (preferences.note?.length ?? 0)>1000))
    deny('INVALID_INPUT','Enter two or three different preferred windows.');
  const current=await db.query("SELECT FROM schedule_items WHERE tenant_id=$1 AND id=$2 AND version=$3 AND state='open' FOR SHARE",[t,item,revision]);
  if(!current.rowCount) deny('CONFLICT','The appointment has changed.');
  const key='reschedule/'+item+'/'+revision+'/'+contact;
  const answers={scheduleItemId:item,revision,windows,note:preferences?.note?.trim() ?? ''};
  const summary=['Reschedule requested: '+title+' ('+day+')',
    windows.length ? 'Preferred times: '+windows.join(' or ') : '',answers.note].filter(Boolean).join('\n');
  const saved=await db.query(`INSERT INTO requests(tenant_id,client_id,property_id,origin,status,summary,answers,submission_key,submitted_contact_id)
    VALUES($1,$2,$3,'portal','new',$4,$5,$6,$7) ON CONFLICT(tenant_id,submission_key) DO NOTHING`,
    [t,client,property,summary,answers,key,contact]);
  if(!saved.rowCount && preferences){
    const same=await db.query('SELECT FROM requests WHERE tenant_id=$1 AND submission_key=$2 AND answers=$3::jsonb',[t,key,answers]);
    if(!same.rowCount) deny('CONFLICT','A reschedule request is already on file. Contact the team to change your preferred times.');
  }
}
export async function answerAppointment(
  db: PoolClient,
  t: string,
  id: string,
  confirm: boolean,
  sms = false,
  reschedule = false,
  preferences?:ReschedulePreferences
) {
  const r = (
      await db.query(
        "SELECT d.client_id,d.contact_id,n.schedule_item_id,n.revision::int revision FROM service_notice_deliveries d JOIN appointment_notices n ON(n.tenant_id,n.id)=(d.tenant_id,d.notice_id) WHERE d.tenant_id=$1 AND d.id=$2 AND d.state='sent'",
        [t, id]
      )
    ).rows[0],
    cfg = await noticeSettings(db, t);
  if (!r || (!sms && cfg.suppress)) deny('NOT_FOUND', 'Appointment link unavailable.');
  const s = await appointment(db, t, r.schedule_item_id);
  if (s.client !== r.client_id || s.revision !== r.revision || !s.day || s.state !== 'open' || (s.starts && s.starts < new Date()))
    deny('CONFLICT', 'The appointment has changed.');
  const key = 'reschedule/'+s.item+'/'+s.revision+'/'+r.contact_id;
  if (reschedule)
    await saveReschedule(db,t,s.client,s.property,s.item,s.revision,r.contact_id,s.title,s.day,preferences);
  const requested = !!(await db.query('SELECT FROM requests WHERE tenant_id=$1 AND client_id=$2 AND submission_key=$3',[t,s.client,key])).rowCount;
  if (confirm && !requested)
    await db.query(
      'INSERT INTO appointment_confirmations(tenant_id,client_id,schedule_item_id,schedule_revision,item_kind,confirmed_by)VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,schedule_item_id,schedule_revision) DO NOTHING',
      [t, r.client_id, s.item, s.revision, s.kind, r.contact_id]
    );
  const confirmed = !!(
    await db.query(
      'SELECT FROM appointment_confirmations WHERE tenant_id=$1 AND schedule_item_id=$2 AND schedule_revision=$3',
      [t, s.item, s.revision]
    )
  ).rowCount;
  return {
    ...(sms ? {} : {brand:await customerBrand(db,t)}), business: cfg.business,
    title: s.title,
    day: s.day,
    startsAt: s.starts?.toISOString() ?? null,
    timezone: s.zone,
    confirmed, rescheduleRequested:requested,
  };
}
export async function yesReply(
  db: PoolClient,
  t: string,
  remote: string,
  sid: string,
  text: string,
  to: string
) {
  if (!/^(yes|c)\s*[.!]?$/i.test(text.trim())) return false;
  const old = (
    await db.query('SELECT accepted FROM notice_sms_answers WHERE tenant_id=$1 AND provider_id=$2', [
      t,
      sid,
    ])
  ).rows[0];
  if (old) return old.accepted;
  const row = (
    await db.query(
      `SELECT d.id FROM service_notice_deliveries d JOIN appointment_notices n ON(n.tenant_id,n.id)=(d.tenant_id,d.notice_id) JOIN schedule_items s ON(s.tenant_id,s.id)=(n.tenant_id,n.schedule_item_id) WHERE d.tenant_id=$1 AND d.channel='sms' AND d.extra->>'smsFrom'=$3 AND d.recipient=$2 AND d.state='sent' AND s.version=n.revision AND s.state='open' AND s.local_day>=(now() AT TIME ZONE s.tzid)::date AND(d.submitted_at IS NULL OR d.submitted_at>now()-interval '30 days') ORDER BY d.submitted_at DESC LIMIT 1`,
      [t, remote, to]
    )
  ).rows[0];
  if (!row) return false;
  await answerAppointment(db, t, row.id, true, true);
  await db.query(
    'INSERT INTO notice_sms_answers(tenant_id,provider_id,remote_address,message_id,accepted)VALUES($1,$2,$3,$4,true) ON CONFLICT DO NOTHING',
    [t, sid, remote, row.id]
  );
  return true;
}

/** A document sender calls this after checking access to the particular revision. */
export async function documentReplyRoute(
  db: PoolClient,
  t: string,
  member: string,
  client: string,
  target: Target,
  kind: 'quote' | 'invoice',
  deliveryId: string,
  subject: string
) {
  const company = (await noticeSettings(db, t)).email;
  const route = await replyDelegate(db, t, kind, member, company, client, undefined, target);
  if (route.delegate)
    await db.query(
      'INSERT INTO document_reply_notices(tenant_id,id,delegate_id,quote_id,invoice_id,subject)VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
      [
        t,
        deliveryId,
        route.delegate,
        kind === 'quote' ? target.id : null,
        kind === 'invoice' ? target.id : null,
        subject,
      ]
    );
  return route.address || undefined;
}
