import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { MailchimpAudience, LocalAudience } from '../../connectors/src/mailchimp-audience.ts';
import { PartnerSimulator } from '../../connectors/src/partner-simulator.ts';
import { str, type Wire } from '../../connectors/src/partner-rails.ts';
import { digest } from './intake-validation.ts';
import { capability, credentials, installation, type Installed } from './partner-installs.ts';
import { bad, id, type WorkContext } from './workforce-access.ts';
import { enqueue } from './partner-work.ts';
async function port(db: PoolClient, t: string, x: Installed) {
  if (x.mode === 'production') return new MailchimpAudience(await credentials(db, t, x));
  const local = new PartnerSimulator(db, t, x.id);
  return new LocalAudience(
    async (k) => (await local.read(k)) ?? {},
    (k, v) => local.write(k, v),
  );
}
export async function audienceView(db: PoolClient, c: WorkContext) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'mailchimp');
  capability(db, c, x, 'audience:write', { resource: 'clients', action: 'read', id: x.id });
  return {
    lists: await (await port(db, t, x)).lists(),
    synced: (
      await db.query(
        'SELECT audience_ref audience,count(*) FILTER(WHERE consented)::int AS subscribers,count(*) FILTER(WHERE NOT consented)::int AS suppressed,max(synced_at) AS "lastSync" FROM partner_audience_members WHERE tenant_id=$1 AND connection_id=$2 GROUP BY audience_ref ORDER BY audience_ref',
        [t, x.id],
      )
    ).rows,
  };
}
export async function syncAudience(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; audience: string },
) {
  const choices = await audienceView(db, c);
  if (!choices.lists.some((l) => l.id === i.audience))
    return bad('Select an audience in the connected Mailchimp account.');
  return enqueue(db, c, 'mailchimp', {
    commandId: id(i.commandId),
    operation: 'audience.sync',
    inputs: { audience: i.audience },
  });
}
export async function audienceBatch(db: PoolClient, c: WorkContext, x: Installed, i: Wire, taskId: string) {
  const t = c.actor.tenantId,
    audience = str(i.audience),
    after = str(i.after),
    remote = await port(db, t, x);
  if (!audience) return bad('A Mailchimp audience is required.');
  const rows = (
    await db.query(
      `WITH consent AS(
 SELECT lower(m.normalized_value) email,min(ct.display_name) AS name,array_agg(DISTINCT tg.label) FILTER(WHERE tg.label IS NOT NULL) tags
 FROM contact_methods m JOIN contacts ct ON(ct.tenant_id,ct.id)=(m.tenant_id,m.contact_id) JOIN clients cl ON(cl.tenant_id,cl.id)=(ct.tenant_id,ct.client_id)
 LEFT JOIN client_tag_assignments a ON(a.tenant_id,a.client_id)=(cl.tenant_id,cl.id) LEFT JOIN client_tags tg ON(tg.tenant_id,tg.id)=(a.tenant_id,a.tag_id)
 WHERE cl.tenant_id=$1 AND cl.archived_at IS NULL AND cl.merged_into IS NULL AND m.kind='email' AND lower(m.normalized_value)>$4
 AND coalesce((ct.communication_preferences->>'marketingAllowed')::boolean,false) AND coalesce((ct.communication_preferences->>'emailAllowed')::boolean,true)
 AND NOT EXISTS(SELECT 1 FROM channel_suppressions s WHERE s.tenant_id=cl.tenant_id AND s.channel='email' AND lower(s.address)=lower(m.normalized_value) AND s.resumed_at IS NULL)
 GROUP BY lower(m.normalized_value)),prior AS(SELECT email,owned_tags,consented FROM partner_audience_members WHERE tenant_id=$1 AND connection_id=$2 AND audience_ref=$3 AND email>$4)
 SELECT coalesce(c.email,p.email) email,coalesce(c.name,'') AS name,coalesce(c.tags,'{}') tags,coalesce(p.owned_tags,'{}') AS "priorTags",p.email IS NOT NULL AS known,c.email IS NOT NULL AS consent
 FROM consent c FULL OUTER JOIN prior p USING(email) WHERE c.email IS NOT NULL OR p.consented ORDER BY coalesce(c.email,p.email) LIMIT 26`,
      [t, x.id, audience, after],
    )
  ).rows;
  const batch = rows.slice(0, 25);
  for (const r of batch) {
    await remote.apply(audience, {
      email: r.email,
      name: r.name,
      tags: r.tags,
      priorTags: r.priorTags,
      known: r.known,
      consent: r.consent,
    });
    await db.query(
      `INSERT INTO partner_audience_members(tenant_id,connection_id,audience_ref,email,owned_tags,consented) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,connection_id,audience_ref,email) DO UPDATE SET owned_tags=EXCLUDED.owned_tags,consented=EXCLUDED.consented,synced_at=now()`,
      [t, x.id, audience, r.email, r.consent ? r.tags : r.priorTags, r.consent],
    );
  }
  // A page is idempotent at Mailchimp. The continuation and acknowledgement commit together.
  const more = rows.length > 25,
    next = randomUUID(),
    inputs = more ? { audience, after: batch.at(-1)!.email } : { audience },
    key = more ? 'page/' + taskId : 'hour/' + audience + '/' + (Math.floor(Date.now() / 3600000) + 1);
  const inserted = await db.query(
    `INSERT INTO connector_jobs(tenant_id,id,connection_id,operation,idempotency_key,payload_ref,run_at,status) VALUES($1,$2,$3,'audience.sync',$4,$2::uuid::text,CASE WHEN $5::boolean THEN now() ELSE date_trunc('hour',now())+interval '1 hour' END,'ready') ON CONFLICT(tenant_id,connection_id,operation,idempotency_key) DO NOTHING`,
    [t, next, x.id, key, more],
  );
  if (inserted.rowCount)
    await db.query(
      'INSERT INTO provider_operations(tenant_id,id,connection_id,member_id,inputs,input_hash) VALUES($1,$2,$3,$4,$5,$6)',
      [t, next, x.id, c.actor.memberId, inputs, digest(inputs)],
    );
  return { audience, members: batch.length, more };
}
