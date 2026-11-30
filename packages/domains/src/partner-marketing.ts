import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  type MarketingAction,
  type MarketingDispatch,
  type MarketingPartner,
  type Person,
  ProductionMarketing,
  SimulatedMarketing,
} from '../../connectors/src/partner-marketing-rails.ts';
import { type Wire, type PartnerLead, str } from '../../connectors/src/partner-rails.ts';
import {
  admin,
  installation,
  capability,
  delegated,
  credentials,
  checkOffer,
  forbidden,
} from './partner-installs.ts';
import { bad, conflict, id, lost, type WorkContext } from './workforce-access.ts';
import { applyLead } from './partner-callbacks.ts';
import { tenantTransaction } from './partner-work.ts';

const actions = new Set(['contact', 'customer_mail', 'neighbor_mail', 'review']);
const scopes = { sendjim: 'mail:send', nicejob: 'reviews:enroll', nicejob_sites: 'lead:ingest' } as const;
export function marketingKey(s: string): MarketingPartner {
  if (s === 'sendjim' || s === 'nicejob' || s === 'nicejob_sites') return s;
  return bad('Select a marketing integration.');
}
export async function marketingWorkspace(db: PoolClient, c: WorkContext, k: MarketingPartner) {
  admin(db, c);
  const t = c.actor.tenantId,
    x = await installation(db, t, k);
  capability(db, c, x, scopes[k]);
  const rules = (
    await db.query(
      'SELECT id,topic,action,template,recipient_count AS count,active FROM partner_marketing_rules WHERE tenant_id=$1 AND connection_id=$2 AND grant_id=$3 ORDER BY topic,action',
      [t, x.id, x.grant_id],
    )
  ).rows;
  const deliveries = (
    await db.query(
      'SELECT d.id,d.source_id AS "sourceId",d.state,d.detail,d.receipt,d.campaign,r.action FROM partner_marketing_deliveries d JOIN partner_marketing_rules r ON(r.tenant_id,r.id)=(d.tenant_id,d.rule_id) WHERE d.tenant_id=$1 AND d.connection_id=$2 AND d.grant_id=$3 ORDER BY d.created_at DESC,d.id LIMIT 100',
      [t, x.id, x.grant_id],
    )
  ).rows;
  const site =
    (
      await db.query(
        'SELECT token,site_origin AS origin FROM nicejob_site_forms WHERE tenant_id=$1 AND connection_id=$2 AND grant_id=$3',
        [t, x.id, x.grant_id],
      )
    ).rows[0] ?? null;
  return {
    rules,
    deliveries,
    site,
    endpoint: process.env.FSM_PUBLIC_API_ORIGIN ?? process.env.FSM_API_ORIGIN ?? null,
  };
}
export interface RuleInput {
  provider: string;
  topic: string;
  action: MarketingAction;
  template?: string;
  count?: number;
  active: boolean;
}
export async function setMarketingRule(db: PoolClient, c: WorkContext, i: RuleInput) {
  const k = marketingKey(i.provider),
    t = c.actor.tenantId,
    x = await installation(db, t, k);
  admin(db, c, true);
  if (
    !actions.has(i.action) ||
    k === 'nicejob_sites' ||
    (k === 'nicejob'
      ? i.action !== 'review' || i.topic !== 'job.closed'
      : i.action === 'review' ||
        (i.action === 'contact'
          ? i.topic !== 'client.changed'
          : !['payment.settled', 'job.closed'].includes(i.topic)))
  )
    return bad('This action and trigger are unavailable for the provider.');
  const scope = i.action === 'contact' ? 'contact:sync' : scopes[k];
  capability(db, c, x, scope, { resource: 'clients', action: 'read', id: x.id });
  const count = i.count ?? 1,
    template = str(i.template);
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > 100 ||
    (i.action !== 'neighbor_mail' && count !== 1) ||
    template.length > 200 ||
    (['customer_mail', 'neighbor_mail'].includes(i.action) && !template)
  )
    return bad('Select a mailing template and valid recipient count.');
  return (
    await db.query(
      `INSERT INTO partner_marketing_rules(tenant_id,connection_id,grant_id,member_id,topic,action,template,recipient_count,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
 ON CONFLICT(tenant_id,connection_id,topic,action) DO UPDATE SET grant_id=excluded.grant_id,member_id=excluded.member_id,template=excluded.template,recipient_count=excluded.recipient_count,active=excluded.active RETURNING id,topic,action,active`,
      [t, x.id, x.grant_id, c.actor.memberId, i.topic, i.action, template, count, i.active],
    )
  ).rows[0];
}
export async function marketingRecipient(
  db: PoolClient,
  t: string,
  topic: string,
  source: string,
  contactId?: string,
): Promise<Person> {
  let clientId = source,
    propertyId: string | null = null;
  if (topic === 'job.closed') {
    const job = (
      await db.query(
        "SELECT client_id,property_id FROM jobs WHERE tenant_id=$1 AND id=$2 AND status='closed'",
        [t, source],
      )
    ).rows[0];
    if (!job) return bad('The source job must be closed.');
    clientId = job.client_id;
    propertyId = job.property_id;
  } else if (topic === 'payment.settled') {
    const paid = (
      await db.query(
        `SELECT p.client_id,ARRAY(SELECT DISTINCT i.property_id FROM payment_allocations a JOIN invoices i ON(i.tenant_id,i.id)=(a.tenant_id,a.invoice_id) WHERE(a.tenant_id,a.payment_id)=(p.tenant_id,p.id) AND i.property_id IS NOT NULL) properties FROM payments p WHERE p.tenant_id=$1 AND p.id=$2 AND p.principal_minor>0`,
        [t, source],
      )
    ).rows[0];
    if (!paid || paid.properties.length > 1)
      return bad('Payment must be posted and have one mailing destination.');
    clientId = paid.client_id;
    propertyId = paid.properties[0] ?? null;
  }
  const contact = (
    await db.query(
      `SELECT ct.id,ct.display_name,email.normalized_value email,phone.normalized_value phone
 FROM clients cl JOIN contacts ct ON(ct.tenant_id,ct.client_id)=(cl.tenant_id,cl.id)
 LEFT JOIN LATERAL(SELECT normalized_value FROM contact_methods WHERE tenant_id=ct.tenant_id AND contact_id=ct.id AND kind='email' ORDER BY is_primary DESC,id LIMIT 1) email ON true
 LEFT JOIN LATERAL(SELECT normalized_value FROM contact_methods WHERE tenant_id=ct.tenant_id AND contact_id=ct.id AND kind='phone' ORDER BY is_primary DESC,id LIMIT 1) phone ON true
 WHERE cl.tenant_id=$1 AND cl.id=$2 AND ($3::uuid IS NULL OR ct.id=$3) AND cl.archived_at IS NULL AND cl.merged_into IS NULL AND coalesce((ct.communication_preferences->>'marketingAllowed')::boolean,true)
 AND NOT EXISTS(SELECT FROM channel_suppressions s WHERE s.tenant_id=cl.tenant_id AND s.resumed_at IS NULL AND (lower(s.address)=lower(email.normalized_value) OR s.address=phone.normalized_value))
 ORDER BY ct.billing_contact DESC,ct.id LIMIT 1`,
      [t, clientId, contactId ?? null],
    )
  ).rows[0];
  if (!contact) return bad('No eligible marketing contact is available.');
  const props = (
    await db.query(
      'SELECT address_line AS line,city,region,postal_code AS postal,country_code AS country FROM properties WHERE tenant_id=$1 AND client_id=$2 AND merged_into IS NULL AND ($3::uuid IS NULL OR id=$3) ORDER BY id LIMIT 2',
      [t, clientId, propertyId],
    )
  ).rows;
  const address =
    props.length === 1 && props[0].region && props[0].postal ? (props[0] as Person['address']) : null;
  return {
    clientId,
    contactId: contact.id,
    name: contact.display_name,
    email: contact.email,
    phone: contact.phone,
    address,
  };
}
export async function queueMarketing(
  db: PoolClient,
  c: WorkContext,
  k: 'sendjim' | 'nicejob',
  ruleId: string,
  sourceId: string,
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, k);
  const r = (
    await db.query(
      'SELECT * FROM partner_marketing_rules WHERE tenant_id=$1 AND id=$2 AND connection_id=$3 AND grant_id=$4 AND active',
      [t, id(ruleId), x.id, x.grant_id],
    )
  ).rows[0];
  if (!r) return lost('No active rule is available.');
  capability(db, c, x, r.action === 'contact' ? 'contact:sync' : scopes[k], {
    resource: r.topic === 'payment.settled' ? 'payments' : r.topic === 'job.closed' ? 'jobs' : 'clients',
    action: 'read',
    id: sourceId,
  });
  await marketingRecipient(db, t, r.topic, id(sourceId));
  const targets =
    r.action === 'contact'
      ? (
          await db.query('SELECT id FROM contacts WHERE tenant_id=$1 AND client_id=$2 ORDER BY id', [
            t,
            sourceId,
          ])
        ).rows.map((p) => p.id)
      : [null];
  for (const target of targets)
    await db.query(
      `INSERT INTO partner_marketing_deliveries(tenant_id,rule_id,grant_id,connection_id,source_id,event_key,campaign,recipient_count,member_id,contact_id) VALUES($1,$2,$3,$4,$5,$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,rule_id,event_key,contact_id) DO NOTHING`,
      [t, r.id, x.grant_id, x.id, sourceId, r.template, r.recipient_count, c.actor.memberId, target],
    );
  return (
    await db.query(
      'SELECT id,state FROM partner_marketing_deliveries WHERE tenant_id=$1 AND rule_id=$2 AND event_key=$3 ORDER BY id LIMIT 1',
      [t, r.id, sourceId],
    )
  ).rows[0];
}
export async function runMarketingDelivery(pool: Pool, t: string) {
  const job = await tenantTransaction(pool, t, async (db) => {
    await db.query(
      "UPDATE partner_marketing_deliveries SET state='review',detail='Delivery was interrupted. Check the partner receipt before sending again.' WHERE tenant_id=$1 AND state='dispatching' AND claimed_at<now()-interval '3 minutes'",
      [t],
    );
    return (
      await db.query(
        `WITH candidate AS (SELECT id FROM partner_marketing_deliveries WHERE tenant_id=$1 AND state='queued' ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
  UPDATE partner_marketing_deliveries d SET state='dispatching',claimed_at=now() FROM candidate WHERE d.id=candidate.id AND d.tenant_id=$1 RETURNING d.id`,
        [t],
      )
    ).rows[0];
  });
  if (!job) return false;
  let submitted = false;
  try {
    await tenantTransaction(pool, t, async (db) => {
      const r = (
        await db.query(
          `SELECT d.*,r.active,r.topic,r.action,r.member_id AS configured_by,r.grant_id AS rule_grant,c.provider_key AS provider FROM partner_marketing_deliveries d JOIN partner_marketing_rules r ON(r.tenant_id,r.id)=(d.tenant_id,d.rule_id)
    JOIN connector_connections c ON(c.tenant_id,c.id)=(d.tenant_id,d.connection_id) WHERE d.tenant_id=$1 AND d.id=$2 AND d.state='dispatching' FOR UPDATE OF d`,
          [t, job.id],
        )
      ).rows[0];
      if (!r) return;
      const x = await installation(db, t, r.provider, r.connection_id);
      if (!r.active || r.rule_grant !== r.grant_id || x.grant_id !== r.grant_id)
        return forbidden('Authorization or rule has changed.');
      for (const who of new Set<string>([x.member_id, r.configured_by, r.member_id])) {
        const c = await delegated(db, t, who, x.grant_id);
        checkOffer(db, c, r.provider);
        for (const resource of new Set([
          'clients',
          r.topic === 'job.closed' ? 'jobs' : r.topic === 'payment.settled' ? 'payments' : 'clients',
        ]))
          capability(
            db,
            c,
            x,
            r.action === 'contact' ? 'contact:sync' : scopes[r.provider as MarketingPartner],
            { resource, action: 'read', id: r.source_id },
          );
      }
      const person = await marketingRecipient(db, t, r.topic, r.source_id, r.contact_id ?? undefined);
      if (r.provider === 'sendjim' && person.address?.country !== 'US')
        return bad('A single deliverable US address is required.');
      if (r.provider === 'nicejob' && !person.email && !person.phone)
        return bad('Provide a contact with an eligible delivery channel.');
      const input: MarketingDispatch = {
        key: r.id,
        action: r.action,
        sourceId: r.source_id,
        template: r.campaign,
        count: r.recipient_count,
        person,
      };
      const port =
        x.mode === 'production'
          ? new ProductionMarketing(r.provider, await credentials(db, t, x))
          : new SimulatedMarketing({
              save: async (key, payload) => {
                await db.query(
                  'INSERT INTO provider_sim_objects(tenant_id,connection_id,remote_key,content) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                  [t, x.id, 'delivered/' + key, payload],
                );
              },
            });
      const contactKey = 'nicejob-person/' + person.contactId;
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        t + '/' + x.id + '/' + contactKey,
      ]);
      const prior = (
        await db.query(
          'SELECT external_id FROM partner_person_mappings WHERE tenant_id=$1 AND connection_id=$2 AND contact_id=$3',
          [t, x.id, person.contactId],
        )
      ).rows[0]?.external_id;
      submitted = true;
      const result = await port.dispatch(input, prior);
      if (result.personId)
        await db.query(
          'INSERT INTO partner_person_mappings(tenant_id,connection_id,contact_id,external_id) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,connection_id,contact_id) DO UPDATE SET external_id=excluded.external_id',
          [t, x.id, person.contactId, result.personId],
        );
      await db.query(
        'UPDATE partner_marketing_deliveries SET state=$3,receipt=$4 WHERE tenant_id=$1 AND id=$2',
        [t, job.id, result.state, result.reference],
      );
    });
  } catch (e) {
    await tenantTransaction(pool, t, (db) =>
      db.query(
        "UPDATE partner_marketing_deliveries SET state=$3,detail=$4 WHERE tenant_id=$1 AND id=$2 AND state='dispatching'",
        [
          t,
          job.id,
          submitted ? 'review' : 'blocked',
          submitted
            ? 'Check the partner receipt before attempting another delivery.'
            : (e instanceof Error ? e.message : 'Access unavailable.').slice(0, 200),
        ],
      ),
    );
  }
  return true;
}
export async function configureSite(db: PoolClient, c: WorkContext, origin: string) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'nicejob_sites');
  admin(db, c, true);
  capability(db, c, x, 'lead:ingest');
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return bad('Enter the HTTPS origin of your NiceJob site.');
  }
  if (
    u.origin !== origin ||
    (u.protocol !== 'https:' &&
      !(x.mode === 'simulator' && u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname)))
  )
    return bad('Use an HTTPS origin without credentials, path, query or fragment.');
  return (
    await db.query(
      'INSERT INTO nicejob_site_forms(tenant_id,connection_id,grant_id,site_origin) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,connection_id) DO UPDATE SET grant_id=excluded.grant_id,site_origin=excluded.site_origin,token=gen_random_uuid() RETURNING token,site_origin AS origin',
      [t, x.id, x.grant_id, origin],
    )
  ).rows[0];
}
export function formLead(b: Wire): PartnerLead {
  const key = id(b.submissionId),
    email = str(b.email).toLowerCase(),
    name = str(b.name),
    description = str(b.description);
  if (
    !name ||
    name.length > 200 ||
    !email ||
    email.length > 254 ||
    !/^\S+@\S+\.\S+$/.test(email) ||
    !description ||
    description.length > 4000 ||
    str(b.phone).length > 40
  )
    return bad('Enter a name, valid email and service request.');
  return {
    id: key,
    name,
    email,
    phone: str(b.phone) || undefined,
    description,
    attribution: {
      source: 'NiceJob Sites',
      medium: 'website',
      campaign: str(b.campaign).slice(0, 120) || undefined,
    },
  };
}
export async function siteSubmission(db: PoolClient, c: WorkContext, b: Wire, expected?: string) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'nicejob_sites', expected);
  const lead = formLead(b);
  const fingerprint = createHash('sha256').update(JSON.stringify(lead)).digest();
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/' + x.id + '/' + lead.id]);
  const prior = (
    await db.query(
      'SELECT content_hash,applied_result FROM provider_callback_receipts WHERE tenant_id=$1 AND connection_id=$2 AND event_key=$3',
      [t, x.id, 'form/' + lead.id],
    )
  ).rows[0];
  capability(db, c, x, 'lead:ingest', { resource: 'requests', action: 'create', id: x.id });
  if (prior) {
    if (!prior.content_hash.equals(fingerprint))
      return conflict('A different submission already uses this identifier.');
    return prior.applied_result;
  }
  const result = await applyLead(db, c, x, lead);
  await db.query(
    'INSERT INTO provider_callback_receipts(tenant_id,connection_id,event_key,content_hash,applied_result) VALUES($1,$2,$3,$4,$5)',
    [t, x.id, 'form/' + lead.id, fingerprint, result],
  );
  return result;
}
