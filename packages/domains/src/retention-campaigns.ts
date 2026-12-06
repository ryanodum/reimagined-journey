import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { quoteSenderAvailable } from '../../connectors/src/quote-messenger.ts';
import {
  fieldParent,
  fieldCommand,
  label,
  uuid,
  fail,
  type FieldRecordContext,
  type FieldScopeContext
} from './field-records-access.ts';
import { retentionGuard, retentionNow, retentionClock } from './retention-core.ts';
import { materializeCampaign } from './marketing-campaign-content.ts';
import { grantedScope } from '../../policy/src/index.ts';
export type Filter = {
  field: 'tag' | 'city' | 'client_status' | 'service' | 'work_history' | 'job_type' | 'upcoming_visit';
  op: 'is' | 'is_not' | 'contains' | 'before' | 'after';
  value: string;
};
export type DripStep={channel:'email'|'sms'|'postcard'; delayDays:number;subject?:string;body:string;postcardTemplate?:{frontHeadline:string;backMessage:string}};
type Campaign = {
  channel?:DripStep['channel']; smsBody?:string; postcardTemplate?:DripStep['postcardTemplate'];steps?:DripStep[];
  id?: string;
  commandId: string;
  expectedRevision: number;
  name: string;
  subject: string;
  body: string;
  filters: Filter[];
  includeIds: string[];
  excludeIds: string[];
};
export const addressPermission = (allow: boolean, verified: boolean) => ({
  communication: { purposeAllowed: allow, optedOut: !allow, verifiedSender: verified }
});
function filters(input: Filter[]) {
  if (!Array.isArray(input) || input.length > 40)
    fail('INVALID_INPUT', 'Choose at most 40 audience filters.');
  return input.map((f) => {
    if (
      !f ||
      !['tag', 'city', 'client_status', 'service', 'work_history', 'job_type', 'upcoming_visit'].includes(
        f.field
      )
    )
      fail('INVALID_INPUT', 'Unknown campaign filter.');
    const value = label(f.value, 150);
    if (['work_history', 'upcoming_visit'].includes(f.field)) {
      if (
        !['before', 'after'].includes(f.op) ||
        !/^\d{4}-\d\d-\d\d$/.test(value) ||
        !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value
      )
        fail('INVALID_INPUT', 'Use before or after with a calendar date.');
    } else if (!['is', 'is_not', 'contains'].includes(f.op))
      fail('INVALID_INPUT', 'Choose an exact, excluded or contains filter.');
    return { ...f, value };
  });
}
export async function marketingContact(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; clientId: string; contactId: string; optedIn: boolean; consentSource: string }
) {
  const t = c.actor.tenantId,
    b = await fieldParent(db, c, { kind: 'client', id: i.clientId });
  retentionGuard(c, 'AP-016', 'write', b.target);
  const r = (
    await db.query(
      "SELECT m.normalized_value address FROM contacts ct JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(ct.tenant_id,ct.id) AND m.kind='email' AND m.is_primary WHERE ct.tenant_id=$1 AND ct.id=$2 AND ct.client_id=$3",
      [t, uuid(i.contactId), i.clientId]
    )
  ).rows[0];
  if (!r) fail('NOT_FOUND', 'Choose a client contact with a primary email address.');
  return fieldCommand(db, c, i.commandId, 'marketing.primary', i, async () => {
    await db.query(
      `INSERT INTO retention_consent_events(tenant_id,contact_id,member_id,opted_in,recorded_at,source) VALUES($1,$2,$3,$4,${retentionClock},$5)`,
      [t, i.contactId, c.actor.memberId, i.optedIn, label(i.consentSource, 1000)]
    );
    await db.query(
      'INSERT INTO retention_primary_contacts(tenant_id,client_id,contact_id) VALUES($1,$2,$3) ON CONFLICT(tenant_id,client_id) DO UPDATE SET contact_id=excluded.contact_id',
      [t, i.clientId, i.contactId]
    );
    await db.query(
      "UPDATE contacts SET communication_preferences=jsonb_set(communication_preferences,'{marketingAllowed}',to_jsonb($3::boolean)),revision=revision+1 WHERE tenant_id=$1 AND id=$2",
      [t, i.contactId, i.optedIn]
    );
    if (i.optedIn)
      await db.query(
        `UPDATE channel_suppressions SET resumed_at=${retentionClock} WHERE tenant_id=$1 AND channel='email' AND lower(address)=lower($2) AND scope='marketing' AND resumed_at IS NULL`,
        [t, r.address]
      );
    return { id: i.contactId };
  });
}
export async function saveCampaign(db: PoolClient, c: FieldRecordContext, i: Campaign) {
  const t = c.actor.tenantId,
    rule = filters(i.filters),
    include = [...new Set(i.includeIds.map(uuid))],
    exclude = [...new Set(i.excludeIds.map(uuid))];
  retentionGuard(c, 'AP-016', 'write');
  if (include.length + exclude.length > 15000 || include.some((k) => exclude.includes(k)))
    fail('INVALID_INPUT', 'Choose distinct recipients and exclusions.');
  for (const clientId of [...include, ...exclude]) await fieldParent(db, c, { kind: 'client', id: clientId });
  return fieldCommand(db, c, i.commandId, 'campaign.edit', i, async () => {
    const key = i.id ? uuid(i.id) : randomUUID(),
      name = label(i.name, 160),
      subject = label(i.subject, 230),
      body = JSON.stringify([label(i.body, 50000)]);
    if (i.id) {
      const r = await db.query(
        "UPDATE campaign_drafts SET name=$4,subject=$5,body_blocks=$6,revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND revision=$3 AND state='draft' RETURNING id",
        [t, key, i.expectedRevision, name, subject, body]
      );
      if (!r.rowCount) fail('CONFLICT', 'Reload this campaign before editing.');
    } else {
      if (i.expectedRevision !== 0) fail('CONFLICT', 'A new campaign has no revision.');
      await db.query(
        "INSERT INTO campaign_drafts(tenant_id,id,name,kind,subject,body_blocks,state,created_by) VALUES($1,$2,$3,'one_off',$4,$5,'draft',$6)",
        [t, key, name, subject, body, c.actor.memberId]
      );
    }
    if (i.channel !== undefined || i.steps !== undefined) {
      const channel = i.steps?.[0]?.channel ?? i.channel ?? 'email';
      if (!['email', 'sms', 'postcard'].includes(channel))
        fail('INVALID_INPUT', 'Choose a campaign channel.');
      const steps = i.steps?.length
        ? i.steps
        : channel === 'email'
          ? []
          : [
              {
                channel,
                delayDays: 0,
                subject: i.subject,
                body: channel === 'sms' ? (i.smsBody ?? i.body) : i.body,
                postcardTemplate: i.postcardTemplate
              }
            ];
      if (steps.length > 100) fail('INVALID_INPUT', 'Choose up to 100 campaign steps.');
      await db.query(
        'UPDATE campaign_drafts SET channel=$3,sms_body=$4,postcard_template=$5 WHERE tenant_id=$1 AND id=$2',
        [
          t,
          key,
          channel,
          channel === 'sms' ? steps[0]?.body : null,
          i.postcardTemplate ?? steps[0]?.postcardTemplate
        ]
      );
      await db.query('DELETE FROM campaign_drip_steps WHERE tenant_id=$1 AND campaign_id=$2', [t, key]);
      for (const [n, s] of steps.entries()) {
        if (
          !['sms', 'email', 'postcard'].includes(s.channel) ||
          !Number.isInteger(s.delayDays) ||
          s.delayDays < 0 ||
          s.delayDays > 3650
        )
          fail('INVALID_INPUT', 'Invalid campaign step.');
        await db.query(
          `INSERT INTO campaign_drip_steps(tenant_id,campaign_id,step_position,delay_days,channel,subject,body,postcard_template)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            t,
            key,
            n + 1,
            s.delayDays,
            s.channel,
            s.subject ?? i.subject,
            label(s.body, s.channel === 'sms' ? 1300 : 50000),
            s.postcardTemplate
          ]
        );
      }
    }
    await db.query('DELETE FROM campaign_filters WHERE tenant_id=$1 AND campaign_id=$2', [t, key]);
    await db.query('DELETE FROM campaign_exceptions WHERE tenant_id=$1 AND campaign_id=$2', [t, key]);
    for (const f of rule)
      await db.query(
        'INSERT INTO campaign_filters(tenant_id,campaign_id,field,predicate,operand) VALUES($1,$2,$3,$4,$5)',
        [t, key, f.field, f.op, JSON.stringify(f.value)]
      );
    await db.query(
      'INSERT INTO campaign_exceptions(tenant_id,campaign_id,client_id,include_client) SELECT $1::uuid,$2::uuid,x,true FROM unnest($3::uuid[]) x UNION ALL SELECT $1::uuid,$2::uuid,y,false FROM unnest($4::uuid[]) y',
      [t, key, include, exclude]
    );
    return { id: key, revision: i.expectedRevision + 1 };
  });
}
export interface Recipient {
  id: string;
  contactId: string;
  name: string;
  email: string;
}
export async function campaignAudience(
  db: PoolClient,
  c: FieldScopeContext,
  campaignId: string,
  onlyClient?: string
) {
  const t = c.actor.tenantId;
  retentionGuard(c, 'AP-015', 'read');
  if (
    !(await db.query('SELECT FROM campaign_drafts WHERE tenant_id=$1 AND id=$2', [t, uuid(campaignId)]))
      .rowCount
  )
    fail('NOT_FOUND', 'Campaign unavailable.');
  const drip=!!(await db.query('SELECT FROM campaign_drip_steps WHERE tenant_id=$1 AND campaign_id=$2 LIMIT 1',[t,campaignId])).rowCount;
  const records = (
    await db.query<Filter>(
      'SELECT field,predicate op,operand value FROM campaign_filters WHERE tenant_id=$1 AND campaign_id=$2 ORDER BY id',
      [t, campaignId]
    )
  ).rows;
  const args: unknown[] = [t, campaignId],
    clauses = filters(records).map((f) => {
      args.push(f.value);
      const p = '$' + args.length;
      const text = (expr: string) =>
        f.op === 'contains' ? `strpos(lower(${expr}),lower(${p}))>0` : `lower(${expr})=lower(${p})`;
      let exists: string;
      switch (f.field) {
        case 'tag':
          exists = `EXISTS(SELECT FROM client_tag_assignments a JOIN client_tags tag ON(tag.tenant_id,tag.id)=(a.tenant_id,a.tag_id) WHERE a.tenant_id=cl.tenant_id AND a.client_id=cl.id AND ${text('tag.label')})`;
          break;
        case 'city':
          exists = `EXISTS(SELECT FROM properties p WHERE p.tenant_id=cl.tenant_id AND p.client_id=cl.id AND p.merged_into IS NULL AND ${text('p.city')})`;
          break;
        case 'service':
          exists = `EXISTS(SELECT FROM jobs j JOIN job_lines l ON(l.tenant_id,l.job_id)=(j.tenant_id,j.id) WHERE j.tenant_id=cl.tenant_id AND j.client_id=cl.id AND ${text('l.description')})`;
          break;
        case 'job_type':
          exists = `EXISTS(SELECT FROM jobs j WHERE j.tenant_id=cl.tenant_id AND j.client_id=cl.id AND ${text('j.job_type')})`;
          break;
        case 'client_status':
          exists = text('cl.lifecycle');
          break;
        default:
          exists = `EXISTS(SELECT FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) JOIN schedule_items si ON(si.tenant_id,si.id)=(v.tenant_id,v.schedule_item_id) WHERE j.tenant_id=cl.tenant_id AND j.client_id=cl.id AND ${f.field === 'work_history' ? 'v.completed_at IS NOT NULL' : "si.state='open' AND si.local_day>=(" + retentionClock + ' AT TIME ZONE ten.timezone)::date'} AND si.local_day ${f.op === 'before' ? '<' : '>'} ${p}::date)`;
      }
      return (f.op === 'is_not' ? 'NOT ' : '') + '(' + exists + ')';
    });
  const all = grantedScope(c.policy.grants, 'clients', 'read') === 'all';
  const allowed: Recipient[] = [];
  let after: string | null = null;
  do {
    const before = args.length + 1;
    const only = before + 1;
    const rows: Recipient[] = (
      await db.query<Recipient>(
        `SELECT cl.id,ct.contact_id "contactId",cl.display_name name,coalesce(ct.address,'') email FROM clients cl JOIN tenants ten ON ten.id=cl.tenant_id
   ${drip?`JOIN LATERAL(SELECT c.id contact_id,c.communication_preferences,(SELECT normalized_value FROM contact_methods m WHERE m.tenant_id=c.tenant_id AND m.contact_id=c.id AND m.kind='email' AND is_primary LIMIT 1) address
     FROM contacts c LEFT JOIN retention_primary_contacts pc ON(pc.tenant_id,pc.client_id)=(c.tenant_id,c.client_id)
     WHERE c.tenant_id=cl.tenant_id AND c.client_id=cl.id AND (c.id=pc.contact_id OR (pc.contact_id IS NULL AND NOT EXISTS(SELECT FROM contacts other WHERE other.tenant_id=c.tenant_id AND other.client_id=c.client_id AND other.id<>c.id))) LIMIT 1) ct ON true`:"JOIN fsm.retention_contacts ct ON(ct.tenant_id,ct.client_id)=(cl.tenant_id,cl.id) AND ct.kind='email'"}
   LEFT JOIN campaign_exceptions e ON(e.tenant_id,e.client_id,e.campaign_id)=(cl.tenant_id,cl.id,$2)
   WHERE cl.tenant_id=$1 AND ($${only}::uuid IS NULL OR cl.id=$${only}) AND ($${before}::uuid IS NULL OR cl.id>$${before}) AND cl.archived_at IS NULL AND cl.merged_into IS NULL AND ${drip?'true':"coalesce((ct.communication_preferences->>'emailAllowed')::boolean,true)"} AND coalesce((ct.communication_preferences->>'marketingAllowed')::boolean,false)
   AND ${drip?'true':"NOT EXISTS(SELECT FROM channel_suppressions s WHERE s.tenant_id=cl.tenant_id AND s.channel='email' AND lower(s.address)=lower(ct.address) AND s.resumed_at IS NULL)"}
   AND (e.include_client IS TRUE OR(e.include_client IS NULL AND ${clauses.join(' AND ') || 'true'})) ORDER BY cl.id LIMIT 256`,
        [...args, after, onlyClient ? uuid(onlyClient) : null]
      )
    ).rows;
    if (!rows.length) break;
    for (const r of rows) {
      if (!all) {
        try {
          await fieldParent(db, c, { kind: 'client', id: r.id });
        } catch (e) {
          if ((e as { code: string }).code === 'FORBIDDEN') continue;
          throw e;
        }
      }
      allowed.push(r);
      if (allowed.length > 15000) fail('INVALID_INPUT', 'Narrow this audience to 15,000 clients.');
    }
    if (rows.length < 256) break;
    after = rows.at(-1)!.id;
  } while (true);
  return allowed;
}
export async function decideCampaign(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    commandId: string;
    campaignId: string;
    expectedRevision: number;
    approve: boolean;
    scheduledAt?: string;
  }
) {
  const t = c.actor.tenantId,
    key = uuid(i.campaignId);
  retentionGuard(c, 'AP-043', 'write');
  return fieldCommand(db, c, i.commandId, 'campaign.decide', i, async () => {
    const campaign = (
      await db.query(
        "SELECT * FROM campaign_drafts WHERE tenant_id=$1 AND id=$2 AND revision=$3 AND state='draft' FOR UPDATE",
        [t, key, i.expectedRevision]
      )
    ).rows[0];
    if (!campaign) fail('CONFLICT', 'Reload this draft before approval.');
    if (!i.approve) {
      await db.query(
        "UPDATE campaign_drafts SET state='cancelled',revision=revision+1 WHERE tenant_id=$1 AND id=$2",
        [t, key]
      );
      return { id: key, revision: i.expectedRevision + 1, count: 0 };
    }
    if (
      !i.scheduledAt ||
      !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(i.scheduledAt) ||
      !Number.isFinite(Date.parse(i.scheduledAt))
    )
      fail('INVALID_INPUT', 'Choose a scheduled instant including its time zone.');
    const audience = await campaignAudience(db, c, key);
    if (!audience.length) fail('INVALID_INPUT', 'No eligible opted-in recipients.');
    retentionGuard(
      c,
      'AP-011',
      'write',
      undefined,
      addressPermission(true, campaign.channel==='postcard' || quoteSenderAvailable(t,campaign.channel==='sms'?'sms':'email'))
    );
    const run = randomUUID(),
      asof = await retentionNow(db),
      subject = campaign.subject,
      body = campaign.body_blocks.join('\n\n');
    await db.query(
      'INSERT INTO campaign_runs(tenant_id,id,campaign_id,command_key,snapshot_at,approved_recipient_count,content_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [t, run, key, i.commandId, asof, audience.length, JSON.stringify({ subject, body })]
    );
    if (campaign.kind === 'template')
      fail('CONFLICT', 'Duplicate this template into a campaign before sending.');
    await materializeCampaign(db, c, key, run, audience, new Date(i.scheduledAt));
    await db.query(
      "UPDATE campaign_drafts SET state='scheduled',scheduled_at=$3,approved_at=$4,approved_by=$5,revision=revision+1 WHERE tenant_id=$1 AND id=$2",
      [t, key, i.scheduledAt, asof, c.actor.memberId]
    );
    return { id: key, revision: i.expectedRevision + 1, count: audience.length };
  });
}
