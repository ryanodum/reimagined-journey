import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { retentionGuard, retentionNow } from './retention-core.ts';
import {
  fail,
  label,
  fieldCommand,
  fieldParent,
  uuid,
  type FieldRecordContext
} from './field-records-access.ts';
import { currentBrand, marketingCopy, type ContentChannel } from './marketing-brand.ts';
import { socialAccounts, saveSocialPost, scheduleSocial, type PostPhoto } from './marketing-social.ts';
import { calendarShowcase } from './marketing-showcases.ts';
import { configureCampaignCopy } from './marketing-campaign-content.ts';
import { saveCampaign, decideCampaign } from './retention-campaigns.ts';
const frequencies = ['reduced', 'steady', 'increased'] as const;
type Frequency = (typeof frequencies)[number];
type Focus = {
  id: string;
  name: string;
  revision: number;
  emailFrequency: Frequency;
  socialFrequency: Frequency;
  priorityIds: string[];
  services: string[];
};
export async function focusLines(db: PoolClient, c: FieldRecordContext) {
  retentionGuard(c, 'AP-045', 'read');
  return (
    await db.query<Focus>(
      `SELECT l.id,l.name,l.revision,l.email_frequency AS "emailFrequency",l.social_frequency AS "socialFrequency",
 coalesce(array_agg(p.service_id ORDER BY p.rank) FILTER(WHERE p.id IS NOT NULL),'{}') AS "priorityIds",coalesce(array_agg(c.name ORDER BY p.rank) FILTER(WHERE p.id IS NOT NULL),'{}') AS services
 FROM marketing_focus_lines l LEFT JOIN marketing_priorities p ON(p.tenant_id,p.line_id)=(l.tenant_id,l.id) LEFT JOIN services s ON(s.tenant_id,s.id)=(p.tenant_id,p.service_id) LEFT JOIN catalog_items c ON(c.tenant_id,c.id)=(s.tenant_id,s.catalog_item_id)
 WHERE l.tenant_id=$1 GROUP BY l.tenant_id,l.id ORDER BY l.name,l.id`,
      [c.actor.tenantId]
    )
  ).rows;
}
export async function focusServices(db: PoolClient, c: FieldRecordContext) {
  retentionGuard(c, 'AP-045', 'read');
  return (
    await db.query(
      'SELECT s.id,c.name FROM services s JOIN catalog_items c ON(c.tenant_id,c.id)=(s.tenant_id,s.catalog_item_id) WHERE s.tenant_id=$1 ORDER BY c.name,s.id',
      [c.actor.tenantId]
    )
  ).rows;
}
export async function saveFocus(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    id?: string;
    commandId: string;
    expectedRevision: number;
    name: string;
    emailFrequency: Frequency;
    socialFrequency: Frequency;
    priorityIds: string[];
  }
) {
  retentionGuard(c, 'AP-045', 'write');
  retentionGuard(c, 'AP-046', 'write');
  const name = label(i.name, 100),
    t = c.actor.tenantId;
  if (
    !frequencies.includes(i.emailFrequency) ||
    !frequencies.includes(i.socialFrequency) ||
    !Array.isArray(i.priorityIds) ||
    i.priorityIds.length > 3 ||
    new Set(i.priorityIds).size !== i.priorityIds.length
  )
    fail('INVALID_INPUT', 'Choose a frequency and up to three different services per business line.');
  const services = i.priorityIds.map(uuid);
  if (
    (await db.query('SELECT id FROM services WHERE tenant_id=$1 AND id=ANY($2::uuid[])', [t, services]))
      .rowCount !== services.length
  )
    fail('NOT_FOUND', 'Choose services from this business.');
  return fieldCommand(db, c, i.commandId, 'marketing.focus', i, async () => {
    const id = i.id ? uuid(i.id) : randomUUID(),
      r = i.id
        ? await db.query(
            'UPDATE marketing_focus_lines SET name=$4,email_frequency=$5,social_frequency=$6,revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND revision=$3 RETURNING revision',
            [t, id, i.expectedRevision, name, i.emailFrequency, i.socialFrequency]
          )
        : i.expectedRevision === 0
          ? await db.query(
              'INSERT INTO marketing_focus_lines(tenant_id,id,name,email_frequency,social_frequency) VALUES($1,$2,$3,$4,$5) RETURNING revision',
              [t, id, name, i.emailFrequency, i.socialFrequency]
            )
          : null;
    if (!r?.rowCount) fail('CONFLICT', 'Business line changed. Refresh it before saving.');
    await db.query('DELETE FROM marketing_priorities WHERE tenant_id=$1 AND line_id=$2', [t, id]);
    for (const [idx, s] of services.entries())
      await db.query(
        'INSERT INTO marketing_priorities(tenant_id,line_id,service_id,rank) VALUES($1,$2,$3,$4)',
        [t, id, s, idx + 1]
      );
    return { id, revision: r.rows[0].revision };
  });
}
function quarterRange(day: string) {
  if (!/^\d{4}-(01|04|07|10)-01$/.test(day))
    fail('INVALID_INPUT', 'Choose a quarter beginning in January, April, July or October.');
  const start = new Date(day + 'T00:00:00Z'),
    end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 3);
  return { start, end };
}
async function localWorkContext(db: PoolClient, c: FieldRecordContext) {
  const recent = (
    await db.query(
      `SELECT j.id,j.client_id,j.job_type,p.city FROM jobs j LEFT JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id)
 WHERE j.tenant_id=$1 ORDER BY j.created_at DESC,j.id LIMIT 60`,
      [c.actor.tenantId]
    )
  ).rows;
  const cities = new Map<string, number>(),
    services = new Map<string, number>(),
    clients = new Set<string>();
  for (const record of recent) {
    try {
      await fieldParent(db, c, { kind: 'job', id: record.id });
      await fieldParent(db, c, { kind: 'client', id: record.client_id });
      clients.add(record.client_id);
      if (record.city) cities.set(record.city, (cities.get(record.city) ?? 0) + 1);
      if (record.job_type) services.set(record.job_type, (services.get(record.job_type) ?? 0) + 1);
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  const rank = (v: Map<string, number>) =>
    [...v.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map((a) => a[0]);
  return { recentClients: clients.size, topCities: rank(cities), recentJobTypes: rank(services) };
}
export async function generateQuarter(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; quarter: string; lineId: string; idea?: string }
) {
  retentionGuard(c, 'AP-041', 'write');
  retentionGuard(c, 'AP-042', 'write');
  const t = c.actor.tenantId,
    { start, end } = quarterRange(i.quarter),
    line = (await focusLines(db, c)).find((l) => l.id === uuid(i.lineId));
  if (!line) fail('NOT_FOUND', 'Business line unavailable.');
  const now = await retentionNow(db);
  if (end <= now) fail('INVALID_INPUT', 'Choose a current or upcoming quarter.');
  const accounts = await socialAccounts(db, c),
    social = [...new Set(accounts.map((a) => a.channel as ContentChannel))],
    brand = await currentBrand(db, t);
  const seasonIndex = start.getUTCMonth() / 3,
    tenant = (await db.query('SELECT country,timezone,display_name FROM tenants WHERE id=$1', [t])).rows[0];
  const season = (
    tenant.country === 'AU' || tenant.country === 'NZ'
      ? ['summer', 'autumn', 'winter', 'spring']
      : ['winter', 'spring', 'summer', 'autumn']
  )[seasonIndex];
  const work = await localWorkContext(db, c);
  const services = line.services.length
    ? line.services
    : work.recentJobTypes.length
      ? work.recentJobTypes
      : [line.name];
  return fieldCommand(db, c, i.commandId, 'marketing.quarter', i, async () => {
    const plan = randomUUID(),
      rev = (
        await db.query(
          'SELECT coalesce(max(revision),0)+1 rev FROM marketing_plans WHERE tenant_id=$1 AND line_id=$2 AND quarter_start=$3',
          [t, line.id, i.quarter]
        )
      ).rows[0].rev;
    // Regeneration keeps scheduled or approved work and replaces only suggestions from earlier plan revisions.
    await db.query(
      "UPDATE marketing_activities a SET status='cancelled',version=version+1 FROM marketing_plans p WHERE(a.tenant_id,a.plan_id)=(p.tenant_id,p.id) AND p.tenant_id=$1 AND p.line_id=$2 AND p.quarter_start=$3 AND a.status='suggested'",
      [t, line.id, i.quarter]
    );
    await db.query(
      'INSERT INTO marketing_plans(tenant_id,id,quarter_start,line_id,revision,generation_context) VALUES($1,$2,$3,$4,$5,$6)',
      [
        t,
        plan,
        i.quarter,
        line.id,
        rev,
        {
          season,
          market: tenant.country,
          ...work,
          services,
          idea: i.idea ?? null,
          email: line.emailFrequency,
          social: line.socialFrequency
        }
      ]
    );
    const frequency = { reduced: 1, steady: 2, increased: 3 },
      kinds: ContentChannel[] = [
        ...Array(frequency[line.emailFrequency]).fill('email'),
        ...Array(social.length ? frequency[line.socialFrequency] * 2 : 0)
          .fill('')
          .map((_, idx) => social[idx % social.length])
      ];
    const earliest = Math.max(start.getTime(), now.getTime() + 3600000);
    let count = 0;
    for (const [n, ch] of kinds.entries()) {
      const due = new Date(earliest + ((end.getTime() - earliest) * (n + 1)) / (kinds.length + 1));
      if (due >= end) continue;
      const prompt = i.idea
        ? label(i.idea, 600) + ' · ' + services[n % services.length]
        : 'Plan your ' + services[n % services.length].toLowerCase() + ' service for ' + season;
      const copy = await marketingCopy(t, ch, prompt, brand, [
        { label: 'Business line', value: line.name },
        { label: 'Country', value: tenant.country },
        { label: 'Common service cities', value: work.topCities.join(', ') },
        { label: 'Customers served in recent accessible jobs', value: String(work.recentClients) },
        { label: 'Recent job types', value: work.recentJobTypes.join(', ') }
      ]);
      await db.query(
        "INSERT INTO marketing_activities(tenant_id,plan_id,channel,idea,due_at,status,generation_prompt,brand_version_id) VALUES($1,$2,$3,$4,$5,'suggested',$6,$7)",
        [t, plan, ch, copy, due, prompt, brand.id]
      );
      count++;
    }
    return { id: plan, revision: rev, count };
  });
}
export async function activities(db: PoolClient, c: FieldRecordContext, quarter: string) {
  retentionGuard(c, 'AP-044', 'read');
  quarterRange(quarter);
  return (
    await db.query(
      `SELECT a.id,a.plan_id AS "planId",l.name AS "line",l.id AS "lineId",a.channel,a.idea AS body,a.version AS revision,a.status,a.showcase_id AS "showcaseId",a.post_id AS "postId",a.campaign_id AS "campaignId",
 to_char(a.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "dueAt" FROM marketing_activities a JOIN marketing_plans p ON(p.tenant_id,p.id)=(a.tenant_id,a.plan_id) JOIN marketing_focus_lines l ON(l.tenant_id,l.id)=(p.tenant_id,p.line_id)
 WHERE p.tenant_id=$1 AND p.quarter_start=$2 AND a.status<>'cancelled' ORDER BY a.due_at,a.id`,
      [c.actor.tenantId, quarter]
    )
  ).rows;
}
export interface ActivityInput {
  commandId: string;
  id: string;
  expectedRevision: number;
  action: 'approve' | 'decline' | 'update' | 'remove';
  body?: string;
  dueAt?: string;
  accountId?: string;
  photos?: PostPhoto[];
  approvePhotoUsage?: boolean;
}
export async function changeActivity(db: PoolClient, c: FieldRecordContext, i: ActivityInput) {
  const t = c.actor.tenantId;
  retentionGuard(c, i.action === 'approve' || i.action === 'decline' ? 'AP-043' : 'AP-044', 'write');
  return fieldCommand(db, c, i.commandId, 'marketing.activity', i, async () => {
    const initial = (
      await db.query(
        'SELECT status,post_id,campaign_id,showcase_id FROM marketing_activities WHERE tenant_id=$1 AND id=$2',
        [t, uuid(i.id)]
      )
    ).rows[0];
    const showcase = initial?.showcase_id && i.action === 'approve' ? await calendarShowcase(db,c,initial.showcase_id) : null;
    const linked = initial?.post_id
      ? (
          await db.query<{ id: string; revision: number; account_id: string; status: string }>(
            'SELECT id,revision,account_id,status FROM social_posts WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
            [t, initial.post_id]
          )
        ).rows[0]
      : null;
    if (initial?.status === 'scheduled') {
      if (initial.campaign_id) {
        await db.query(
          `SELECT m.id FROM retention_deliveries m JOIN campaign_recipients r ON(r.tenant_id,r.id)=(m.tenant_id,m.campaign_recipient_id) JOIN campaign_runs run ON(run.tenant_id,run.id)=(r.tenant_id,r.run_id) WHERE run.tenant_id=$1 AND run.campaign_id=$2 ORDER BY m.id FOR UPDATE OF m`,
          [t, initial.campaign_id]
        );
        await db.query('SELECT id FROM campaign_drafts WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
          t,
          initial.campaign_id
        ]);
      }
    }
    const a = (
      await db.query('SELECT a.* FROM marketing_activities a WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
        t,
        uuid(i.id)
      ])
    ).rows[0];
    if (
      !a ||
      a.version !== i.expectedRevision ||
      !['suggested', 'draft', 'declined', 'scheduled', 'missed'].includes(a.status)
    )
      fail('CONFLICT', 'Refresh the editable activity.');
    const body = i.body ? label(i.body, 9000) : a.idea,
      due = i.dueAt ? new Date(i.dueAt) : a.due_at;
    if (!Number.isFinite(due.getTime()) || !['approve', 'decline', 'update', 'remove'].includes(i.action))
      fail('INVALID_INPUT', 'Check the date and action.');
    if (a.status === 'scheduled') {
      if (i.action === 'approve' || (i.action === 'update' && body !== a.idea))
        fail('CONFLICT', 'Withdraw approval before rewriting scheduled copy.');
      if (i.action === 'update' && due < (await retentionNow(db)))
        fail('INVALID_INPUT', 'Choose a future publication time.');
      const cancel = i.action !== 'update';
      if (a.post_id) {
        const post = (
          await db.query('SELECT revision,status FROM social_posts WHERE tenant_id=$1 AND id=$2', [
            t,
            a.post_id
          ])
        ).rows[0];
        if (post?.status !== 'scheduled') fail('CONFLICT', 'Publication is already underway.');
        await scheduleSocial(db, c, {
          commandId: randomUUID(),
          id: a.post_id,
          expectedRevision: post.revision,
          scheduledAt: cancel ? null : due.toISOString(),
          cancel
        });
      }
      if (a.campaign_id) {
        const invalid = (
          await db.query(
            `SELECT count(*)::int n FROM retention_deliveries m JOIN campaign_recipients r ON(r.tenant_id,r.id)=(m.tenant_id,m.campaign_recipient_id) JOIN campaign_runs run ON(run.tenant_id,run.id)=(r.tenant_id,r.run_id) WHERE run.tenant_id=$1 AND run.campaign_id=$2 AND(m.state<>'queued' OR m.attempts<>0)`,
            [t, a.campaign_id]
          )
        ).rows[0].n;
        if (invalid) fail('CONFLICT', 'Campaign delivery has started.');
        await db.query(
          "UPDATE retention_deliveries m SET due_at=$3,state=CASE WHEN $4 THEN 'cancelled' ELSE 'queued' END FROM campaign_recipients r JOIN campaign_runs run ON(run.tenant_id,run.id)=(r.tenant_id,r.run_id) WHERE(m.tenant_id,m.campaign_recipient_id)=(r.tenant_id,r.id) AND run.tenant_id=$1 AND run.campaign_id=$2",
          [t, a.campaign_id, due, cancel]
        );
        await db.query(
          "UPDATE campaign_drafts SET state=CASE WHEN $4 THEN 'cancelled' ELSE 'scheduled' END,scheduled_at=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2",
          [t, a.campaign_id, due, cancel]
        );
      }
      await db.query(
        'UPDATE marketing_activities SET status=$3,due_at=$4,version=$5 WHERE tenant_id=$1 AND id=$2',
        [
          t,
          i.id,
          i.action === 'remove' ? 'cancelled' : i.action === 'decline' ? 'declined' : 'scheduled',
          due, a.version + 1
        ]
      );
      return { id: i.id, revision: a.version + 1 };
    }
    let status = i.action === 'decline' ? 'declined' : i.action === 'remove' ? 'cancelled' : 'draft',
      post: string | null = a.post_id,
      campaign = null;
    async function savePost(accountId: string) {
      const priorPhotos =
        linked && !i.photos
          ? (
              await db.query<PostPhoto>(
                'SELECT asset_id AS "assetId",origin_key AS "originKey" FROM social_post_media WHERE tenant_id=$1 AND post_id=$2 ORDER BY position',
                [t, linked.id]
              )
            ).rows
          : [];
      return saveSocialPost(db, c, {
        commandId: randomUUID(),
        id: linked?.id,
        expectedRevision: linked?.revision ?? 0,
        accountId,
        body,
        photos: i.photos ?? showcase?.photos ?? priorPhotos,
        approvePhotoUsage: i.approvePhotoUsage ?? ((showcase?.photos?.length ?? 0) > 0 || priorPhotos.length > 0)
      });
    }
    if (linked && i.action === 'update' && (i.body || i.photos)) await savePost(linked.account_id);
    if (linked && linked.status !== 'cancelled' && (i.action === 'remove' || i.action === 'decline'))
      await scheduleSocial(db, c, {
        id: linked.id,
        commandId: randomUUID(),
        expectedRevision: linked.revision,
        cancel: true
      });
    if (i.action === 'approve') {
      if (due < (await retentionNow(db)))
        fail('INVALID_INPUT', 'Move the activity to a future date before approval.');
      status = 'scheduled';
      if (a.channel === 'email') {
        const d = await saveCampaign(db, c, {
          commandId: randomUUID(),
          expectedRevision: 0,
          name: a.generation_prompt?.slice(0, 120) ?? 'Marketing calendar',
          subject: body.split(/[.!?\n]/)[0].slice(0, 160) || 'News from our team',
          body,
          filters: [],
          includeIds: [],
          excludeIds: []
        });
        campaign = d.id;
        const prepared = showcase?.photos.length ? await configureCampaignCopy(db,c,{
          id:d.id,commandId:randomUUID(),expectedRevision:d.revision,format:'paragraphs',
          photos:showcase.photos,confirmRights:true,referral:false
        }) : d;
        await decideCampaign(db, c, {
          commandId: randomUUID(),
          campaignId: d.id,
          expectedRevision: prepared.revision,
          approve: true,
          scheduledAt: due.toISOString()
        });
      } else {
        const dest = (await socialAccounts(db, c)).find(
          (x) => x.id === (i.accountId ?? linked?.account_id) && x.channel === a.channel
        );
        if (!dest) fail('INVALID_INPUT', 'Choose a connected account for this channel.');
        const d = await savePost(dest.id);
        post = d.id;
        if (showcase) await db.query('UPDATE social_posts SET showcase_id=$3 WHERE tenant_id=$1 AND id=$2',[t,post,initial.showcase_id]);
        await scheduleSocial(db, c, {
          commandId: randomUUID(),
          id: post,
          expectedRevision: d.revision,
          scheduledAt: due.toISOString(),
          cancel: false
        });
      }
    }
    await db.query(
      'UPDATE marketing_activities SET status=$3,idea=$4,due_at=$5,approved_by=$6,approved_at=CASE WHEN $6::uuid IS NOT NULL THEN statement_timestamp() END,campaign_id=$7,post_id=$8,version=$10,generation_prompt=CASE WHEN $9 THEN NULL ELSE generation_prompt END WHERE tenant_id=$1 AND id=$2',
      [
        t,
        i.id,
        status,
        body,
        due,
        i.action === 'approve' ? c.actor.memberId : null,
        campaign,
        post,
        Boolean(i.body), a.version + 1
      ]
    );
    return { id: i.id, revision: a.version + 1 };
  });
}

export async function addActivity(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    commandId: string;
    lineId: string;
    quarter: string;
    channel: ContentChannel;
    body?: string;
    showcaseId?: string;
    dueAt: string;
  }
) {
  retentionGuard(c, 'AP-044', 'write');
  const t = c.actor.tenantId,
    { start, end } = quarterRange(i.quarter),
    due = new Date(i.dueAt);
  if (
    !Number.isFinite(due.getTime()) ||
    due < start ||
    due >= end ||
    due < (await retentionNow(db)) ||
    !['email', 'facebook', 'instagram', 'google_business'].includes(i.channel)
  )
    fail('INVALID_INPUT', 'Choose a supported channel and future date in the quarter.');
  const line = (await focusLines(db, c)).find((v) => v.id === uuid(i.lineId));
  if (!line) fail('NOT_FOUND', 'Business line unavailable.');
  return fieldCommand(db, c, i.commandId, 'marketing.activity.add', i, async () => {
    const body = i.showcaseId ? (await calendarShowcase(db,c,i.showcaseId)).summary : label(i.body, 2500);
    const plan = (
      await db.query(
        'INSERT INTO marketing_plans(tenant_id,quarter_start,line_id,revision,generation_context) VALUES($1,$2,$3,1,$4) ON CONFLICT(tenant_id,line_id,quarter_start,revision) DO UPDATE SET quarter_start=excluded.quarter_start RETURNING id',
        [t, i.quarter, line.id, { manual: true }]
      )
    ).rows[0].id;
    const created = (
      await db.query(
        "INSERT INTO marketing_activities(tenant_id,plan_id,channel,idea,due_at,status,showcase_id) VALUES($1,$2,$3,$4,$5,'draft',$6) RETURNING id",
        [t, plan, i.channel, body, due,i.showcaseId ?? null]
      )
    ).rows[0];
    return { id: created.id, revision: 1 };
  });
}
