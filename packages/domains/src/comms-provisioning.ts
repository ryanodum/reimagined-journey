import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { recurringTransaction } from './recurring-transaction.ts';
import { normalizePhoneE164 } from './crm.ts';

export class CommsError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.statusCode = status;
  }
}
const gsmBasic = new Set(
  Array.from(
    '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ\u00a7¿abcdefghijklmnopqrstuvwxyzäöñüà',
  ),
);
const gsmExtended = new Set(Array.from('\f^{}\\[~]|€'));
export function countSmsSegments(body: string) {
  let gsm = true,
    septets = 0;
  for (const ch of body) {
    if (gsmBasic.has(ch)) septets++;
    else if (gsmExtended.has(ch)) septets += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm ? septets <= 160 : body.length <= 70) return 1;
  const capacity = gsm ? 153 : 67;
  let segments = 1,
    used = 0;
  for (const ch of body) {
    const cost = gsm ? (gsmExtended.has(ch) ? 2 : 1) : ch.length;
    if (used + cost > capacity) {
      segments++;
      used = 0;
    }
    used += cost;
  }
  return segments;
}
export function isWithinQuietHours(now: Date, timezone: string, startHour: number, endHour: number) {
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(now),
  );
  return startHour > endHour ? hour >= startHour || hour < endHour : hour >= startHour && hour < endHour;
}
export async function nextSmsWindow(db: PoolClient, t: string, now = new Date()): Promise<Date | null> {
  const {
    rows: [s],
  } = await db.query(
    `SELECT coalesce(s.business_timezone,t.timezone) zone,
    coalesce(s.sms_quiet_hours_enabled,true) enabled,coalesce(s.sms_quiet_start_hour,21) start,coalesce(s.sms_quiet_end_hour,8) AS ending
    FROM tenants t LEFT JOIN communication_settings s ON s.tenant_id=t.id WHERE t.id=$1`,
    [t],
  );
  if (!s?.enabled || !isWithinQuietHours(now, s.zone, s.start, s.ending)) return null;
  return (
    await db.query(
      `SELECT ((local_time::date + CASE WHEN extract(hour FROM local_time)>=$3::int THEN 1 ELSE 0 END
    + make_time($3,0,0)) AT TIME ZONE $2) AS due FROM (SELECT $1::timestamptz AT TIME ZONE $2 AS local_time) x`,
      [now, s.zone, s.ending],
    )
  ).rows[0].due;
}
export async function reserveSmsSegments(db: PoolClient, t: string, segments: number, deliveryId?: string) {
  const {
    rows: [row],
  } = await db.query('SELECT fsm.reserve_sms_segments($1,$2,$3) allowed', [t, segments, deliveryId ?? null]);
  if (row?.allowed !== true)
    throw new CommsError('SMS_QUOTA_EXCEEDED', 'Monthly SMS segment allowance exceeded.', 409);
}
// A direct sender may run inside a business transaction. Commit its charge
// separately so a rollback after provider acceptance cannot erase the reservation.
let meterPool: Pool | undefined;
export async function reserveImmediateSms(db: PoolClient, tenant: string, segments: number, id: string) {
  if (db.getTransactionStatus() === 'I') return reserveSmsSegments(db, tenant, segments, id);
  if (!(await db.query('SELECT 1 WHERE fsm.tenant_id()=$1', [tenant])).rowCount)
    throw new Error('SMS reservation requires the sending tenant context.');
  const connectionString = process.env.FSM_WORKER_DATABASE_URL || process.env.FSM_DATABASE_URL;
  if (!connectionString) throw new Error('SMS metering database is unavailable.');
  meterPool ??= new Pool({ connectionString, max: 4, allowExitOnIdle: true, connectionTimeoutMillis: 5000 });
  await recurringTransaction(meterPool, tenant, async (client) => {
    await client.query("SET LOCAL lock_timeout='5s'");
    await reserveSmsSegments(client, tenant, segments, id);
  });
}
export type SmsReservation = (db: PoolClient, tenant: string, segments: number, id: string) => Promise<void>;
export async function reserveSmsBody(
  db: PoolClient,
  tenant: string,
  id: string,
  body: string,
  reserve: SmsReservation = reserveSmsSegments,
): Promise<boolean> {
  try {
    await reserve(db, tenant, countSmsSegments(body), id);
    return true;
  } catch (err) {
    if (err instanceof CommsError && err.code === 'SMS_QUOTA_EXCEEDED') return false;
    throw err;
  }
}
export async function prepareSms(db: PoolClient, t: string, id: string, recipient: string, body: string) {
  const country = (await db.query('SELECT country FROM tenants WHERE id=$1', [t])).rows[0]?.country;
  let address: string;
  try {
    address = normalizePhoneE164(recipient, country);
  } catch {
    return { error: 'INVALID_RECIPIENT' } as const;
  }
  if (!(await reserveSmsBody(db, t, id, body))) return { error: 'SMS_QUOTA_EXCEEDED' } as const;
  return { address } as const;
}
function encryptionKey() {
  const value = process.env.FSM_COMMS_ENCRYPTION_KEY ?? process.env.FSM_HUB_MAIL_KEY ?? '';
  if (!/^[\da-f]{64}$/i.test(value))
    throw new CommsError('CONFIGURATION', 'Configure a 256-bit messaging encryption key.', 503);
  return Buffer.from(value, 'hex');
}
export function encryptToken(t: string, token: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(t));
  const bytes = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
}
export function decryptToken(t: string, blob: Buffer) {
  const cipher = createDecipheriv('aes-256-gcm', encryptionKey(), blob.subarray(0, 12));
  cipher.setAAD(Buffer.from(t));
  cipher.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([cipher.update(blob.subarray(28)), cipher.final()]).toString();
}
export function platformAddress() {
  const value = (process.env.FSM_PLATFORM_FROM_EMAIL || process.env.FSM_HUB_FROM_EMAIL || '').trim();
  const addr = value.match(/<([^<>]+)>$/)?.[1] ?? value;
  return /^[^\s<>@,]+@[^\s<>@,]+\.[^\s<>@,]+$/.test(addr) ? addr : '';
}
export function platformSender(name: string, address = platformAddress()) {
  const safe =
    name
      .replace(/[<>"\\,\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, 120) || 'Your service team';
  return safe + ' via Fieldwork <' + address + '>';
}
export async function senderSettings(db: PoolClient, t: string) {
  return (
    await db.query(
      `SELECT coalesce(nullif(s.email_sender_name,''),t.display_name) name,s.company_reply_email reply,
    s.twilio_subaccount_sid sid,s.sms_from_e164 phone,s.sms_registration_state state,coalesce(s.sms_registration_details->>'simulator','false')='true' simulated
    FROM tenants t LEFT JOIN communication_settings s ON s.tenant_id=t.id WHERE t.id=$1`,
      [t],
    )
  ).rows[0];
}
export async function providerToken(db: PoolClient, t: string) {
  const blob = (await db.query('SELECT fsm.comms_ciphertext($1) token', [t])).rows[0]?.token;
  return blob ? decryptToken(t, blob) : null;
}
export async function smsUsage(db: PoolClient, t: string) {
  const {
    rows: [r],
  } = await db.query(
    `SELECT date_trunc('month',now())::date::text AS "cycleMonth",p.plan,
    fsm.sms_allowance(p.plan,s.sms_monthly_override) AS "includedSegments",coalesce(s.sms_extra_pack_segments,0) AS "extraPackSegments",
    CASE WHEN s.sms_cycle_month=date_trunc('month',now())::date THEN s.sms_segments_used ELSE 0 END AS "usedSegments",
    CASE WHEN s.sms_cycle_month=date_trunc('month',now())::date THEN s.sms_overage_segments_used ELSE 0 END AS "overageSegments",
    coalesce(s.sms_overage_enabled,false) AS "overageEnabled",coalesce(s.sms_overage_cap_segments,2000) AS "overageCapSegments",
    s.sms_overage_price_id IS NOT NULL AS "meteredBillingEnabled" FROM tenants t LEFT JOIN communication_settings s ON s.tenant_id=t.id
    LEFT JOIN subscriptions p ON p.tenant_id=t.id AND p.valid_during @> now() AND p.state IN('paid','trial') WHERE t.id=$1`,
    [t],
  );
  return {
    ...r,
    meteredBillingConfigured: !!process.env.FSM_STRIPE_SMS_OVERAGE_PRICE_ID?.trim(),
    remainingSegments: Math.max(0, r.includedSegments + r.extraPackSegments - r.usedSegments),
  };
}
export async function readComms(db: PoolClient, t: string) {
  const {
    rows: [r],
  } = await db.query(
    `SELECT coalesce(s.email_sender_name,t.display_name) AS "emailSenderName",coalesce(s.company_reply_email,'') AS "companyReplyEmail",
    CASE WHEN twilio_subaccount_sid IS NOT NULL THEN 'AC…'||right(twilio_subaccount_sid,4) END AS "maskedSid",sms_from_e164 AS "smsFromE164",
    coalesce(sms_registration_type,'none') AS "registrationType",coalesce(sms_registration_state,'not_started') AS "registrationState",
    coalesce(sms_registration_details,'{}')-'operation'-'leaseUntil' AS "registrationDetails",coalesce(sms_quiet_hours_enabled,true) AS "smsQuietHoursEnabled",
    coalesce(sms_quiet_start_hour,21) AS "smsQuietStartHour",coalesce(sms_quiet_end_hour,8) AS "smsQuietEndHour",
    coalesce(s.business_timezone,t.timezone) AS timezone FROM tenants t LEFT JOIN communication_settings s ON s.tenant_id=t.id WHERE t.id=$1`,
    [t],
  );
  return {
    ...r,
    platformEmailReady: !!(platformAddress() && process.env.RESEND_API_KEY),
    usage: await smsUsage(db, t),
  };
}
export async function ensureSettings(db: PoolClient, t: string) {
  await db.query(
    `INSERT INTO communication_settings(tenant_id,company_reply_email,business_timezone) SELECT id,'',timezone FROM tenants
    WHERE id=$1 ON CONFLICT(tenant_id) DO NOTHING`,
    [t],
  );
}
export async function updateComms(db: PoolClient, t: string, v: Record<string, unknown>) {
  const fields: Record<string, string> = {
    emailSenderName: 'email_sender_name',
    companyReplyEmail: 'company_reply_email',
    smsQuietHoursEnabled: 'sms_quiet_hours_enabled',
    smsQuietStartHour: 'sms_quiet_start_hour',
    smsQuietEndHour: 'sms_quiet_end_hour',
    smsOverageEnabled: 'sms_overage_enabled',
  };
  const values: unknown[] = [t],
    sets: string[] = [];
  for (const [k, val] of Object.entries(v)) {
    const ok =
      k === 'emailSenderName'
        ? typeof val === 'string' && val.trim().length > 0 && val.length <= 120 && !/[<>\r\n]/.test(val)
        : k === 'companyReplyEmail'
          ? typeof val === 'string' &&
            val.length <= 254 &&
            (!val || /^[^\s<>,@]+@[^\s<>,@]+\.[^\s<>,@]+$/.test(val))
          : k.endsWith('Hour')
            ? Number.isInteger(val) && Number(val) >= 0 && Number(val) <= 23
            : typeof val === 'boolean';
    if (!Object.hasOwn(fields, k) || !ok)
      throw new CommsError('INVALID_INPUT', 'Invalid communication setting.');
    values.push(typeof val === 'string' ? val.trim() : val);
    sets.push(fields[k] + '=$' + values.length);
  }
  if (!sets.length) throw new CommsError('INVALID_INPUT', 'Choose settings to update.');
  await ensureSettings(db, t);
  if (v.smsOverageEnabled !== undefined) {
    const price = process.env.FSM_STRIPE_SMS_OVERAGE_PRICE_ID?.trim() || null;
    if (v.smsOverageEnabled && !price && !(await smsUsage(db, t)).extraPackSegments)
      throw new CommsError(
        'BILLING_REQUIRED',
        'Configure SMS overage billing or purchase an SMS pack first.',
      );
    values.push(v.smsOverageEnabled ? price : null);
    sets.push('sms_overage_price_id=$' + values.length);
  }
  await db.query('UPDATE communication_settings SET ' + sets.join(',') + ' WHERE tenant_id=$1', values);
  return readComms(db, t);
}

export type CommsTransaction = <T>(work: (db: PoolClient) => Promise<T>) => Promise<T>;
type RegistrationType = 'a2p_10dlc' | 'toll_free';
type Auth = { sid: string; token: string };
const core = 'https://api.twilio.com/2010-04-01/Accounts';
const messaging = 'https://messaging.twilio.com/v1';
const trust = 'https://trusthub.twilio.com/v1';
function simulator() {
  const mode = process.env.FSM_QUOTE_MESSAGES_MODE ?? 'simulator';
  if (mode === 'production') return false;
  if (process.env.NODE_ENV === 'production' || mode !== 'simulator')
    throw new CommsError('CONFIGURATION', 'Select a messaging transport.', 503);
  return true;
}
async function twilio(auth: Auth, url: string, input?: Record<string, string | string[]>) {
  const body = new URLSearchParams();
  for (const [k, value] of Object.entries(input ?? {})) for (const v of [value].flat()) body.append(k, v);
  const response = await fetch(url, {
    method: input ? 'POST' : 'GET',
    body: input ? body : undefined,
    redirect: 'error',
    headers: { authorization: 'Basic ' + Buffer.from(auth.sid + ':' + auth.token).toString('base64') },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok)
    throw new CommsError(
      'TWILIO_ERROR',
      'Twilio could not complete this operation (HTTP ' + response.status + ').',
      502,
    );
  return await response.json();
}
function registrationType(value: unknown): RegistrationType {
  if (value !== 'a2p_10dlc' && value !== 'toll_free')
    throw new CommsError('INVALID_INPUT', 'Choose a registration type.');
  return value;
}
// Claim before contacting the provider. Persist each completed resource so retries can resume.
async function providerWork(
  tx: CommsTransaction,
  t: string,
  work: (
    checkpoint: (v: Record<string, unknown>) => Promise<void>,
    row: Record<string, any>,
  ) => Promise<void>,
) {
  const operation = randomBytes(16).toString('hex');
  const row = await tx(async (db) => {
    await ensureSettings(db, t);
    const r = (
      await db.query(
        `UPDATE communication_settings SET sms_registration_details=sms_registration_details||
      jsonb_build_object('operation',$2::text,'leaseUntil',now()+interval '5 minutes') WHERE tenant_id=$1 AND
      (sms_registration_details->>'operation' IS NULL OR (sms_registration_details->>'leaseUntil')::timestamptz < now())
      RETURNING twilio_subaccount_sid sid,sms_from_e164 phone,sms_registration_type type,sms_registration_state state,sms_registration_details details`,
        [t, operation],
      )
    ).rows[0];
    if (!r) throw new CommsError('BUSY', 'Another messaging operation is in progress.', 409);
    return { ...r, token: r.sid ? await providerToken(db, t) : null };
  });
  const checkpoint = async (v: Record<string, unknown>) => {
    await tx(async (db) => {
      const result = await db.query(
        `UPDATE communication_settings SET twilio_subaccount_sid=coalesce($3,twilio_subaccount_sid),
        sms_from_e164=coalesce($4,sms_from_e164),
        sms_registration_type=coalesce($5,sms_registration_type),
        sms_registration_details=(sms_registration_details - $7::text[]) || $6::jsonb WHERE tenant_id=$1 AND sms_registration_details->>'operation'=$2`,
        [t, operation, v.sid, v.phone, v.type, JSON.stringify(v.details ?? {}), v.removeKeys ?? []],
      );
      if (!result.rowCount) throw new CommsError('CONFLICT', 'Messaging configuration changed.', 409);
      if (v.state) await db.query('SELECT fsm.set_sms_registration_state($1,$2,$3)', [t, operation, v.state]);
      if (v.token)
        await db.query('UPDATE communication_settings SET twilio_auth_token_enc=$2 WHERE tenant_id=$1', [
          t,
          encryptToken(t, String(v.token)),
        ]);
    });
  };
  try {
    await work(checkpoint, row);
  } finally {
    await tx((db) =>
      db.query(
        "UPDATE communication_settings SET sms_registration_details=sms_registration_details-'operation'-'leaseUntil' WHERE tenant_id=$1 AND sms_registration_details->>'operation'=$2",
        [t, operation],
      ),
    );
  }
  return tx((db) => readComms(db, t));
}
export async function provisionTwilio(tx: CommsTransaction, t: string, value: unknown) {
  const type = registrationType(value ?? 'a2p_10dlc'),
    sim = simulator();
  encryptionKey();
  return providerWork(tx, t, async (save, r) => {
    if (r.sid && r.details.simulator !== sim)
      throw new CommsError('CONFLICT', 'Messaging transport differs from the existing subaccount.', 409);
    if (r.phone) {
      if (type !== r.type)
        throw new CommsError('CONFLICT', 'The provisioned number uses a different registration type.', 409);
      return;
    }
    let auth: Auth = { sid: r.sid, token: r.token };
    const hash = createHash('sha256').update(t).digest('hex');
    if (!auth.sid) {
      if (sim) auth = { sid: 'AC' + hash.slice(0, 32), token: 'sim-' + hash };
      else {
        const master = {
          sid: process.env.FSM_TWILIO_MASTER_SID ?? '',
          token: process.env.FSM_TWILIO_MASTER_TOKEN ?? '',
        };
        if (!/^AC[a-f0-9]{32}$/i.test(master.sid) || !master.token)
          throw new CommsError('CONFIGURATION', 'Configure the platform Twilio account.', 503);
        const name = 'Fieldwork ' + t;
        const existing = await twilio(master, core + '.json?FriendlyName=' + encodeURIComponent(name));
        let sub =
          existing.accounts?.find((a: { friendly_name: string }) => a.friendly_name === name) ??
          (await twilio(master, core + '.json', { FriendlyName: name }));
        if (sub.sid && !sub.auth_token)
          sub = await twilio(master, core + '/' + encodeURIComponent(sub.sid) + '.json');
        auth = { sid: sub.sid, token: sub.auth_token };
        if (!auth.sid || !auth.token)
          throw new CommsError('TWILIO_ERROR', 'Subaccount credentials unavailable.', 502);
      }
      await save({ ...auth, type, state: 'draft', details: { simulator: sim } });
    }
    const account = core + '/' + auth.sid;
    let phone: string, numberSid: string;
    if (sim) {
      phone =
        (type === 'toll_free' ? '+1800' : '+1802') +
        String(2000000 + (parseInt(hash.slice(0, 9), 16) % 8000000));
      numberSid = 'PN' + hash.slice(0, 32);
    } else {
      const inbox = new URL(
        '/webhooks/service-notices/inbound/' + t,
        process.env.FSM_PUBLIC_WEBHOOK_ORIGIN || process.env.FSM_QUOTE_WEBHOOK_ORIGIN,
      );
      if (inbox.protocol !== 'https:')
        throw new CommsError('CONFIGURATION', 'Configure an HTTPS messaging webhook origin.', 503);
      let number = (await twilio(auth, account + '/IncomingPhoneNumbers.json?PageSize=1'))
        .incoming_phone_numbers?.[0];
      if (!number) {
        const available = await twilio(
          auth,
          account +
            '/AvailablePhoneNumbers/US/' +
            (type === 'toll_free' ? 'TollFree' : 'Local') +
            '.json?SmsEnabled=true&PageSize=1',
        );
        const candidate = available.available_phone_numbers?.[0]?.phone_number;
        if (!candidate) throw new CommsError('UNAVAILABLE', 'No SMS number is available.', 409);
        number = await twilio(auth, account + '/IncomingPhoneNumbers.json', {
          PhoneNumber: candidate,
          SmsUrl: inbox.href,
          SmsMethod: 'POST',
        });
      }
      phone = number.phone_number;
      numberSid = number.sid;
    }
    await save({ phone, type, state: sim ? 'verified' : 'draft', details: { numberSid, simulator: sim } });
  });
}
function stringField(v: Record<string, unknown>, key: string, max = 300) {
  const s = v[key];
  if (typeof s !== 'string' || !s.trim() || s.length > max)
    throw new CommsError('INVALID_INPUT', 'Check ' + key + '.');
  return s.trim();
}
function httpsField(v: Record<string, unknown>, k: string) {
  const s = stringField(v, k, 2048);
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' && !u.username && !u.password) return u.href;
  } catch {}
  throw new CommsError('INVALID_INPUT', 'Enter an HTTPS URL for ' + k + '.');
}
export async function submitRegistration(tx: CommsTransaction, t: string, v: Record<string, unknown>) {
  const type = registrationType(v.registrationType),
    name = stringField(v, 'legalName'),
    ein = stringField(v, 'businessId').replace(/[- ]/g, '');
  const email = stringField(v, 'contactEmail'),
    phone = normalizePhoneE164(stringField(v, 'contactPhone')),
    address = stringField(v, 'businessAddress'),
    optIn = stringField(v, 'optInDescription', 2048);
  const samples = v.sampleMessages;
  if (
    !/^\d{9}$/.test(ein) ||
    !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email) ||
    !Array.isArray(samples) ||
    samples.length !== 2 ||
    !samples.every((x) => typeof x === 'string' && x.trim() && x.length <= 1024)
  )
    throw new CommsError('INVALID_INPUT', 'Check the EIN, email and two message samples.');
  const sim = simulator();
  return providerWork(tx, t, async (save, r) => {
    if (!r.phone || r.type !== type || r.details.simulator !== sim)
      throw new CommsError('CONFLICT', 'Provision the matching number first.', 409);
    if (r.state === 'submitted' || (r.state === 'verified' && r.details.legalName)) return;
    const auth: Auth = { sid: r.sid, token: r.token };
    const details = {
      legalName: name,
      einLast4: ein.slice(-4),
      businessAddress: address,
      contactEmail: email,
      contactPhone: phone,
      sampleMessages: samples,
      optInDescription: optIn,
    };
    if (sim) {
      await save({
        state: 'submitted',
        details: { ...details, [type === 'toll_free' ? 'verificationSid' : 'campaignSid']: 'sim-' + t },
      });
      return;
    }
    const website = httpsField(v, 'website'),
      city = stringField(v, 'city'),
      region = stringField(v, 'region'),
      postal = stringField(v, 'postalCode'),
      first = stringField(v, 'firstName'),
      last = stringField(v, 'lastName'),
      privacy = httpsField(v, 'privacyUrl'),
      terms = httpsField(v, 'termsUrl');
    const saved = r.details;
    if (r.state === 'rejected' && type === 'a2p_10dlc') {
      const rejected = saved.rejectionReason === 'Brand registration rejected';
      const keys = rejected
        ? [
            'profileSid',
            'businessSid',
            'representativeSid',
            'addressSid',
            'documentSid',
            'businessAssignment',
            'repAssignment',
            'addressAssignment',
            'primaryAssignment',
            'productSid',
            'messagingProfileSid',
            'productInfoAssignment',
            'productProfileAssignment',
            'profileReview',
            'productReview',
            'brandSid',
            'campaignSid',
          ]
        : ['campaignSid'];
      await save({ state: 'draft', removeKeys: [...keys, 'rejectionReason'] });
      for (const key of keys) delete saved[key];
    }
    const resource = async (key: string, url: string, fields: Record<string, string | string[]>) => {
      if (!saved[key]) {
        const result = await twilio(auth, url, fields);
        if (!result.sid) throw new CommsError('TWILIO_ERROR', 'Missing provider reference.', 502);
        await save({ details: { [key]: result.sid } });
        saved[key] = result.sid;
      }
      return saved[key] as string;
    };
    if (type === 'toll_free') {
      const url = messaging + '/Tollfree/Verifications';
      const fields = {
        BusinessName: name,
        BusinessWebsite: website,
        BusinessStreetAddress: address,
        BusinessCity: city,
        BusinessStateProvinceRegion: region,
        BusinessPostalCode: postal,
        BusinessCountry: 'US',
        BusinessContactFirstName: first,
        BusinessContactLastName: last,
        BusinessContactEmail: email,
        BusinessContactPhone: phone,
        NotificationEmail: email,
        UseCaseCategories: 'CUSTOMER_CARE',
        UseCaseSummary: optIn,
        ProductionMessageSample: samples.join('\n'),
        OptInImageUrls: httpsField(v, 'optInProofUrl'),
        OptInType: 'WEB_FORM',
        MessageVolume: '1,000',
        TollfreePhoneNumberSid: r.details.numberSid,
        BusinessRegistrationNumber: ein,
        BusinessRegistrationAuthority: 'EIN',
        BusinessRegistrationCountry: 'US',
        BusinessRegistrationPhoneNumber: phone,
        BusinessType: 'PRIVATE_PROFIT',
        PrivacyPolicyUrl: privacy,
        TermsAndConditionsUrl: terms,
      };
      const sid =
        r.state === 'rejected' && saved.verificationSid
          ? (
              await twilio(auth, url + '/' + saved.verificationSid, {
                ...fields,
                EditReason: 'Updated registration information',
              })
            ).sid
          : await resource('verificationSid', url, fields);
      await save({
        state: 'submitted',
        details: { ...details, verificationSid: sid, rejectionReason: null },
      });
      return;
    }
    const primary = process.env.FSM_TWILIO_PRIMARY_PROFILE_SID;
    if (!primary || !/^BU[a-f0-9]{32}$/i.test(primary))
      throw new CommsError('CONFIGURATION', 'Configure the platform Trust Hub primary profile.', 503);
    const notifications = process.env.FSM_TWILIO_NOTIFICATION_EMAIL || platformAddress();
    if (!notifications)
      throw new CommsError('CONFIGURATION', 'Configure a platform notification email.', 503);
    const bundle = await resource('profileSid', trust + '/CustomerProfiles', {
      FriendlyName: name,
      Email: notifications,
      PolicySid: 'RNdfbf3fae0e1107f8aded0e7cead80bf5',
    });
    const profileUrl = trust + '/CustomerProfiles/' + bundle;
    const user = (key: string, type: string, attributes: Record<string, string>) =>
      resource(key, trust + '/EndUsers', {
        FriendlyName: name,
        Type: type,
        Attributes: JSON.stringify(attributes),
      });
    const biz = await user('businessSid', 'customer_profile_business_information', {
      business_identity: 'direct_customer',
      business_industry: stringField(v, 'industry'),
      business_name: name,
      business_regions_of_operation: 'USA_AND_CANADA',
      business_registration_identifier: 'EIN',
      business_registration_number: ein,
      business_type: stringField(v, 'businessType'),
      website_url: website,
    });
    const rep = await user('representativeSid', 'authorized_representative_1', {
      first_name: first,
      last_name: last,
      email,
      phone_number: phone,
      job_position: stringField(v, 'jobPosition'),
      business_title: stringField(v, 'businessTitle'),
    });
    const addr = await resource('addressSid', core + '/' + auth.sid + '/Addresses.json', {
      CustomerName: name,
      Street: address,
      City: city,
      Region: region,
      PostalCode: postal,
      IsoCountry: 'US',
    });
    const doc = await resource('documentSid', trust + '/SupportingDocuments', {
      FriendlyName: name,
      Type: 'customer_profile_address',
      Attributes: JSON.stringify({ address_sids: addr }),
    });
    for (const [key, id] of Object.entries({ business: biz, rep, address: doc, primary }))
      await resource(key + 'Assignment', profileUrl + '/EntityAssignments', { ObjectSid: id });
    const product = await resource('productSid', trust + '/TrustProducts', {
      FriendlyName: name,
      Email: notifications,
      PolicySid: 'RNb0d4771c2c98518d916a3d4cd70a8f8b',
    });
    const productUrl = trust + '/TrustProducts/' + product;
    const info = await user('messagingProfileSid', 'us_a2p_messaging_profile_information', {
      company_type: 'private',
    });
    await resource('productInfoAssignment', productUrl + '/EntityAssignments', { ObjectSid: info });
    await resource('productProfileAssignment', productUrl + '/EntityAssignments', { ObjectSid: bundle });
    for (const [key, url] of [
      ['profileReview', profileUrl],
      ['productReview', productUrl],
    ])
      await resource(key, url, { Status: 'pending-review' });
    await resource('brandSid', messaging + '/a2p/BrandRegistrations', {
      CustomerProfileBundleSid: bundle,
      A2PProfileBundleSid: product,
      SkipAutomaticSecVet: 'true',
    });
    const service = await resource('serviceSid', messaging + '/Services', { FriendlyName: name });
    await resource('serviceNumber', messaging + '/Services/' + service + '/PhoneNumbers', {
      PhoneNumberSid: r.details.numberSid,
    });
    await save({ state: 'submitted', details: { ...details, privacyUrl: privacy, termsUrl: terms } });
  });
}
export async function syncRegistration(tx: CommsTransaction, t: string) {
  return providerWork(tx, t, async (save, r) => {
    if (r.state !== 'submitted') return;
    if (r.details.simulator !== simulator())
      throw new CommsError('CONFLICT', 'Messaging transport differs from the registration.', 409);
    if (simulator()) {
      await save({ state: 'verified' });
      return;
    }
    const auth = { sid: r.sid, token: r.token },
      d = r.details;
    let state: string;
    if (r.type === 'toll_free')
      state = (await twilio(auth, messaging + '/Tollfree/Verifications/' + d.verificationSid)).status;
    else {
      const path = messaging + '/Services/' + d.serviceSid + '/Compliance/Usa2p';
      if (!d.campaignSid) {
        const brand = await twilio(auth, messaging + '/a2p/BrandRegistrations/' + d.brandSid);
        if (brand.status === 'FAILED') {
          await save({ state: 'rejected', details: { rejectionReason: 'Brand registration rejected' } });
          return;
        }
        if (brand.status !== 'APPROVED') return;
        const campaign = await twilio(auth, path, {
          BrandRegistrationSid: d.brandSid,
          UsAppToPersonUsecase: 'CUSTOMER_CARE',
          Description: d.optInDescription,
          MessageFlow: d.optInDescription,
          MessageSamples: d.sampleMessages,
          HasEmbeddedLinks: 'true',
          HasEmbeddedPhone: 'true',
          PrivacyPolicyUrl: d.privacyUrl,
          TermsAndConditionsUrl: d.termsUrl,
        });
        if (!campaign.sid) throw new CommsError('TWILIO_ERROR', 'Missing campaign reference.', 502);
        await save({ details: { campaignSid: campaign.sid } });
        return;
      }
      state = (await twilio(auth, path + '/' + d.campaignSid)).campaign_status;
    }
    if (['VERIFIED', 'TWILIO_APPROVED'].includes(state)) await save({ state: 'verified' });
    if (['FAILED', 'REJECTED', 'TWILIO_REJECTED'].includes(state))
      await save({ state: 'rejected', details: { rejectionReason: state } });
  });
}
