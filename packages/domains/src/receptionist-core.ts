import {
  randomUUID,
  randomBytes,
  createHash,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual
} from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, type TrustedPolicyContext, type AccountState } from '../../policy/src/index.ts';
import rules from '../../../architecture/authorization.json' with { type: 'json' };
import { localKey, telephonyMode } from '../../connectors/src/telephony.ts';
export class VoiceError extends Error {
  code: 'INVALID_INPUT' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT';
  constructor(code: VoiceError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
export function fail(code: VoiceError['code'], message: string): never {
  throw new VoiceError(code, message);
}
export function phone(n: string) {
  if (typeof n !== 'string' || !/^\+[1-9]\d{7,14}$/.test(n))
    fail('INVALID_INPUT', 'Use an international phone number.');
  return n;
}
export const sha = (v: string) => createHash('sha256').update(v).digest();
export async function contentKey(db: PoolClient, t: string) {
  if (process.env.NODE_ENV !== 'production' && process.env.FSM_TELEPHONY_MODE !== 'production')
    return createHash('sha256')
      .update('voice-content')
      .update(await localKey(db, t))
      .digest();
  const k = Buffer.from(process.env.FSM_COMMS_VAULT_KEY ?? '', 'base64');
  if (k.length !== 32) throw new Error('Configure a 32-byte communication encryption key');
  return k;
}
export async function seal(db: PoolClient, t: string, id: string, text: string) {
  const iv = randomBytes(12),
    c = createCipheriv('aes-256-gcm', await contentKey(db, t), iv);
  c.setAAD(Buffer.from(t + '/' + id));
  const result = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), result]);
}
export async function reveal(db: PoolClient, t: string, id: string, bytes: Buffer) {
  const c = createDecipheriv('aes-256-gcm', await contentKey(db, t), bytes.subarray(0, 12));
  c.setAAD(Buffer.from(t + '/' + id));
  c.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([c.update(bytes.subarray(28)), c.final()]).toString('utf8');
}
export interface Binding {
  id: string;
  state: string;
  remote_address: string;
  provider_session_id: string;
  channel: 'voice' | 'sms';
  cycle_id: string;
  client_id: string | null;
  recognized_contact: string | null;
  caller_verified: boolean;
  number_id: string;
  greeting_snapshot: string;
  greeting_id: string | null;
  stream_hash: Buffer | null;
  stream_expires: Date;
  started_at: Date;
  booking_visit_id: string | null;
  intake_request_id: string | null;
  is_test: boolean;
  voice_settings: { voice: string; ambient: string | null; delay: number };
}
export interface Settings {
  number_id: string;
  form_id: string | null;
  fallback_greeting: string;
  callback_owner: string | null;
  recovery_enabled: boolean;
  record_calls: boolean;
  pause_at_cap: boolean;
  timezone: string;
  voice_enabled: boolean;
  sms_enabled: boolean;
  voice_name: string;
  background_sound: string | null;
  answer_delay_seconds: number;
  number: string;
  purpose: string;
  forward: string | null;
  route: string;
  reschedule_enabled: boolean;
  cancel_enabled: boolean;
}
export async function configuration(db: PoolClient, t: string, to?: string) {
  const row = (
    await db.query<Settings>(
      `SELECT s.*,n.e164 number,n.provisioned_for purpose,n.forward_to_e164 forward,n.inbound_target route FROM receptionist_settings s JOIN phone_numbers n ON (n.tenant_id,n.id)=(s.tenant_id,s.number_id) WHERE s.tenant_id=$1 AND n.registration_state='verified' AND ($2::text IS NULL OR n.e164=$2)`,
      [t, to ?? null]
    )
  ).rows[0];
  if (!row) fail('NOT_FOUND', 'Verified telephone configuration unavailable.');
  return row;
}
export async function conv(db: PoolClient, t: string, id: string) {
  const row = (
    await db.query<Binding>('SELECT * FROM receptionist_conversations WHERE tenant_id=$1 AND id=$2', [
      t,
      id
    ])
  ).rows[0];
  if (!row) fail('NOT_FOUND', 'Conversation unavailable.');
  return row;
}
export async function accountFor(db: PoolClient, t: string) {
  const r = (
    await db.query<{ account: AccountState; at: Date }>(
      `SELECT statement_timestamp() at,jsonb_build_object('id',t.id,'access',t.access_state,'channel',t.channel,'country',t.country,'subscription',jsonb_build_object('plan',s.plan,'status',s.state,'startsAt',lower(s.valid_during),'endsAt',upper(s.valid_during),'customAgreement',CASE WHEN s.plan='Custom' THEN jsonb_build_object('signed',s.signed_contract_ref IS NOT NULL,'basePlan',s.custom_base_plan,'seats',s.included_seats) END),'addons',coalesce((SELECT jsonb_agg(jsonb_build_object('name',a.addon,'startsAt',lower(a.effective_during),'endsAt',upper(a.effective_during))) FROM addon_subscriptions a WHERE a.tenant_id=t.id AND a.effective_during @> now()),'[]')) account FROM tenants t JOIN subscriptions s ON s.tenant_id=t.id AND s.valid_during @> now() WHERE t.id=$1`,
      [t]
    )
  ).rows[0];
  if (!r) fail('FORBIDDEN', 'No active subscription.');
  return r;
}
const agentFeatures = [
  'AP-066',
  'AP-067',
  'AP-072',
  'AP-073',
  'AP-074',
  'AP-075',
  'AP-076',
  'AP-077',
  'AP-078'
] as const;
type AgentFeature = (typeof agentFeatures)[number];
export async function agentPolicy(
  db: PoolClient,
  t: string,
  id: string,
  feature: AgentFeature,
  state: string,
  communication?: { purposeAllowed: boolean; optedOut: boolean; verifiedSender: boolean }
) {
  const { account, at } = await accountFor(db, t);
  const until = new Date(at.valueOf() + 60000).toISOString(),
    b = rules.bindings[feature];
  const p: TrustedPolicyContext = {
    asOf: at.toISOString(),
    transport: 'authenticated_service',
    account,
    principal: {
      tenantId: t,
      id,
      kind: 'receptionist_agent',
      active: true,
      targetIds: [id],
      featureScopes: agentFeatures,
      expiresAt: until
    },
    grants: [{ resource: b.resource, action: b.action, scope: 'all', effect: 'allow' }],
    evidence: {
      transition: { expected: state, current: state, permitted: true },
      delegated: { tenantId: t, targetId: id, purpose: 'receptionist', active: true, expiresAt: until },
      communication
    }
  };
  const r = authorize(p, {
    featureId: feature,
    surface: 'ai_tool',
    operation: feature === 'AP-072' ? 'read' : 'write',
    target: { tenantId: t, id }
  });
  if (!r.allowed) fail('FORBIDDEN', 'Receptionist access is unavailable.');
  return account;
}
export async function appendTurn(
  db: PoolClient,
  t: string,
  id: string,
  key: string,
  speaker: 'caller' | 'assistant' | 'tool' | 'staff',
  text: string,
  offset?: number
) {
  if (!text || text.length > 16000 || key.length > 190)
    fail('INVALID_INPUT', 'Invalid conversation turn.');
  await db.query(
    `INSERT INTO receptionist_turns(tenant_id,conversation_id,sequence,speaker,transcript_ciphertext,audio_offset_ms,recorded_at,event_key) SELECT $1,$2,coalesce(max(sequence),-1)+1,$3,$4,$5,now(),$6 FROM receptionist_turns WHERE tenant_id=$1 AND conversation_id=$2 ON CONFLICT(tenant_id,conversation_id,event_key) DO NOTHING`,
    [t, id, speaker, await seal(db, t, id, text), offset ?? null, key]
  );
}
export const receptionistAllowance = (tier: string) => tier === 'Plus' ? 300 : 100;

export async function currentCycle(db: PoolClient, t: string, plan: string) {
  const allowance = receptionistAllowance(plan);
  let cycle = (
    await db.query<{ id: string; used_count: number; included_count: number | null }>(
      'SELECT id,used_count,included_count FROM receptionist_cycles WHERE tenant_id=$1 AND starts_at<=now() AND ends_at>now() ORDER BY starts_at DESC LIMIT 1 FOR UPDATE',
      [t]
    )
  ).rows[0];
  if (cycle) {
    if (cycle.included_count === null) {
      await db.query('UPDATE receptionist_cycles SET included_count=$3 WHERE tenant_id=$1 AND id=$2',
        [t, cycle.id, allowance]);
      cycle.included_count = allowance;
    }
    return { ...cycle, included_count: cycle.included_count };
  }
  cycle = (
    await db.query<{ id: string; used_count: number; included_count: number }>(
      `WITH a AS (SELECT lower(s.valid_during) anchor FROM subscriptions s WHERE s.tenant_id=$1 AND s.valid_during @> now()), i AS (SELECT b.* FROM a CROSS JOIN LATERAL fsm.receptionist_cycle_bounds(a.anchor,now()) b) INSERT INTO receptionist_cycles(tenant_id,starts_at,ends_at,included_count,overage_minor,currency) SELECT $1,starts_at,ends_at,$2,79,'USD' FROM i ON CONFLICT(tenant_id,starts_at) DO UPDATE SET included_count=coalesce(receptionist_cycles.included_count,excluded.included_count) RETURNING id,used_count,included_count`,
      [t, allowance]
    )
  ).rows[0];
  if (!cycle) fail('FORBIDDEN', 'Billing cycle unavailable.');
  return { ...cycle, included_count: cycle.included_count ?? allowance };
}
export async function startCall(
  db: PoolClient,
  t: string,
  to: string,
  from: string,
  sid: string,
  channel: 'voice' | 'sms' = 'voice',
  ringGroupFallback = false
) {
  phone(to);
  phone(from);
  if (!/^[A-Za-z0-9:_+-]{5,180}$/.test(sid)) fail('INVALID_INPUT', 'Invalid provider session.');
  const settings = await configuration(db, t, to);
  if (
    (channel === 'voice' && settings.route !== 'receptionist' && !(ringGroupFallback && settings.route === 'ring_group')) ||
    !(channel === 'voice' ? settings.voice_enabled : settings.sms_enabled)
  )
    return {
      active: false,
      message: settings.fallback_greeting,
      forward: settings.route === 'forward' ? settings.forward : null,
      id: null,
      token: null,
      voice: settings.voice_name,
      delay: 0
    };
  const existing = (
    await db.query<Binding>(
      'SELECT * FROM receptionist_conversations WHERE tenant_id=$1 AND channel=$2 AND provider_session_id=$3',
      [t, channel, sid]
    )
  ).rows[0];
  const id = existing?.id ?? randomUUID();
  const account = await agentPolicy(
    db,
    t,
    id,
    channel === 'voice' ? 'AP-066' : 'AP-067',
    existing?.state ?? 'offered'
  );
  const tier = account.subscription?.customAgreement?.basePlan ?? account.subscription?.plan ?? '';
  // Deterministically re-issue the same short-lived stream ticket only for the authenticated provider call.
  const key = await contentKey(db, t);
  const token = createHash('sha256')
    .update(key)
    .update('stream/' + t + '/' + sid + '/' + id)
    .digest('hex');
  if (existing) {
    const active =
      ['offered', 'engaged'].includes(existing.state) &&
      existing.stream_expires > new Date() &&
      existing.remote_address === from;
    return {
      id,
      active,
      token: active ? token : null,
      message: existing.greeting_snapshot,
      forward: null,
      voice: existing.voice_settings.voice,
      delay: existing.voice_settings.delay
    };
  }
  const cycle = await currentCycle(db, t, tier);
  const isTest = !!(
    await db.query('SELECT FROM receptionist_test_numbers WHERE tenant_id=$1 AND e164=$2', [t, from])
  ).rowCount;
  const reserved = (
    await db.query<{ n: number }>(
      "SELECT count(*)::int n FROM receptionist_conversations WHERE tenant_id=$1 AND cycle_id=$2 AND state='offered' AND stream_expires>now() AND NOT is_test",
      [t, cycle.id]
    )
  ).rows[0].n;
  const paused =
    !isTest && settings.pause_at_cap && cycle.used_count + reserved >= cycle.included_count;
  await agentPolicy(db, t, id, 'AP-072', 'offered');
  const contacts = (
    await db.query<{ id: string; client_id: string }>(
      `SELECT DISTINCT c.id,c.client_id FROM contacts c JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id) JOIN clients cl ON(cl.tenant_id,cl.id)=(c.tenant_id,c.client_id) WHERE c.tenant_id=$1 AND m.kind='phone' AND m.normalized_value=$2 AND cl.archived_at IS NULL LIMIT 2`,
      [t, from]
    )
  ).rows;
  const contact = contacts.length === 1 ? contacts[0] : null;
  const greeting = (
    await db.query<{ id: string; greeting: string }>(
      `WITH x AS (SELECT now() AT TIME ZONE $2 ts) SELECT g.id,g.greeting FROM receptionist_greetings g,x WHERE tenant_id=$1 AND audience IN ('all',$3) AND CASE WHEN g.local_starts>g.local_ends AND x.ts::time<g.local_ends THEN extract(isodow FROM x.ts-interval '1 day')::int ELSE extract(isodow FROM x.ts)::int END=ANY(g.local_weekdays) AND (g.local_starts=g.local_ends OR CASE WHEN local_starts<local_ends THEN x.ts::time>=local_starts AND x.ts::time<local_ends ELSE x.ts::time>=local_starts OR x.ts::time<local_ends END) ORDER BY priority LIMIT 1`,
      [t, settings.timezone, contact ? 'known' : 'unknown']
    )
  ).rows[0];
  const message = paused
      ? settings.fallback_greeting
      : (greeting?.greeting ?? 'Thank you for calling. How can we help?') +
        (channel === 'voice' && settings.record_calls
          ? ' To consent to recording, press star. You can continue without recording.'
          : ''),
    voice = settings.voice_name,
    delay = settings.answer_delay_seconds;
  await db.query(
    `INSERT INTO receptionist_conversations(tenant_id,id,provider_session_id,channel,cycle_id,number_id,remote_address,client_id,recognized_contact,is_test,state,started_at,stream_expires,stream_hash,greeting_id,greeting_snapshot,voice_settings) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now(),now()+interval '5 minutes',$12,$13,$14,$15)`,
    [
      t,
      id,
      sid,
      channel,
      cycle.id,
      settings.number_id,
      from,
      contact?.client_id,
      contact?.id,
      isTest,
      paused ? 'paused' : 'offered',
      paused ? null : sha(token),
      greeting?.id,
      message,
      { voice, ambient: settings.background_sound, delay }
    ]
  );
  await appendTurn(db, t, id, 'greeting', 'assistant', message);
  return { id, token: paused ? null : token, active: !paused, message, forward: null, voice, delay };
}
export async function verifyStream(db: PoolClient, t: string, id: string, token: string, sid: string) {
  const c = await conv(db, t, id);
  if (
    !c.stream_hash ||
    !['offered', 'engaged'].includes(c.state) ||
    c.stream_expires <= new Date() ||
    c.provider_session_id !== sid ||
    !timingSafeEqual(sha(token), c.stream_hash)
  )
    fail('FORBIDDEN', 'Stream admission expired.');
  return c;
}
export async function engage(db: PoolClient, t: string, c: Binding) {
  if (c.state === 'engaged') return;
  if (c.state !== 'offered' || c.stream_expires <= new Date())
    fail('CONFLICT', 'This conversation is closed.');
  const ac = await agentPolicy(db, t, c.id, c.channel === 'voice' ? 'AP-066' : 'AP-067', c.state);
  const tier = ac.subscription?.customAgreement?.basePlan ?? ac.subscription?.plan;
  if (!c.is_test) {
    const liveCycle = await currentCycle(db, t, tier ?? '');
    const settings = await configuration(db, t);
    if (settings.pause_at_cap && liveCycle.used_count >= liveCycle.included_count)
      fail('CONFLICT', 'The conversation allowance has been reached.');
    if (c.cycle_id !== liveCycle.id) {
      await db.query('UPDATE receptionist_conversations SET cycle_id=$3 WHERE tenant_id=$1 AND id=$2', [
        t,
        c.id,
        liveCycle.id
      ]);
      c.cycle_id = liveCycle.id;
    }
    const r = (
      await db.query<{ used_count: number }>(
        'UPDATE receptionist_cycles SET used_count=used_count+1 WHERE tenant_id=$1 AND id=$2 RETURNING used_count',
        [t, c.cycle_id]
      )
    ).rows[0];
    await db.query(
      'INSERT INTO receptionist_charges(tenant_id,conversation_id,cycle_id,billable_index,amount_minor,recorded_at) VALUES($1,$2,$3,$4,$5,now())',
      [t, c.id, c.cycle_id, r.used_count, r.used_count <= liveCycle.included_count ? 0 : 79]
    );
  }
  await db.query(
    "UPDATE receptionist_conversations SET state='engaged',stream_expires=now()+interval '1 hour',last_frame_at=now() WHERE tenant_id=$1 AND id=$2",
    [t, c.id]
  );
  c.state = 'engaged';
}
