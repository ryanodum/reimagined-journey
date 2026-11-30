import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { type Wire } from '../../connectors/src/partner-rails.ts';
import { type CustomerPartner } from '../../connectors/src/customer-partner-catalog.ts';
import {
  normalizeHatch,
  normalizeReferral,
  LocalCustomerPort,
  LiveCustomerPort,
  type CustomerPayload,
} from '../../connectors/src/customer-partner-rails.ts';
import {
  admin,
  capability,
  checkOffer,
  installation,
  credentials,
  delegated,
  forbidden,
  type Installed,
} from './partner-installs.ts';
import { marketingRecipient } from './partner-marketing.ts';
import { tenantTransaction } from './partner-work.ts';
import { applyLead } from './partner-callbacks.ts';
import { bad, conflict, id, lost, type WorkContext } from './workforce-access.ts';
import { grantedScope } from '../../policy/src/facts.ts';
const scope = { hatch: 'contact:sync', loyalas: 'lead:ingest', broadly: 'reviews:request' } as const;
const hash = (s: string) => createHash('sha256').update(s).digest();
export function customerKey(k: string): CustomerPartner {
  if (k === 'hatch' || k === 'loyalas' || k === 'broadly') return k;
  return bad('Select a customer integration.');
}
export async function setCustomerPartner(
  db: PoolClient,
  c: WorkContext,
  k: CustomerPartner,
  enabled: boolean,
  rotate = false,
) {
  admin(db, c, true);
  const t = c.actor.tenantId,
    x = await installation(db, t, k);
  capability(db, c, x, scope[k]);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    t + '/customer-partner-settings/' + x.id,
  ]);
  const prev = (
    await db.query(
      'SELECT * FROM customer_partner_settings WHERE tenant_id=$1 AND connection_id=$2 FOR UPDATE',
      [t, x.id],
    )
  ).rows[0];
  const key =
    k !== 'broadly' && (rotate || !prev?.credential_digest || prev.grant_id !== x.grant_id)
      ? randomBytes(32).toString('base64url')
      : null;
  const s = (
    await db.query(
      `INSERT INTO customer_partner_settings(tenant_id,connection_id,grant_id,member_id,enabled,credential_digest) VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT(tenant_id,connection_id) DO UPDATE SET grant_id=excluded.grant_id,member_id=excluded.member_id,enabled=excluded.enabled,credential_digest=coalesce(excluded.credential_digest,customer_partner_settings.credential_digest) RETURNING mailbox`,
      [t, x.id, x.grant_id, c.actor.memberId, enabled, key ? hash(key) : null],
    )
  ).rows[0];
  return { enabled, callbackKey: key, mailbox: s.mailbox };
}
export async function customerWorkspace(db: PoolClient, c: WorkContext, k: CustomerPartner) {
  const t = c.actor.tenantId,
    x = await installation(db, t, k);
  admin(db, c);
  capability(db, c, x, scope[k], { resource: 'clients', action: 'read', id: x.id });
  const args = [t, x.id, x.grant_id];
  const config = (
    await db.query(
      'SELECT enabled,mailbox FROM customer_partner_settings WHERE tenant_id=$1 AND connection_id=$2 AND grant_id=$3',
      args,
    )
  ).rows[0];
  const jobs = (
    await db.query(
      'SELECT id,topic,state,detail,receipt,occurred_at AS "occurredAt" FROM customer_partner_activity WHERE tenant_id=$1 AND connection_id=$2 AND grant_id=$3 ORDER BY occurred_at DESC,id LIMIT 100',
      args,
    )
  ).rows;
  const inbound = (
    await db.query(
      'SELECT id,event_key AS reference,kind,status,referrer_id AS "referrerId",client_id AS "clientId",request_id AS "requestId",note_id AS "noteId",CASE WHEN kind=\'email\' THEN payload->>\'body\' END AS "mailBody" FROM customer_partner_inbound WHERE tenant_id=$1 AND connection_id=$2 AND grant_id=$3 ORDER BY created_at DESC,id LIMIT 100',
      args,
    )
  ).rows;
  const pending = inbound.filter((r) => r.status === 'review' && r.kind !== 'email');
  if (pending.length) {
    const candidates = (
      await db.query(
        `SELECT e.id,cl.id AS client,cl.display_name AS label,
      bool_or((m.kind='email' AND m.normalized_value=lower(e.payload->>'email')) OR (m.kind='phone' AND m.normalized_value=e.payload->>'phone')) AS guest,
      bool_or(m.kind='email' AND m.normalized_value=lower(e.payload->>'referrerEmail')) AS referrer
      FROM customer_partner_inbound e JOIN contact_methods m ON m.tenant_id=e.tenant_id AND (
        (m.kind='email' AND m.normalized_value IN(lower(e.payload->>'email'),lower(e.payload->>'referrerEmail'))) OR
        (m.kind='phone' AND m.normalized_value=e.payload->>'phone'))
      JOIN contacts ct ON(ct.tenant_id,ct.id)=(m.tenant_id,m.contact_id)
      JOIN clients cl ON(cl.tenant_id,cl.id)=(ct.tenant_id,ct.client_id)
      WHERE e.tenant_id=$1 AND e.connection_id=$2 AND e.grant_id=$3 AND e.id=ANY($4::uuid[]) AND cl.archived_at IS NULL AND cl.merged_into IS NULL
      GROUP BY e.id,cl.id,cl.display_name ORDER BY e.id,cl.display_name,cl.id`,
        [...args, pending.map((r) => r.id)],
      )
    ).rows;
    for (const record of pending) {
      const matches = candidates.filter((row) => row.id === record.id);
      record.matches = matches.filter((row) => row.guest).map((row) => ({ id: row.client, name: row.label }));
      record.referrers = matches
        .filter((row) => row.referrer)
        .map((row) => ({ id: row.client, name: row.label }));
    }
  }
  const origin = process.env.FSM_PUBLIC_API_ORIGIN ?? process.env.FSM_API_ORIGIN ?? '';
  const route = origin + '/v1/customer-partners/' + t + '/' + x.id + '/' + k;
  return {
    enabled: config?.enabled ?? false,
    callback: route + '/events',
    postmark: k === 'loyalas' ? route + '/mail' : null,
    mailbox:
      config && process.env.FSM_PARTNER_MAIL_DOMAIN
        ? config.mailbox + '@' + process.env.FSM_PARTNER_MAIL_DOMAIN
        : null,
    jobs,
    inbound,
  };
}
async function settings(db: PoolClient, c: WorkContext, k: CustomerPartner, connectionId?: string) {
  const t = c.actor.tenantId,
    x = await installation(db, t, k, connectionId);
  checkOffer(db, c, k);
  await db.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))', [
    t + '/customer-partner-settings/' + x.id,
  ]);
  const s = (
    await db.query(
      'SELECT * FROM customer_partner_settings WHERE tenant_id=$1 AND connection_id=$2 AND grant_id=$3 AND enabled',
      [t, x.id, x.grant_id],
    )
  ).rows[0];
  if (!s) return forbidden('Enable the current installation first.');
  return { x, s };
}
export async function syncHatchContacts(db: PoolClient, c: WorkContext, commandId: string) {
  const t = c.actor.tenantId,
    { x } = await settings(db, c, 'hatch'),
    cmd = id(commandId);
  capability(db, c, x, 'contact:sync', { resource: 'clients', action: 'read', id: x.id });
  const inserted = await db.query(
    `INSERT INTO customer_partner_activity(tenant_id,connection_id,grant_id,client_id,contact_id,event_key,topic,occurred_at,due_at)
 SELECT ct.tenant_id,$2,$3,ct.client_id,ct.id,$4::text||'/'||ct.id::text,'contact.sync',now(),now() FROM contacts ct JOIN clients cl ON(cl.tenant_id,cl.id)=(ct.tenant_id,ct.client_id)
 WHERE ct.tenant_id=$1 AND cl.merged_into IS NULL AND cl.archived_at IS NULL ON CONFLICT DO NOTHING`,
    [t, x.id, x.grant_id, cmd],
  );
  return { queued: inserted.rowCount };
}
export async function queueBroadly(db: PoolClient, c: WorkContext, visit: string) {
  const t = c.actor.tenantId,
    { x } = await settings(db, c, 'broadly');
  capability(db, c, x, 'reviews:request', { resource: 'jobs', action: 'read', id: id(visit) });
  await db.query(
    `INSERT INTO customer_partner_activity(tenant_id,connection_id,grant_id,client_id,visit_id,event_key,topic,occurred_at,due_at)
 SELECT v.tenant_id,$2,$3,j.client_id,v.id,v.id::text,'visit.completed',v.completed_at,date_trunc('hour',v.completed_at)+interval '1 hour' FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
 WHERE v.tenant_id=$1 AND v.id=$4 AND v.completed_at IS NOT NULL ON CONFLICT DO NOTHING`,
    [t, x.id, x.grant_id, visit],
  );
  const row = (
    await db.query(
      'SELECT id,state,due_at AS "dueAt" FROM customer_partner_activity WHERE tenant_id=$1 AND connection_id=$2 AND grant_id=$3 AND visit_id=$4',
      [t, x.id, x.grant_id, visit],
    )
  ).rows[0];
  return row ?? bad('Complete this visit first.');
}
export async function runCustomerPartner(pool: Pool, t: string, asOf?: Date) {
  const job = await tenantTransaction(pool, t, async (db) => {
    await db.query(
      "UPDATE customer_partner_activity SET state='review',detail='Interrupted after dispatch started; inspect the partner receipt.' WHERE tenant_id=$1 AND state='dispatching' AND claimed_at<now()-interval '3 minutes'",
      [t],
    );
    const j = (
      await db.query(
        `SELECT a.*,cc.provider_key provider FROM customer_partner_activity a JOIN connector_connections cc ON(cc.tenant_id,cc.id)=(a.tenant_id,a.connection_id)
 WHERE a.tenant_id=$1 AND a.state='queued' AND a.due_at<=coalesce($2::timestamptz,now()) ORDER BY a.occurred_at,a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED`,
        [t, asOf ?? null],
      )
    ).rows[0];
    if (!j) return null;
    if (j.provider === 'broadly') {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        t + '/' + j.connection_id + '/' + j.client_id,
      ]);
      const accepted = await db.query(
        `INSERT INTO customer_partner_reviews(tenant_id,connection_id,client_id,visit_id,activity_id,completed_at) SELECT $1,$2,$3,$4,$5,$6
   WHERE NOT EXISTS(SELECT FROM customer_partner_reviews WHERE tenant_id=$1 AND connection_id=$2 AND client_id=$3 AND completed_at+interval '2 months'>$6::timestamptz) RETURNING 1`,
        [t, j.connection_id, j.client_id, j.visit_id, j.id, j.occurred_at],
      );
      if (!accepted.rowCount) {
        await db.query(
          "UPDATE customer_partner_activity SET state='suppressed',detail='A prior visit already qualified within two months.' WHERE tenant_id=$1 AND id=$2",
          [t, j.id],
        );
        return { skip: true };
      }
    }
    await db.query(
      "UPDATE customer_partner_activity SET state='dispatching',claimed_at=now() WHERE tenant_id=$1 AND id=$2",
      [t, j.id],
    );
    return j;
  });
  if (!job) return false;
  if (job.skip) return true;
  let submitted = false;
  try {
    await tenantTransaction(pool, t, async (db) => {
      const x = await installation(db, t, job.provider, job.connection_id);
      if (x.grant_id !== job.grant_id) return forbidden('The original authorization ended.');
      const c = await delegated(db, t, x.member_id, x.grant_id),
        { s } = await settings(db, c, job.provider, x.id);
      for (const member of new Set<string>([x.member_id, s.member_id])) {
        const auth = await delegated(db, t, member, x.grant_id);
        capability(db, auth, x, scope[job.provider as CustomerPartner], {
          resource: 'clients',
          action: 'read',
          id: job.client_id,
        });
        if (job.provider === 'broadly')
          capability(db, auth, x, 'reviews:request', { resource: 'jobs', action: 'read', id: job.visit_id });
      }
      const client = await marketingRecipient(
        db,
        t,
        'client.changed',
        job.client_id,
        job.contact_id ?? undefined,
      );
      if (!client.email && !client.phone) return bad('A permitted email or phone contact is required.');
      const port =
        x.mode === 'production'
          ? new LiveCustomerPort(job.provider, await credentials(db, t, x))
          : new LocalCustomerPort(async (i) => {
              await db.query(
                'INSERT INTO provider_sim_objects(tenant_id,connection_id,remote_key,content) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                [t, x.id, 'customer/' + i.eventId, i],
              );
            });
      const payload: CustomerPayload = {
        eventId: job.id,
        topic: job.topic,
        occurredAt: job.occurred_at.toISOString(),
        client,
      };
      submitted = true;
      const result = await port.send(payload);
      await db.query('UPDATE customer_partner_activity SET state=$3,receipt=$4 WHERE tenant_id=$1 AND id=$2', [
        t,
        job.id,
        result.state,
        result.reference,
      ]);
    });
  } catch (e) {
    await tenantTransaction(pool, t, async (db) => {
      await db.query('UPDATE customer_partner_activity SET state=$3,detail=$4 WHERE tenant_id=$1 AND id=$2', [
        t,
        job.id,
        submitted ? 'review' : 'blocked',
        submitted
          ? 'Check the provider before resubmitting.'
          : String(e instanceof Error ? e.message : 'Unavailable.').slice(0, 200),
      ]);
      if (job.provider === 'broadly' && !submitted)
        await db.query('DELETE FROM customer_partner_reviews WHERE tenant_id=$1 AND activity_id=$2', [
          t,
          job.id,
        ]);
    });
  }
  return true;
}
async function clientsFor(db: PoolClient, t: string, email: string, phone?: string) {
  return (
    await db.query(
      `SELECT DISTINCT c.client_id FROM contacts c JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id)
 JOIN clients cl ON(cl.tenant_id,cl.id)=(c.tenant_id,c.client_id) WHERE c.tenant_id=$1 AND cl.archived_at IS NULL AND cl.merged_into IS NULL AND ((m.kind='email' AND m.normalized_value=$2) OR(m.kind='phone' AND m.normalized_value=$3)) ORDER BY c.client_id LIMIT 101`,
      [t, email, phone ?? null],
    )
  ).rows.map((r) => String(r.client_id));
}
async function rowEvidence(
  db: PoolClient,
  x: Installed,
  t: string,
  kind: string,
  key: string,
  payload: unknown,
) {
  const fingerprint = hash(JSON.stringify(payload));
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    t + '/' + x.id + '/' + kind + '/' + key,
  ]);
  const prior = (
    await db.query(
      'SELECT * FROM customer_partner_inbound WHERE tenant_id=$1 AND connection_id=$2 AND kind=$3 AND event_key=$4 FOR UPDATE',
      [t, x.id, kind, key],
    )
  ).rows[0];
  if (prior) {
    if (!prior.fingerprint.equals(fingerprint))
      return conflict('Event ID conflicts with its recorded payload.');
    return prior;
  }
  return (
    await db.query(
      "INSERT INTO customer_partner_inbound(tenant_id,connection_id,grant_id,event_key,fingerprint,kind,payload,status) VALUES($1,$2,$3,$4,$5,$6,$7,'review') RETURNING *",
      [t, x.id, x.grant_id, key, fingerprint, kind, payload],
    )
  ).rows[0];
}
function shape(r: Record<string, unknown>) {
  return {
    id: r.id,
    reference: r.event_key,
    status: r.status,
    clientId: r.client_id,
    referrerId: r.referrer_id,
    requestId: r.request_id,
    noteId: r.note_id,
  };
}
async function linkedNote(
  db: PoolClient,
  c: WorkContext,
  k: 'client' | 'request',
  recordId: string,
  body: string,
) {
  if (grantedScope(c.policy.grants, 'notes', 'create') !== 'all')
    return forbidden('Creating a linked note requires note creation access.');
  const note = randomUUID(),
    t = c.actor.tenantId;
  await db.query(
    'INSERT INTO field_notes(tenant_id,id,author_id,body,carry_forward) VALUES($1,$2,$3,$4,true)',
    [t, note, c.actor.memberId, body],
  );
  await db.query('INSERT INTO note_links(tenant_id,note_id,record_kind,record_id) VALUES($1,$2,$3,$4)', [
    t,
    note,
    k,
    recordId,
  ]);
  return note;
}
export async function receiveHatch(
  db: PoolClient,
  c: WorkContext,
  i: Wire,
  expected?: string,
  selection?: string,
) {
  const t = c.actor.tenantId,
    { x } = await settings(db, c, 'hatch', expected);
  capability(db, c, x, 'history:write', { resource: 'clients', action: 'read', id: x.id });
  const e = normalizeHatch(i),
    r = await rowEvidence(db, x, t, 'message', e.eventId, e);
  if (r.status === 'applied') return shape(r);
  let found: string[];
  if (e.contactId) {
    found = (
      await db.query('SELECT client_id FROM contacts WHERE tenant_id=$1 AND id=$2', [t, id(e.contactId)])
    ).rows.map((row) => row.client_id);
    if (e.email && found.length && !(await clientsFor(db, t, e.email)).includes(found[0]))
      return conflict('The supplied email and contact ID do not identify the same client.');
  } else found = await clientsFor(db, t, e.email!);
  if (selection) {
    if (!found.includes(selection)) return bad('Select a client matching the partner contact.');
    found = [selection];
  }
  if (found.length !== 1) return shape(r);
  const note = await linkedNote(
    db,
    c,
    'client',
    found[0],
    ['Hatch · ' + e.direction + ' ' + e.channel.toUpperCase(), e.occurredAt, e.body].join('\n'),
  );
  return shape(
    (
      await db.query(
        "UPDATE customer_partner_inbound SET client_id=$3,note_id=$4,status='applied' WHERE tenant_id=$1 AND id=$2 RETURNING *",
        [t, r.id, found[0], note],
      )
    ).rows[0],
  );
}
export async function receiveReferral(
  db: PoolClient,
  c: WorkContext,
  i: Wire,
  options: { connectionId?: string; referrerId?: string; referredId?: string; mailId?: string } = {},
) {
  const t = c.actor.tenantId,
    { x } = await settings(db, c, 'loyalas', options.connectionId);
  capability(db, c, x, 'lead:ingest', { resource: 'requests', action: 'create', id: x.id });
  if (grantedScope(c.policy.grants, 'clients', 'read') !== 'all')
    return forbidden('Client lookup is unavailable.');
  const e = normalizeReferral(i),
    r = await rowEvidence(db, x, t, 'referral', e.referralId, e);
  if (
    options.mailId &&
    !(
      await db.query(
        "SELECT 1 FROM customer_partner_inbound WHERE tenant_id=$1 AND id=$2 AND connection_id=$3 AND grant_id=$4 AND kind='email' FOR UPDATE",
        [t, id(options.mailId), x.id, x.grant_id],
      )
    ).rowCount
  )
    return lost('Original referral email is unavailable.');
  if (r.status === 'applied') {
    if (options.mailId)
      await db.query(
        "UPDATE customer_partner_inbound SET status='applied',client_id=$3,referrer_id=$4,request_id=$5,note_id=$6 WHERE tenant_id=$1 AND id=$2",
        [t, options.mailId, r.client_id, r.referrer_id, r.request_id, r.note_id],
      );
    return shape(r);
  }
  const owners = await clientsFor(db, t, e.referrerEmail),
    guests = await clientsFor(db, t, e.email, e.phone);
  if (
    (options.referrerId && !owners.includes(options.referrerId)) ||
    (options.referredId && !guests.includes(options.referredId))
  )
    return bad('Selected clients must match the partner identities.');
  const referrer = options.referrerId ?? (owners.length === 1 ? owners[0] : null);
  if (!referrer || (guests.length > 1 && !options.referredId)) return shape(r);
  if ((options.referredId ?? guests[0]) === referrer)
    return bad('The referred participant cannot be the referring client.');
  const lead = await applyLead(
    db,
    c,
    x,
    {
      id: e.referralId,
      name: e.name,
      email: e.email,
      phone: e.phone,
      description: e.description,
      attribution: { source: 'LoyalAs', medium: 'referral' },
    },
    options.referredId,
  );
  if (!lead.requestId) return shape(r);
  const client =
    lead.clientId ??
    (await db.query('SELECT client_id FROM requests WHERE tenant_id=$1 AND id=$2', [t, lead.requestId])).rows[0]
      .client_id;
  if (client === referrer) return bad('Referring and referred participants must be different clients.');
  const name = (await db.query('SELECT display_name FROM clients WHERE tenant_id=$1 AND id=$2', [t, referrer]))
    .rows[0].display_name;
  const note = await linkedNote(
    db,
    c,
    'request',
    lead.requestId,
    'LoyalAs referral from ' +
      name +
      '\n' +
      e.description +
      (e.credit ? '\nPartner-reported credit: ' + e.credit : ''),
  );
  const result = shape(
    (
      await db.query(
        "UPDATE customer_partner_inbound SET client_id=$3,referrer_id=$4,request_id=$5,note_id=$6,status='applied' WHERE tenant_id=$1 AND id=$2 RETURNING *",
        [t, r.id, client, referrer, lead.requestId, note],
      )
    ).rows[0],
  );
  if (options.mailId)
    await db.query(
      "UPDATE customer_partner_inbound SET status='applied',client_id=$3,referrer_id=$4,request_id=$5,note_id=$6 WHERE tenant_id=$1 AND id=$2",
      [t, options.mailId, client, referrer, lead.requestId, note],
    );
  return result;
}
export async function receiverContext(
  db: PoolClient,
  t: string,
  k: CustomerPartner,
  con: string,
  key: string,
  mode: 'bridge' | 'postmark',
) {
  const x = await installation(db, t, k, con);
  const c = await delegated(db, t, x.member_id, x.grant_id),
    { s } = await settings(db, c, k, x.id);
  if (!s.credential_digest || key.length !== 43 || !timingSafeEqual(hash(key), s.credential_digest))
    return forbidden('Invalid partner authorization.');
  if (mode === 'postmark' && k !== 'loyalas') return forbidden('Email intake is unavailable.');
  return { c, x, s };
}
export async function collectReferralMail(
  db: PoolClient,
  c: WorkContext,
  x: Installed,
  mailbox: string,
  i: Wire,
) {
  capability(db, c, x, 'lead:ingest');
  const domain = process.env.FSM_PARTNER_MAIL_DOMAIN;
  if (!domain || i.OriginalRecipient !== mailbox + '@' + domain)
    return forbidden('Unrecognized forwarding address.');
  if (
    typeof i.MessageID !== 'string' ||
    !i.MessageID ||
    i.MessageID.length > 200 ||
    typeof i.TextBody !== 'string' ||
    i.TextBody.length > 16000 ||
    typeof i.From !== 'string' ||
    i.From.length > 350
  )
    return bad('Invalid inbound email.');
  return shape(
    await rowEvidence(db, x, c.actor.tenantId, 'email', i.MessageID, {
      from: i.From,
      subject: String(i.Subject ?? '').slice(0, 300),
      body: i.TextBody,
    }),
  );
}

export async function matchCustomerPartnerEvent(
  db: PoolClient,
  c: WorkContext,
  k: 'hatch' | 'loyalas',
  eventId: string,
  clientId?: string,
  referrerId?: string,
) {
  admin(db, c, true);
  const t = c.actor.tenantId,
    { x } = await settings(db, c, k);
  const row = (
    await db.query(
      'SELECT payload,kind FROM customer_partner_inbound WHERE tenant_id=$1 AND connection_id=$2 AND grant_id=$3 AND id=$4',
      [t, x.id, x.grant_id, id(eventId)],
    )
  ).rows[0];
  if (!row || row.kind !== (k === 'hatch' ? 'message' : 'referral'))
    return lost('The partner event is unavailable.');
  return k === 'hatch'
    ? receiveHatch(db, c, row.payload, x.id, clientId)
    : receiveReferral(db, c, row.payload, { connectionId: x.id, referredId: clientId, referrerId });
}
