import type { PoolClient } from 'pg';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { hash, ProviderError, str, row, type Wire } from '../../connectors/src/partner-rails.ts';
import { PartnerSimulator } from '../../connectors/src/partner-simulator.ts';
import { capability, admin, delegated, installation, forbidden, type Installed } from './partner-installs.ts';
import { bad, lost, id, type WorkContext } from './workforce-access.ts';
import { clientDirectory, createClient, bulkTagClients } from './crm.ts';
import { recordInquiry } from './intake.ts';
import { createJob } from './jobs.ts';
import { createQuote } from './quotes.ts';
import { appendFieldNote } from './field-records.ts';
import type { IdentityPrincipal } from './identity.ts';
const sources = {
  client: 'clients',
  request: 'requests',
  quote: 'quotes',
  job: 'jobs',
  invoice: 'invoices',
} as const;
export const zapTopics = [
  'client.created',
  'client.updated',
  'request.created',
  'quote.created',
  'quote.sent',
  'quote.approved',
  'job.created',
  'job.closed',
  'job.updated',
  'invoice.created',
  'invoice.updated',
];
export async function sponsor(db: PoolClient, c: WorkContext) {
  const m = (
    await db.query(
      "SELECT identity_id,role_key FROM members WHERE tenant_id=$1 AND id=$2 AND state='active'",
      [c.actor.tenantId, c.actor.memberId],
    )
  ).rows[0];
  if (!m) return forbidden('Integration sponsor is inactive.');
  const actor: IdentityPrincipal = { ...c.actor, identityId: m.identity_id, roleKey: m.role_key };
  return { actor, policy: c.policy };
}
export async function rotateZapKey(db: PoolClient, c: WorkContext) {
  admin(db, c, true);
  const t = c.actor.tenantId,
    x = await installation(db, t, 'zapier');
  capability(db, c, x, 'zaps:execute');
  const key = 'zap1.' + t + '.' + x.id + '.' + randomBytes(40).toString('base64url');
  await db.query(
    'INSERT INTO partner_zap_keys(tenant_id,connection_id,grant_id,key_hash) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,connection_id) DO UPDATE SET grant_id=EXCLUDED.grant_id,key_hash=EXCLUDED.key_hash',
    [t, x.id, x.grant_id, hash(hash(key))],
  );
  return { key };
}
export async function authenticateZap(db: PoolClient, key: string) {
  const [, tenant, connection] = key.split('.'),
    t = id(tenant),
    x = await installation(db, t, 'zapier', id(connection));
  const credential = (
    await db.query(
      'SELECT key_hash FROM partner_zap_keys WHERE tenant_id=$1 AND connection_id=$2 AND grant_id=$3',
      [t, x.id, x.grant_id],
    )
  ).rows[0];
  if (!credential || !timingSafeEqual(credential.key_hash, hash(hash(key))))
    return forbidden('Invalid Zapier installation token.');
  await db.query("SELECT set_config('fsm.zap_proof',$1,true)", [hash(key).toString('hex')]);
  return { x, c: await delegated(db, t, x.member_id, x.grant_id) };
}
const label = (v: unknown, n = 255) => {
  const a = str(v);
  if (!a || a.length > n) return bad('Required text missing or too long.');
  return a;
};
export async function runZap(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; action: string; inputs: Wire },
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'zapier'),
    v = row(i.inputs),
    key = id(i.commandId);
  const permissions: Record<string, [string, string]> = {
    findClient: ['clients', 'read'],
    createClient: ['clients', 'create'],
    addTags: ['clients', 'edit'],
    createRequest: ['requests', 'create'],
    requestNote: ['requests', 'edit'],
    createQuote: ['quotes', 'create'],
    createJob: ['jobs', 'create'],
  };
  const scope = permissions[i.action];
  if (!scope) return bad('Unknown Zapier action.');
  capability(db, c, x, 'zaps:execute', { resource: scope[0], action: scope[1], id: x.id });
  const ctx = await sponsor(db, c);
  if (i.action === 'findClient')
    return clientDirectory(db, ctx.actor, { search: label(v.search), limit: 50, archived: false });
  if (i.action === 'createClient') {
    const name = label(v.name),
      email = str(v.email),
      phone = str(v.phone);
    return createClient(db, ctx.actor, {
      requestId: key,
      displayName: name,
      kind: v.kind === 'company' ? 'company' : 'person',
      ...(email || phone
        ? {
            contact: {
              displayName: name,
              methods: [
                ...(email ? [{ kind: 'email' as const, value: email, primary: true }] : []),
                ...(phone ? [{ kind: 'phone' as const, value: phone, primary: true }] : []),
              ],
            },
          }
        : {}),
    });
  }
  if (i.action === 'requestNote')
    return appendFieldNote(db, ctx, {
      commandId: key,
      parent: { kind: 'request', id: id(v.requestId) },
      body: label(v.body, 10000),
    });
  const clientId = id(v.clientId);
  if (i.action === 'addTags') {
    if (!Array.isArray(v.tags) || !v.tags.length || v.tags.length > 100)
      return bad('Provide one to 100 tag names.');
    return bulkTagClients(db, ctx.actor, {
      requestId: key,
      clientIds: [clientId],
      add: v.tags.map((x) => label(x, 80)),
      remove: [],
    });
  }
  const p = (
    await db.query(
      'SELECT p.id FROM properties p JOIN clients c ON(c.tenant_id,c.id)=(p.tenant_id,p.client_id) WHERE p.tenant_id=$1 AND p.client_id=$2 AND p.merged_into IS NULL AND c.archived_at IS NULL AND c.merged_into IS NULL ORDER BY p.created_at,p.creation_ordinal,p.id LIMIT 1',
      [t, clientId],
    )
  ).rows[0];
  if (!p) return lost('This client needs a service property.');
  if (i.action === 'createRequest')
    return recordInquiry(db, ctx.actor, {
      commandId: key,
      clientId,
      propertyId: p.id,
      summary: label(v.summary, 8000),
    });
  if (i.action === 'createQuote')
    return createQuote(db, ctx, {
      requestId: key,
      clientId,
      propertyId: p.id,
      clientMessage: str(v.summary),
    });
  return createJob(db, ctx, {
    requestId: key,
    clientId,
    propertyId: p.id,
    title: label(v.title),
    kind: 'one_off',
  });
}
function eventScope(topic: string) {
  if (!zapTopics.includes(topic)) return bad('Unknown Zapier trigger.');
  return sources[topic.split('.')[0] as keyof typeof sources];
}
export async function pollZap(db: PoolClient, c: WorkContext, x: Installed, topic: string) {
  capability(db, c, x, 'events:read', { resource: eventScope(topic), action: 'read', id: x.id });
  return (
    await db.query(
      'SELECT id,topic,source_id AS "recordId",source_kind AS "recordKind",event_fields AS fields,occurred_at AS "occurredAt" FROM partner_zap_events WHERE tenant_id=$1 AND topic=$2 ORDER BY occurred_at DESC,id DESC LIMIT 100',
      [c.actor.tenantId, topic],
    )
  ).rows;
}
function hookUrl(raw: string, x: Installed) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return bad('Invalid Zapier subscription endpoint.');
  }
  if (x.mode === 'simulator' && u.protocol === 'simulator:' && u.hostname === 'zapier') return u.href;
  if (
    u.protocol !== 'https:' ||
    u.hostname !== 'hooks.zapier.com' ||
    u.port ||
    u.username ||
    u.password ||
    !/^\/hooks\/(standard|catch)\//.test(u.pathname) ||
    u.href.length > 2000
  )
    return bad('A Zapier-owned hook subscription URL is required.');
  return u.href;
}
export async function subscribeZap(
  db: PoolClient,
  c: WorkContext,
  x: Installed,
  topic: string,
  target: string,
) {
  capability(db, c, x, 'events:read', { resource: eventScope(topic), action: 'read', id: x.id });
  return (
    await db.query(
      `INSERT INTO partner_zap_hooks(tenant_id,connection_id,grant_id,topic,target_url) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,connection_id,grant_id,topic,target_url) DO UPDATE SET enabled=true RETURNING id,topic`,
      [c.actor.tenantId, x.id, x.grant_id, topic, hookUrl(target, x)],
    )
  ).rows[0];
}
export async function dropZapHook(db: PoolClient, c: WorkContext, x: Installed, key: string) {
  capability(db, c, x, 'events:read');
  await db.query(
    'UPDATE partner_zap_hooks SET enabled=false WHERE tenant_id=$1 AND connection_id=$2 AND grant_id=$3 AND id=$4',
    [c.actor.tenantId, x.id, x.grant_id, id(key)],
  );
  return { id: key };
}
export async function deliverZap(db: PoolClient, c: WorkContext, x: Installed, i: Wire) {
  const t = c.actor.tenantId,
    r = (
      await db.query(
        `SELECT h.id hook,h.target_url,e.id,e.topic,e.source_id AS "recordId",e.source_kind AS "recordKind",e.event_fields fields,e.occurred_at AS "occurredAt" FROM partner_zap_hooks h JOIN partner_zap_events e ON (h.tenant_id,h.topic)=(e.tenant_id,e.topic) WHERE h.tenant_id=$1 AND h.id=$2 AND e.id=$3 AND h.connection_id=$4 AND h.grant_id=$5 AND h.enabled`,
        [t, id(i.hookId), id(i.eventId), x.id, x.grant_id],
      )
    ).rows[0];
  if (!r) return { suppressed: true };
  capability(db, c, x, 'events:read', { resource: eventScope(r.topic), action: 'read', id: r.recordId });
  const data = {
    id: r.id,
    topic: r.topic,
    recordId: r.recordId,
    recordKind: r.recordKind,
    occurredAt: r.occurredAt,
    fields: r.fields,
  };
  if (x.mode === 'simulator') {
    await new PartnerSimulator(db, t, x.id).write('zap-event/' + r.hook + '/' + r.id, data);
    return { delivered: r.id };
  }
  let res: Response;
  try {
    res = await fetch(hookUrl(r.target_url, x), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers: { 'content-type': 'application/json', 'Idempotency-Key': r.id },
      body: JSON.stringify(data),
    });
  } catch {
    throw new ProviderError('transient', 'Zapier did not receive the event.');
  }
  await res.body?.cancel();
  if (res.status === 410) {
    await dropZapHook(db, c, x, r.hook);
    return { expired: true };
  }
  if (!res.ok)
    throw new ProviderError(
      res.status === 429 || res.status >= 500 ? 'transient' : 'invalid',
      'Zapier callback returned HTTP ' + res.status + '.',
    );
  return { delivered: r.id };
}
