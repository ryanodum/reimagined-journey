import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  readBid,
  contactHash,
  BidContactLive,
  BidSandbox,
  type Handoff,
  type BidPerson,
} from '../../connectors/src/responsibid.ts';
import { ProviderError } from '../../connectors/src/partner-rails.ts';
import { PartnerSimulator } from '../../connectors/src/partner-simulator.ts';
import {
  installation,
  capability,
  delegated,
  credentials,
  type Installed,
  forbidden,
} from './partner-installs.ts';
import { tenantTransaction } from './partner-work.ts';
import { command, id, lost, conflict, bad, type WorkContext } from './workforce-access.ts';
import { replaceMethods, setContactMethods, normalizeContactMethod, type MethodInput } from './crm.ts';
import { createJob } from './jobs.ts';
import type { RoleKey } from './identity.ts';
const hash = (v: string) => createHash('sha256').update(v).digest();
async function access(
  db: PoolClient,
  c: WorkContext,
  x: Installed,
  scope: string,
  resource: string,
  act: string
) {
  for (const actor of [c, await delegated(db, c.actor.tenantId, x.member_id, x.grant_id)])
    capability(db, actor, x, scope, { resource, action: act, id: x.id });
}
async function person(db: PoolClient, t: string, k: string) {
  const ct = (
    await db.query('SELECT id,display_name,client_id,revision FROM contacts WHERE tenant_id=$1 AND id=$2', [
      t,
      id(k),
    ])
  ).rows[0];
  if (!ct) return lost('Contact unavailable.');
  const methods = (
    await db.query<{ kind: 'email' | 'phone'; value: string; primary: boolean; label: string | null }>(
      'SELECT kind,normalized_value AS value,is_primary AS primary,label FROM contact_methods WHERE tenant_id=$1 AND contact_id=$2 ORDER BY is_primary DESC,id',
      [t, k]
    )
  ).rows;
  const [first, ...last] = ct.display_name.split(/\s+/);
  return {
    ct,
    methods,
    profile: {
      first,
      last: last.join(' '),
      email: methods.find((x) => x.kind === 'email')?.value ?? '',
      phone: methods.find((x) => x.kind === 'phone')?.value ?? '',
    },
  };
}
async function inboundPerson(
  db: PoolClient,
  c: WorkContext,
  k: string,
  p: BidPerson,
  linked?: { connection: string; remote: string }
) {
  const t = c.actor.tenantId,
    { ct, methods } = await person(db, t, k);
  const keep: MethodInput[] = [];
  for (const [kind, v] of [
    ['email', p.email],
    ['phone', p.phone],
  ] as const) {
    const primary = methods.find((m) => m.kind === kind),
      value = v ? normalizeContactMethod(kind, v) : null;
    for (const e of methods.filter((e) => e.kind === kind && e !== primary && e.value !== value)) keep.push(e);
    if (value) keep.push({ kind, value, primary: true, label: primary?.label });
  }
  if (linked) {
    // A verified provider callback acts only on the contact already linked by an operator.
    // Its grant cannot be used as a general-purpose CRM session.
    const binding = await db.query(
      `SELECT FROM responsibid_contact_links l JOIN connector_connections x ON(x.tenant_id,x.id)=(l.tenant_id,l.connection_id)
   JOIN oauth_grants g ON(g.tenant_id,g.id,g.member_id)=(x.tenant_id,x.grant_id,x.member_id)
   WHERE l.tenant_id=$1 AND l.connection_id=$2 AND l.remote_contact=$3 AND l.contact_id=$4 AND x.provider_key='responsibid' AND x.status='connected'
   AND g.id=$5 AND x.member_id=$6 AND g.revoked_at IS NULL AND g.scopes @> ARRAY['contact:sync']::text[] FOR SHARE OF x,l`,
      [t, linked.connection, linked.remote, k, c.actor.sessionId, c.actor.memberId]
    );
    if (!binding.rowCount) return forbidden('The current provider grant does not cover this linked contact.');
    await replaceMethods(db, t, k, keep);
    await db.query(
      "INSERT INTO audit_events(tenant_id,actor_type,actor_id,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,'member',$2,'contact.responsibid_sync','contact',$3,$4,gen_random_uuid())",
      [t, c.actor.memberId, k, { connectionId: linked.connection, remoteContact: linked.remote }]
    );
  } else
    await setContactMethods(db, c.actor, {
      requestId: randomUUID(),
      clientId: ct.client_id,
      contactId: k,
      methods: keep,
    });
  await db.query('UPDATE contacts SET display_name=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2', [
    t,
    k,
    [p.first, p.last].filter(Boolean).join(' '),
  ]);
  return contactHash((await person(db, t, k)).profile);
}
export async function responsibilityWorkspace(db: PoolClient, c: WorkContext) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'responsibid');
  await access(db, c, x, 'bid:import', 'jobs', 'create');
  await access(db, c, x, 'bid:import', 'pricing', 'read');
  await access(db, c, x, 'contact:sync', 'clients', 'edit');
  await access(db, c, x, 'bid:import', 'properties', 'read');
  const bids = (
    await db.query(
      'SELECT id,bid_ref AS ref,version,payload,job_id AS "jobId",received_at AS "receivedAt" FROM responsibid_bids WHERE tenant_id=$1 AND connection_id=$2 ORDER BY received_at DESC LIMIT 100',
      [t, x.id]
    )
  ).rows;
  const contacts = (
    await db.query(
      'SELECT c.id,c.display_name AS name,c.client_id AS "clientId",l.remote_contact AS "externalContact",l.last_error AS "syncError" FROM contacts c LEFT JOIN responsibid_contact_links l ON l.tenant_id=c.tenant_id AND l.contact_id=c.id AND l.connection_id=$2 WHERE c.tenant_id=$1 ORDER BY c.display_name LIMIT 500',
      [t, x.id]
    )
  ).rows;
  const properties = (
    await db.query(
      'SELECT id,address_line AS address,client_id AS "clientId" FROM properties WHERE tenant_id=$1 AND merged_into IS NULL ORDER BY address_line LIMIT 500',
      [t]
    )
  ).rows;
  const members = (
    await db.query(
      "SELECT id,display_name AS name FROM members WHERE tenant_id=$1 AND state='active' ORDER BY display_name",
      [t]
    )
  ).rows;
  return { bids, contacts, properties, members };
}
export async function rotateResponsibidFeed(db: PoolClient, c: WorkContext) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'responsibid');
  await access(db, c, x, 'contact:sync', 'clients', 'edit');
  const key = randomBytes(32).toString('base64url');
  await db.query(
    'INSERT INTO responsibid_feeds(tenant_id,connection_id,token_hash) VALUES($1,$2,$3) ON CONFLICT(tenant_id,connection_id) DO UPDATE SET token_hash=EXCLUDED.token_hash,rotated_at=now()',
    [t, x.id, hash(key)]
  );
  const origin = new URL(
    process.env.FSM_PUBLIC_API_ORIGIN ?? process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000'
  );
  if (x.mode === 'production' && origin.protocol !== 'https:')
    return bad('An HTTPS public API origin is required.');
  return { url: origin.origin + '/v1/responsibid/bids/' + t + '/' + x.id + '/' + key };
}
async function receive(db: PoolClient, c: WorkContext, x: Installed, wire: unknown) {
  await access(db, c, x, 'contact:sync', 'clients', 'edit');
  const t = c.actor.tenantId,
    b = readBid(wire),
    digest = hash(JSON.stringify(b));
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/' + x.id + '/' + b.contactId]);
  const old = (
    await db.query(
      'SELECT id,payload,content_hash,job_id FROM responsibid_bids WHERE tenant_id=$1 AND connection_id=$2 AND bid_ref=$3 FOR UPDATE',
      [t, x.id, b.bid]
    )
  ).rows[0];
  if (
    old &&
    (
      await db.query('SELECT FROM responsibid_receipts WHERE tenant_id=$1 AND bid_id=$2 AND payload_hash=$3', [
        t,
        old.id,
        digest,
      ])
    ).rowCount
  )
    return { id: old.id, replay: true };
  const item = (
    await db.query(
      `INSERT INTO responsibid_bids(tenant_id,connection_id,bid_ref,remote_contact,remote_property,payload,content_hash) VALUES($1,$2,$3,$4,$5,$6,$7)
 ON CONFLICT(tenant_id,connection_id,bid_ref) DO UPDATE SET payload=excluded.payload,content_hash=excluded.content_hash,version=responsibid_bids.version+1,received_at=now() WHERE responsibid_bids.remote_contact=excluded.remote_contact AND responsibid_bids.remote_property=excluded.remote_property RETURNING id`,
      [t, x.id, b.bid, b.contactId, b.propertyId, b, digest]
    )
  ).rows[0];
  if (!item) return conflict('The existing bid points to a different customer or service property.');
  await db.query('INSERT INTO responsibid_receipts(tenant_id,bid_id,payload_hash) VALUES($1,$2,$3)', [
    t,
    item.id,
    digest,
  ]);
  const link = (
    await db.query(
      'SELECT * FROM responsibid_contact_links WHERE tenant_id=$1 AND connection_id=$2 AND remote_contact=$3 FOR UPDATE',
      [t, x.id, b.contactId]
    )
  ).rows[0];
  if (link && !link.remote_hash.equals(contactHash(b.person))) {
    const local = await person(db, t, link.contact_id);
    if (!link.local_hash.equals(contactHash(local.profile))) {
      await db.query(
        "UPDATE responsibid_contact_links SET last_error='Both contact records changed; review sync direction' WHERE tenant_id=$1 AND connection_id=$2 AND remote_contact=$3",
        [t, x.id, b.contactId]
      );
    } else {
      const fresh = await inboundPerson(db, c, link.contact_id, b.person, {
        connection: x.id,
        remote: b.contactId,
      });
      await db.query(
        'UPDATE responsibid_contact_links SET local_hash=$4,remote_hash=$5,last_error=NULL,outbound_attempts=0,outbound_due=false WHERE tenant_id=$1 AND connection_id=$2 AND remote_contact=$3',
        [t, x.id, b.contactId, fresh, contactHash(b.person)]
      );
    }
  }
  return { id: item.id, replay: false };
}
export async function receiveResponsibid(pool: Pool, t: string, xid: string, token: string, wire: unknown) {
  return tenantTransaction(pool, t, async (db) => {
    if (!/^[\w-]{43}$/.test(token)) return forbidden('Invalid feed.');
    const f = (
      await db.query('SELECT token_hash FROM responsibid_feeds WHERE tenant_id=$1 AND connection_id=$2', [
        t,
        id(xid),
      ])
    ).rows[0];
    if (!f || !timingSafeEqual(f.token_hash, hash(token))) return forbidden('Invalid feed.');
    const x = await installation(db, t, 'responsibid', xid),
      c = await delegated(db, t, x.member_id, x.grant_id);
    return receive(db, c, x, wire);
  });
}
export async function simulateResponsibid(db: PoolClient, c: WorkContext, wire: unknown) {
  const x = await installation(db, c.actor.tenantId, 'responsibid');
  if (x.mode !== 'simulator' || process.env.FSM_PARTNER_MODE === 'production')
    return forbidden('Local simulator unavailable.');
  return receive(db, c, x, wire);
}
export async function importResponsiBidProposal(
  db: PoolClient,
  c: WorkContext,
  i: {
    commandId: string;
    bidId: string;
    revision: number;
    propertyId: string;
    contactId: string;
    memberId?: string;
    acceptContactSync: boolean;
  }
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'responsibid');
  await access(db, c, x, 'bid:import', 'jobs', 'create');
  await access(db, c, x, 'bid:import', 'pricing', 'read');
  await access(db, c, x, 'contact:sync', 'clients', 'edit');
  await access(db, c, x, 'bid:import', 'properties', 'read');
  if (!i.acceptContactSync) return bad('Approve the linked billing contact before importing.');
  return command(db, c, 'responsibid.job', i, async () => {
    const r = (
      await db.query(
        'SELECT id,version,payload,job_id FROM responsibid_bids WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 FOR UPDATE',
        [t, x.id, id(i.bidId)]
      )
    ).rows[0];
    if (!r) return lost('Bid unavailable.');
    if (r.job_id) return conflict('The proposal has already been transferred.');
    if (i.revision !== r.version) return conflict('Refresh the incoming bid before transfer.');
    const b = r.payload as Handoff,
      local = await person(db, t, i.contactId),
      p = (
        await db.query(
          'SELECT id,client_id,address_line,country_code FROM properties WHERE tenant_id=$1 AND id=$2 AND merged_into IS NULL',
          [t, id(i.propertyId)]
        )
      ).rows[0];
    if (
      !p ||
      p.client_id !== local.ct.client_id ||
      p.country_code !== b.address.country ||
      p.address_line.trim().toLowerCase() !== b.address.street.trim().toLowerCase()
    )
      return conflict('Select the local contact and matching service address for the same customer.');
    const link = (
      await db.query(
        'SELECT contact_id FROM responsibid_contact_links WHERE tenant_id=$1 AND connection_id=$2 AND remote_contact=$3 FOR UPDATE',
        [t, x.id, b.contactId]
      )
    ).rows[0];
    if (link && link.contact_id !== local.ct.id)
      return conflict('This partner contact is already linked to another local contact.');
    const actor = (
      await db.query(
        'SELECT identity_id AS "identityId",role_key AS "roleKey" FROM members WHERE tenant_id=$1 AND id=$2',
        [t, c.actor.memberId]
      )
    ).rows[0] as { identityId: string; roleKey: RoleKey };
    const tz = (await db.query('SELECT timezone FROM tenants WHERE id=$1', [t])).rows[0].timezone;
    const m = i.memberId ? id(i.memberId) : undefined;
    if (b.booking && !m) return bad('Choose the locally assigned CrewCal worker.');
    if (!b.booking && m) return bad('This bid has no CrewCal appointment.');
    if (b.booking && m) {
      await access(db, c, x, 'crew:schedule', 'schedule', 'edit');
      await db.query('SELECT id FROM members WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, m]);
      const overlap = await db.query(
        `SELECT FROM schedule_assignments a JOIN schedule_items s ON(s.tenant_id,s.id)=(a.tenant_id,a.schedule_item_id)
 WHERE a.tenant_id=$1 AND a.member_id=$2 AND s.state='open' AND s.kind IN('visit','task','assessment') AND s.starts_at IS NOT NULL AND s.ends_at IS NOT NULL
 AND tstzrange(s.starts_at,s.ends_at,'[)') && tstzrange(($3::date+$4::time) AT TIME ZONE $5,(($3::date+$4::time) AT TIME ZONE $5)+make_interval(mins=>$6),'[)')`,
        [t, m, b.booking.day, b.booking.localTime, tz, b.booking.durationMinutes]
      );
      if (overlap.rowCount) return conflict('The CrewCal appointment conflicts with assigned work.');
    }
    const job = await createJob(
      db,
      { ...c, actor: { ...c.actor, ...actor } },
      {
        requestId: randomUUID(),
        clientId: p.client_id,
        propertyId: p.id,
        kind: 'one_off',
        title: b.title,
        lines: b.lines,
        visits: b.booking ? [{ ...b.booking, tzid: tz, memberIds: [m!] }] : undefined,
      }
    );
    if (!link) {
      const fresh = await inboundPerson(db, c, local.ct.id, b.person);
      await db.query(
        'INSERT INTO responsibid_contact_links(tenant_id,connection_id,remote_contact,contact_id,local_hash,remote_hash,linked_by) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [t, x.id, b.contactId, local.ct.id, fresh, contactHash(b.person), c.actor.memberId]
      );
    }
    await db.query('UPDATE responsibid_bids SET job_id=$3,transferred_at=now() WHERE tenant_id=$1 AND id=$2', [
      t,
      r.id,
      job.id,
    ]);
    return { bidId: r.id, jobId: job.id };
  });
}
export async function syncResponsibidContact(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; bidId: string; version: number; direction: 'outbound' | 'inbound' }
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'responsibid');
  await access(db, c, x, 'contact:sync', 'clients', 'edit');
  if (!['outbound', 'inbound'].includes(i.direction)) return bad('Choose a sync direction.');
  return command(db, c, 'responsibid.contact', i, async () => {
    const r = (
      await db.query(
        'SELECT b.payload,b.version,l.contact_id,l.remote_contact FROM responsibid_bids b JOIN responsibid_contact_links l ON(l.tenant_id,l.connection_id,l.remote_contact)=(b.tenant_id,b.connection_id,b.remote_contact) WHERE b.tenant_id=$1 AND b.connection_id=$2 AND b.id=$3 FOR UPDATE OF b,l',
        [t, x.id, id(i.bidId)]
      )
    ).rows[0];
    if (!r || r.version !== i.version) return conflict('Refresh the linked contact first.');
    const b = r.payload as Handoff;
    let profile = (await person(db, t, r.contact_id)).profile;
    if (i.direction === 'inbound') {
      await inboundPerson(db, c, r.contact_id, b.person);
      profile = (await person(db, t, r.contact_id)).profile;
    } else {
      const port =
        x.mode === 'simulator'
          ? new BidSandbox(new PartnerSimulator(db, t, x.id))
          : new BidContactLive(await credentials(db, t, x));
      await port.update(r.remote_contact, profile, i.commandId);
    }
    await db.query(
      'UPDATE responsibid_contact_links SET local_hash=$4,remote_hash=$5,last_error=NULL,outbound_attempts=0,outbound_due=false WHERE tenant_id=$1 AND connection_id=$2 AND remote_contact=$3',
      [
        t,
        x.id,
        r.remote_contact,
        contactHash(profile),
        contactHash(i.direction === 'inbound' ? b.person : profile),
      ]
    );
    return { contactId: r.contact_id, direction: i.direction };
  });
}
/** The trigger only marks dirty linked records. No generic CRM export or polling of unrelated contacts. */
export async function drainResponsibidContacts(pool: Pool, t: string) {
  return tenantTransaction(pool, t, async (db) => {
    const link = (
      await db.query(
        `SELECT l.* FROM responsibid_contact_links l JOIN connector_connections c ON(c.tenant_id,c.id)=(l.tenant_id,l.connection_id)
 WHERE l.tenant_id=$1 AND c.status='connected' AND l.outbound_due AND l.last_error IS NULL AND l.next_attempt_at<=now() ORDER BY l.next_attempt_at,l.contact_id LIMIT 1 FOR UPDATE OF l SKIP LOCKED`,
        [t],
      )
    ).rows[0];
    if (!link) return false;
    try {
      const x = await installation(db, t, 'responsibid', link.connection_id),
        c = await delegated(db, t, link.linked_by, x.grant_id);
      await access(db, c, x, 'contact:sync', 'clients', 'edit');
      const current = (await person(db, t, link.contact_id)).profile,
        digest = contactHash(current);
      const port =
        x.mode === 'simulator'
          ? new BidSandbox(new PartnerSimulator(db, t, x.id))
          : new BidContactLive(await credentials(db, t, x));
      await port.update(
        link.remote_contact,
        current,
        hash(
          [t, x.id, link.remote_contact, link.outbound_revision, digest.toString('hex')].join('/'),
        ).toString('hex'),
      );
      await db.query(
        'UPDATE responsibid_contact_links SET outbound_due=false,outbound_attempts=0,local_hash=$4,remote_hash=$4 WHERE tenant_id=$1 AND connection_id=$2 AND remote_contact=$3',
        [t, x.id, link.remote_contact, digest],
      );
    } catch (e) {
      const reason = e instanceof Error ? e.message : 'Contact update requires review';
      const shouldRetry =
        e instanceof ProviderError && e.category === 'transient' && link.outbound_attempts < 7;
      await db.query(
        `UPDATE responsibid_contact_links
         SET outbound_attempts=least(8,outbound_attempts+1),
             last_error=CASE WHEN $5 THEN NULL ELSE $4 END,
             next_attempt_at=CASE WHEN $5 THEN now()+make_interval(secs=>15*(1<<outbound_attempts)) ELSE next_attempt_at END
         WHERE tenant_id=$1 AND connection_id=$2 AND remote_contact=$3`,
        [t, link.connection_id, link.remote_contact, reason.slice(0, 250), shouldRetry],
      );
    }
    return true;
  });
}
