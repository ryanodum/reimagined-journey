import { randomInt, randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { faqUrl, publicFaqSource, readFaqHTML } from '../../connectors/src/receptionist-faq.ts';
import { voices, backgrounds } from '../../connectors/src/receptionist-audio.ts';
import { telephony, telephonyMode, escapeXml } from '../../connectors/src/telephony.ts';
import { permission } from './communications.ts';
import { accountFor, contentKey, fail, phone } from './receptionist-core.ts';
import { siteSuffix } from './websites.ts';

export function guard(p: TrustedPolicyContext, id: string) {
  return permission(p, id, 'write', { tenantId: p.account.id, id: p.account.id });
}
export function voiceOptions(voice: string, ambient: string, delay: number) {
  if (
    !voices.some((x) => x === voice) ||
    !backgrounds.some((x) => x === ambient) ||
    !Number.isInteger(delay) ||
    delay < 0 ||
    delay > 60
  )
    fail('INVALID_INPUT', 'Select an available voice, background and delay from zero to 60 seconds.');
}
export async function setVoice(
  db: PoolClient,
  p: TrustedPolicyContext,
  v: { voice: string; ambient: string; delaySeconds: number }
) {
  guard(p, 'AP-070');
  voiceOptions(v.voice, v.ambient, v.delaySeconds);
  if (
    !(
      await db.query(
        'UPDATE receptionist_settings SET voice_name=$2,background_sound=$3,answer_delay_seconds=$4 WHERE tenant_id=$1',
        [p.account.id, v.voice, v.ambient, v.delaySeconds]
      )
    ).rowCount
  )
    fail('CONFLICT', 'Configure a dedicated Receptionist number first.');
  return v;
}
export async function knowledgeList(db: PoolClient, p: TrustedPolicyContext) {
  guard(p, 'AP-068');
  return (
    await db.query(
      'SELECT id,kind,body,revision,active,source_url AS "sourceUrl",family_id AS "familyId",approved_by IS NOT NULL approved FROM receptionist_knowledge WHERE tenant_id=$1 ORDER BY family_id,revision DESC',
      [p.account.id]
    )
  ).rows;
}
export async function saveKnowledge(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { kind: string; body: string; revisesId?: string; publish?: boolean; sourceUrl?: string }
) {
  guard(p, 'AP-068');
  if (
    !['company', 'policy', 'service', 'faq'].includes(i.kind) ||
    !i.body?.trim() ||
    i.body.length > 20000
  )
    fail('INVALID_INPUT', 'Choose a knowledge category and enter up to 20,000 characters.');
  const t = p.account.id;
  let family: string = randomUUID(),
    revision = 1;
  if (i.revisesId) {
    const row = (
      await db.query(
        'SELECT family_id,revision,kind FROM receptionist_knowledge WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [t, i.revisesId]
      )
    ).rows[0];
    if (!row) fail('NOT_FOUND', 'Knowledge entry unavailable.');
    if (row.kind !== i.kind) fail('INVALID_INPUT', 'Use the original knowledge category.');
    family = row.family_id;
    revision = row.revision + 1;
    if (
      (
        await db.query(
          'SELECT FROM receptionist_knowledge WHERE tenant_id=$1 AND family_id=$2 AND revision>=$3',
          [t, family, revision]
        )
      ).rowCount
    )
      fail('CONFLICT', 'A newer revision exists.');
  }
  if (i.publish)
    await db.query(
      'UPDATE receptionist_knowledge SET active=false WHERE tenant_id=$1 AND family_id=$2 AND active',
      [t, family]
    );
  return (
    await db.query(
      'INSERT INTO receptionist_knowledge(tenant_id,family_id,kind,body,revision,approved_by,active,source_url,retrieved_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $8::text IS NOT NULL THEN now() END) RETURNING id',
      [
        t,
        family,
        i.kind,
        i.body.trim(),
        revision,
        i.publish ? p.principal.id : null,
        !!i.publish,
        i.sourceUrl
      ]
    )
  ).rows[0].id as string;
}
export async function publishDraft(
  db: PoolClient,
  p: TrustedPolicyContext,
  id: string,
  active: boolean
) {
  guard(p, 'AP-068');
  const t = p.account.id;
  const row = (
    await db.query(
      'SELECT family_id,revision FROM receptionist_knowledge WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
      [t, id]
    )
  ).rows[0];
  if (!row) fail('NOT_FOUND', 'Knowledge revision unavailable.');
  if (
    active &&
    (
      await db.query(
        'SELECT FROM receptionist_knowledge WHERE tenant_id=$1 AND family_id=$2 AND revision>$3',
        [t, row.family_id, row.revision]
      )
    ).rowCount
  )
    fail('CONFLICT', 'Publish the latest revision.');
  if (active)
    await db.query(
      'UPDATE receptionist_knowledge SET active=false WHERE tenant_id=$1 AND family_id=$2 AND active',
      [t, row.family_id]
    );
  await db.query(
    'UPDATE receptionist_knowledge SET active=$3,approved_by=CASE WHEN $3 THEN $4 ELSE approved_by END WHERE tenant_id=$1 AND id=$2',
    [t, id, active, p.principal.id]
  );
  return id;
}
export function authorizeFaqSource(p: TrustedPolicyContext, source: string) {
  guard(p, 'AP-068');
  let u: URL;
  try {
    u = faqUrl(source);
  } catch {
    fail('INVALID_INPUT', 'Choose a public HTTPS page.');
  }
  return u;
}
export async function fetchFaqItems(u: URL) {
  try {
    return await publicFaqSource.read(u);
  } catch {
    fail('INVALID_INPUT', 'Could not read structured FAQs from that public page.');
  }
}
export async function importFaq(
  db: PoolClient,
  p: TrustedPolicyContext,
  source: string,
  remoteItems?: string[]
) {
  const u = authorizeFaqSource(p, source);
  const t = p.account.id;
  let items = remoteItems;
  if (!items) {
    const location = (
      await db.query('SELECT release_id FROM fsm.website_locator($1,$2) WHERE tenant_id=$3', [
        u.hostname,
        siteSuffix(),
        t
      ])
    ).rows[0];
    if (!location)
      fail('NOT_FOUND', 'Choose a published website from this workspace in the local simulator.');
    const slug = u.pathname.replace(/^\/|\/$/g, '') || 'home';
    const sections = (
      await db.query(
        "SELECT x->>'title' AS q,x->>'body' AS a FROM site_pages p JOIN site_sections s ON (s.tenant_id,s.page_id)=(p.tenant_id,p.id) CROSS JOIN LATERAL jsonb_array_elements(s.content->'items') x WHERE p.tenant_id=$1 AND p.release_id=$2 AND p.slug=$3 AND s.section_type='faq' ORDER BY s.position LIMIT 40",
        [t, location.release_id, slug]
      )
    ).rows;
    items = readFaqHTML(
      sections
        .map(
          (r) => '<details><summary>' + escapeXml(r.q) + '</summary><p>' + escapeXml(r.a) + '</p></details>'
        )
        .join('')
    );
  }
  if (!items.length) fail('INVALID_INPUT', 'No published FAQ answers were found on this page.');
  const ids: string[] = [];
  for (const body of items) ids.push(await saveKnowledge(db, p, { kind: 'faq', body, sourceUrl: u.href }));
  return ids;
}
const digest = async (db: PoolClient, t: string, id: string, code: string) =>
  createHmac('sha256', await contentKey(db, t))
    .update(t + ':verify-line:' + id + ':' + code)
    .digest();
export async function startLineProof(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { lineId: string; number: string; purpose: string }
) {
  if (!['inbound', 'outbound'].includes(i.purpose))
    fail('INVALID_INPUT', 'Choose a forwarding direction.');
  guard(p, i.purpose === 'inbound' ? 'AP-071' : 'AP-105');
  phone(i.number);
  const t = p.account.id;
  const n = (
    await db.query(
      "SELECT n.e164,n.country FROM phone_numbers n WHERE n.tenant_id=$1 AND n.id=$2 AND n.registration_state='verified' AND (CASE WHEN $3='inbound' THEN EXISTS(SELECT FROM receptionist_settings s WHERE s.tenant_id=n.tenant_id AND s.number_id=n.id AND s.voice_enabled) ELSE n.provisioned_for IN ('human','both') END)",
      [t, i.lineId, i.purpose]
    )
  ).rows[0];
  if (!n) fail('NOT_FOUND', 'Eligible dedicated number unavailable.');
  if (
    !(n.country === 'GB' ? /^\+44\d{9,10}$/ : /^\+1\d{10}$/).test(i.number) ||
    (await db.query('SELECT fsm.registered_phone_destination($1) prohibited', [i.number])).rows[0]
      .prohibited
  )
    fail('INVALID_INPUT', 'Use an external business telephone within your calling region.');
  const existing = (
    await db.query(
      'SELECT id,verified_at FROM receptionist_external_lines WHERE tenant_id=$1 AND line_id=$2 AND external_e164=$3 AND purpose=$4 FOR UPDATE',
      [t, i.lineId, i.number, i.purpose]
    )
  ).rows[0];
  if (existing?.verified_at) return existing.id as string;
  const recent = (
    await db.query(
      `SELECT count(*) FILTER(WHERE created_at>now()-interval '1 hour')::int hourly,
    count(*) FILTER(WHERE remote_e164=$2)::int daily,
    bool_or(remote_e164=$2 AND created_at>now()-interval '1 minute') cooling
    FROM receptionist_verification_attempts WHERE tenant_id=$1 AND created_at>now()-interval '1 day'`,
      [t, i.number]
    )
  ).rows[0];
  if (recent.hourly >= 10 || recent.daily >= 5 || recent.cooling)
    fail('CONFLICT', 'Please wait before requesting another verification call.');
  const id = existing?.id ?? randomUUID(),
    code = randomInt(100000, 1000000).toString();
  await db.query(
    "INSERT INTO receptionist_external_lines(tenant_id,id,line_id,external_e164,purpose,requested_by,expires_at,code_hash) VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes',$7) ON CONFLICT(tenant_id,id) DO UPDATE SET code_hash=excluded.code_hash,requested_by=excluded.requested_by,requested_at=now(),expires_at=excluded.expires_at,attempts=0",
    [t, id, i.lineId, i.number, i.purpose, p.principal.id, await digest(db, t, id, code)]
  );
  await db.query(
    'INSERT INTO receptionist_verification_attempts(tenant_id,challenge_id,remote_e164) VALUES($1,$2,$3)',
    [t, id, i.number]
  );
  await telephony().announceVerification(db, t, n.e164, i.number, code);
  return id as string;
}
export async function verifyLine(db: PoolClient, p: TrustedPolicyContext, id: string, code: string) {
  const t = p.account.id,
    row = (
      await db.query(
        'SELECT purpose,code_hash,verified_at,(expires_at>now() AND attempts<5) available FROM receptionist_external_lines WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [t, id]
      )
    ).rows[0];
  if (!row) fail('NOT_FOUND', 'Verification unavailable.');
  guard(p, row.purpose === 'inbound' ? 'AP-071' : 'AP-105');
  if (row.verified_at) return true;
  if (!row.available) return false;
  const ok = /^\d{6}$/.test(code) && timingSafeEqual(await digest(db, t, id, code), row.code_hash);
  await db.query(
    'UPDATE receptionist_external_lines SET attempts=attempts+1,verified_at=CASE WHEN $3 THEN now() END WHERE tenant_id=$1 AND id=$2',
    [t, id, ok]
  );
  return ok;
}
export async function listLines(db: PoolClient, p: TrustedPolicyContext, purpose: string) {
  if (!['inbound', 'outbound'].includes(purpose)) fail('INVALID_INPUT', 'Unknown direction.');
  guard(p, purpose === 'inbound' ? 'AP-071' : 'AP-105');
  return (
    await db.query(
      `SELECT n.id,n.e164 AS number,n.inbound_target route,n.forward_to_e164 AS forward,
    coalesce((select jsonb_agg(jsonb_build_object('id',x.id,'number',x.external_e164,'verified',x.verified_at IS NOT NULL,'observed',x.last_forward_at IS NOT NULL) ORDER BY requested_at DESC) FROM receptionist_external_lines x WHERE (x.tenant_id,x.line_id)=(n.tenant_id,n.id) AND x.purpose=$2),'[]') AS destinations
    FROM phone_numbers n WHERE n.tenant_id=$1 AND n.registration_state='verified' AND CASE WHEN $2='inbound' THEN EXISTS(SELECT FROM receptionist_settings s WHERE (s.tenant_id,s.number_id)=(n.tenant_id,n.id)) ELSE n.provisioned_for IN ('human','both') END ORDER BY n.e164`,
      [p.account.id, purpose]
    )
  ).rows;
}
export async function validForward(db: PoolClient, t: string, line: string, external: string) {
  return !!(
    await db.query(
      "SELECT FROM receptionist_external_lines x WHERE x.tenant_id=$1 AND x.line_id=$2 AND x.external_e164=$3 AND x.purpose='outbound' AND x.verified_at IS NOT NULL AND NOT fsm.registered_phone_destination(x.external_e164) AND NOT EXISTS(SELECT FROM receptionist_external_lines y WHERE y.tenant_id=x.tenant_id AND y.external_e164=x.external_e164 AND y.purpose='inbound' AND y.verified_at IS NOT NULL)",
      [t, line, external]
    )
  ).rowCount;
}
export async function routeIncoming(
  db: PoolClient,
  t: string,
  to: string,
  from: string,
  forwarded: string
) {
  const { account } = await accountFor(db, t),
    plan = account.subscription?.customAgreement?.basePlan ?? account.subscription?.plan;
  if (account.access !== 'open' || account.subscription?.status !== 'paid')
    fail('FORBIDDEN', 'No active number.');
  const r = (
    await db.query(
      "SELECT id,inbound_target,forward_to_e164 FROM phone_numbers WHERE tenant_id=$1 AND e164=$2 AND registration_state='verified'",
      [t, to]
    )
  ).rows[0];
  if (!r) fail('NOT_FOUND', 'Unregistered telephone line.');
  if (forwarded) {
    if (forwarded === to || forwarded === r.forward_to_e164 || r.inbound_target !== 'receptionist')
      return { route: 'disabled' };
    const updated = await db.query(
      "UPDATE receptionist_external_lines SET last_forward_at=now() WHERE tenant_id=$1 AND line_id=$2 AND external_e164=$3 AND purpose='inbound' AND verified_at IS NOT NULL",
      [t, r.id, forwarded]
    );
    if (!updated.rowCount) return { route: 'disabled' };
  }
  if (r.inbound_target === 'forward') {
    if (
      !['Grow', 'Plus'].includes(plan ?? '') ||
      from === r.forward_to_e164 ||
      !(await validForward(db, t, r.id, r.forward_to_e164))
    )
      return { route: 'disabled' };
    return { route: 'forward', number: r.forward_to_e164 as string };
  }
  return { route: r.inbound_target as string };
}
