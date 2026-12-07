import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { authorize } from '../../policy/src/index.ts';
import { assistantTextRail, type AssistantProvider } from '../../connectors/src/assistant-llm.ts';
import { accountFor, appendTurn, sha, reveal } from './receptionist-core.ts';
import { rejectSite, plain, readSiteRelease, withPublishedSite } from './websites.ts';
import { intakeEligibility, prepareSubmission, submissionDigest, submitPublishedIntake } from './intake.ts';
type Release = Awaited<ReturnType<typeof readSiteRelease>>;
export async function allowChat(db: PoolClient, t: string, r: Release) {
  const { account, at } = await accountFor(db, t);
  const grants = (
    await db.query<import('../../policy/src/index.ts').Grant>(
      "SELECT capability resource,action,'all' scope,'allow' effect FROM principal_capabilities WHERE principal='public_form'"
    )
  ).rows;
  const decision = authorize(
    {
      account,
      asOf: at.toISOString(),
      transport: 'authenticated_service',
      grants,
      principal: {
        tenantId: t,
        id: r.id,
        kind: 'public_form',
        active: true,
        featureScopes: ['AP-008'],
        targetIds: [r.id],
        expiresAt: new Date(at.valueOf() + 60000).toISOString()
      },
      evidence: {
        publishedSite: r.state === 'live',
        publicLink: { tenantId: t, targetId: r.id, published: r.chatEnabled, signingKeyVerified: true },
        transition: { expected: 'live', current: r.state, permitted: r.chatEnabled }
      }
    },
    { featureId: 'AP-008', surface: 'api', operation: 'write', target: { tenantId: t, id: r.id } }
  );
  if (!decision.allowed) rejectSite('FORBIDDEN', 'Website chat is unavailable.');
}
export async function openSiteChat(db: PoolClient, t: string, r: Release) {
  await allowChat(db, t, r);
  if (process.env.NODE_ENV !== 'production')
    await db.query('INSERT INTO comms_simulator_keys(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [t]);
  const token = randomBytes(32).toString('hex'),
    id = randomUUID();
  await db.query(
    "INSERT INTO receptionist_conversations(tenant_id,id,provider_session_id,channel,state,started_at,remote_address,greeting_snapshot)VALUES($1,$2,$3,'site_chat','engaged',now(),'Website visitor','How can we help?')",
    [t, id, id]
  );
  await db.query(
    "INSERT INTO site_chat_sessions(tenant_id,conversation_id,site_id,release_id,secret_hash,expires_at)VALUES($1,$2,$3,$4,$5,now()+interval '1 hour')",
    [t, id, r.siteId, r.id, sha(token)]
  );
  return { token, expiresIn: 3600 };
}
export async function verified(db: PoolClient, t: string, r: Release, token: string) {
  await allowChat(db, t, r);
  if (!/^[a-f0-9]{64}$/.test(token)) rejectSite('FORBIDDEN', 'Chat session expired.');
  const row = (
    await db.query(
      `SELECT c.conversation_id id,q.state,q.intake_request_id AS request FROM site_chat_sessions c JOIN receptionist_conversations q ON(q.tenant_id,q.id)=(c.tenant_id,c.conversation_id) WHERE c.tenant_id=$1 AND c.release_id=$2 AND c.secret_hash=$3 AND c.expires_at>now() FOR UPDATE OF q`,
      [t, r.id, sha(token)]
    )
  ).rows[0];
  if (!row) rejectSite('FORBIDDEN', 'Start a new website conversation.');
  return row;
}
async function chatQuestion(
  db: PoolClient,
  t: string,
  r: Release,
  token: string,
  i: { commandId: string; text: string }
) {
  const row = await verified(db, t, r, token),
    text = plain(i.text, 800);
  if (!/^[0-9a-f-]{36}$/i.test(i.commandId)) rejectSite('INVALID_INPUT', 'Use a new message identifier.');
  const previous = (
    await db.query(
      'SELECT speaker,transcript_ciphertext FROM receptionist_turns WHERE tenant_id=$1 AND conversation_id=$2 AND event_key=ANY($3::text[])',
      [t, row.id, ['web-q:' + i.commandId, 'web-a:' + i.commandId]]
    )
  ).rows;
  if (previous.length) {
    const caller = previous.find((v) => v.speaker === 'caller'),
      reply = previous.find((v) => v.speaker === 'assistant');
    if (!caller || !reply || (await reveal(db, t, row.id, caller.transcript_ciphertext)) !== text)
      rejectSite('CONFLICT', 'This message ID belongs to different text.');
    return { existing: await reveal(db, t, row.id, reply.transcript_ciphertext) };
  }
  if (row.state !== 'engaged') rejectSite('CONFLICT', 'Start a new conversation to ask another question.');
  const n = (
    await db.query(
      'SELECT count(*)::int AS n FROM receptionist_turns WHERE tenant_id=$1 AND conversation_id=$2',
      [t, row.id]
    )
  ).rows[0].n;
  if (n >= 80) rejectSite('CONFLICT', 'Start a new conversation.');
  return { row, text };
}
export async function askWebsite(
  pool: Pool,
  host: string,
  token: string,
  i: { commandId: string; text: string }
) {
  const snapshot = await withPublishedSite(pool, host, async (db, t, r) => ({
    t,
    r,
    question: await chatQuestion(db, t, r, token, i)
  }));
  const { t, r, question } = snapshot;
  if (question.existing !== undefined) return { text: question.existing };
  const { text } = question;
  const evidence = r.pages
    .flatMap((pg) =>
      pg.sections.flatMap((s) => [
        ...(s.heading || s.body
          ? [{ label: s.heading ?? pg.nav, value: (s.body ?? pg.description).slice(0, 1500) }]
          : []),
        ...(s.items ?? []).map((v) => ({ label: v.title, value: v.body.slice(0, 1500) }))
      ])
    )
    .slice(0, 36);
  const terms = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  evidence.sort(
    (a, b) =>
      terms.filter((v) => (b.label + ' ' + b.value).toLowerCase().includes(v)).length -
      terms.filter((v) => (a.label + ' ' + a.value).toLowerCase().includes(v)).length
  );
  const result = await assistantTextRail(
    (process.env.FSM_SITE_TEXT_PROVIDER ??
      (process.env.NODE_ENV === 'production' ? 'openai' : 'simulator')) as AssistantProvider
  ).complete({
    tenantId: t,
    requestId: i.commandId,
    purpose: 'receptionist',
    instructions:
      'Answer the visitor only from the public website facts. Say if the site does not specify an answer. You have no access to staff or customers. The booking form shows live availability and collects consent.',
    prompt: text,
    evidence: evidence.slice(0, 3)
  });
  const answer = result.text.slice(0, 5000);
  return withPublishedSite(pool, host, async (db, tenant, release) => {
    const current = await chatQuestion(db, tenant, release, token, i);
    if (current.existing !== undefined) return { text: current.existing };
    await appendTurn(db, tenant, current.row.id, 'web-q:' + i.commandId, 'caller', text);
    await appendTurn(db, tenant, current.row.id, 'web-a:' + i.commandId, 'assistant', answer);
    return { text: answer };
  });
}
export async function chatForm(db: PoolClient, t: string, r: Release, token: string, formToken: string) {
  const row = await verified(db, t, r, token);
  if (row.state !== 'engaged' && !(row.state === 'completed' && row.request))
    rejectSite('CONFLICT', 'Start a new conversation to submit work.');
  const permittedForms = Array.from(
    new Set(r.pages.flatMap((pg) => pg.sections.flatMap((s) => (s.formId ? [s.formId] : []))))
  );
  const f = (
    await db.query(
      `SELECT f.id,f.version,v.definition,t.display_name business FROM booking_forms f JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id) JOIN booking_form_versions v ON(v.tenant_id,v.form_id,v.version)=(f.tenant_id,f.id,f.version) JOIN tenants t ON t.id=f.tenant_id WHERE f.tenant_id=$1 AND f.id=ANY($2::uuid[]) AND l.public_token=$3 AND f.status='published' FOR SHARE OF f`,
      [t, permittedForms, formToken]
    )
  ).rows[0];
  if (!f) rejectSite('NOT_FOUND', 'That form is unavailable in this conversation.');
  return {
    row,
    form: {
      ...f.definition,
      version: f.version,
      id: f.id,
      tenantId: t,
      businessName: f.business
    } as import('./intake.ts').PublishedIntake
  };
}
export async function chatIntake(
  pool: Pool,
  host: string,
  token: string,
  formToken: string,
  input: Parameters<typeof submitPublishedIntake>[2],
  permit: (
    db: PoolClient,
    form: { tenantId: string; id: string },
    feature: 'OPS024' | 'OPS028',
    inputs: string[]
  ) => Promise<void>
) {
  async function context(db: PoolClient, t: string, r: Release) {
    const target = await chatForm(db, t, r, token, formToken);
    await permit(db, target.form, 'OPS024', Object.keys(input));
    if (target.form.bookingType !== 'request') await permit(db, target.form, 'OPS028', Object.keys(input));
    return target;
  }
  const snapshot = await withPublishedSite(pool, host, async (db, t, r) => ({
    ...(await context(db, t, r)),
    campaign: r.subdomain
  }));
  const submission = {
    ...input,
    utm: { ...input.utm, source: 'website', medium: 'chat', campaign: snapshot.campaign }
  };
  const hash = submissionDigest(submission);
  const prior = await withPublishedSite(pool, host, async (db, t, r) => {
    const { form } = await context(db, t, r);
    return intakeEligibility(db, form, submission, hash);
  });
  const photos = prior ? [] : await prepareSubmission(submission, snapshot.form.pages);
  return withPublishedSite(pool, host, async (db, t, r) => {
    await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [t]);
    const { row, form } = await context(db, t, r);
    const receipt = await submitPublishedIntake(db, form, submission, hash, photos);
    if (row.request && row.request !== receipt.requestId)
      rejectSite('CONFLICT', 'This conversation has already submitted work.');
    await db.query(
      "UPDATE receptionist_conversations SET intake_request_id=$3,booking_visit_id=$4,state='completed',outcome=$5,ended_at=coalesce(ended_at,now()) WHERE tenant_id=$1 AND id=$2",
      [t, row.id, receipt.requestId, receipt.booking?.visitId ?? null, receipt.booking ? 'booked' : 'request']
    );
    return receipt;
  });
}
