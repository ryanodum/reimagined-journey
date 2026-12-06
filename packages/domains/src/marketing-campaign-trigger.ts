import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import {
  retentionGuard,
  retentionNow,
  retentionClock,
  serviceMember,
  workerPermission
} from './retention-core.ts';
import { fieldCommand, fieldParent, uuid, fail, type FieldRecordContext } from './field-records-access.ts';
import { addressPermission, campaignAudience } from './retention-campaigns.ts';
import { materializeCampaign } from './marketing-campaign-content.ts';
import { quoteSenderAvailable } from '../../connectors/src/quote-messenger.ts';
export async function configureTrigger(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    commandId: string;
    id: string;
    expectedRevision: number;
    kind: string;
    delayDays: number;
    enabled: boolean;
  }
) {
  const t = c.actor.tenantId;
  const draft = (
    await db.query('SELECT channel FROM campaign_drafts WHERE tenant_id=$1 AND id=$2', [t, uuid(i.id)])
  ).rows[0];
  if (!draft) fail('NOT_FOUND', 'Campaign unavailable.');
  retentionGuard(
    c,
    'AP-012',
    'write',
    undefined,
    addressPermission(true, draft.channel === 'postcard' || quoteSenderAvailable(t, draft.channel))
  );
  if (
    !['inactive_client', 'lost_lead', 'awaiting_quote', 'referral'].includes(i.kind) ||
    !Number.isInteger(i.delayDays) ||
    i.delayDays < 0 ||
    i.delayDays > 730 ||
    (i.kind === 'inactive_client' && i.delayDays < 1)
  )
    fail('INVALID_INPUT', 'Choose a supported trigger and a delay of up to 730 days.');
  if (i.kind === 'referral')
    retentionGuard(
      c,
      'AP-028',
      'write',
      undefined,
      addressPermission(true, draft.channel==='postcard' || quoteSenderAvailable(t,draft.channel))
    );
  return fieldCommand(db, c, i.commandId, 'marketing.campaign.trigger', i, async () => {
    const row = (
      await db.query(
        "SELECT revision,state FROM campaign_drafts WHERE tenant_id=$1 AND id=$2 AND state IN('draft','running','paused') FOR UPDATE",
        [t, uuid(i.id)]
      )
    ).rows[0];
    if (!row || row.revision !== i.expectedRevision)
      fail('CONFLICT', 'Refresh the campaign before changing its trigger.');
    await db.query(
      `UPDATE campaign_triggers SET disabled_at=${retentionClock} WHERE tenant_id=$1 AND campaign_id=$2 AND disabled_at IS NULL`,
      [t, i.id]
    );
    const rev = row.revision + 1;
    if (i.enabled)
      await db.query(
        `INSERT INTO campaign_triggers(tenant_id,campaign_id,revision,sponsor_id,trigger_kind,delay_days,activated_at) VALUES($1,$2,$3,$4,$5,$6,${retentionClock})`,
        [t, i.id, rev, c.actor.memberId, i.kind, i.delayDays]
      );
    await db.query(
      `UPDATE campaign_drafts SET kind=$3,trigger_kind=$4,trigger_delay_days=$5,activation_at=${retentionClock},revision=$6,approved_by=$7,state=$8 WHERE tenant_id=$1 AND id=$2`,
      [
        t,
        i.id,
        i.kind === 'referral' ? 'referral' : 'automated',
        i.kind,
        i.delayDays,
        rev,
        c.actor.memberId,
        i.enabled ? 'running' : 'paused'
      ]
    );
    if (!i.enabled)
      await db.query(
        "UPDATE retention_deliveries m SET state='cancelled',last_error='automation_paused' FROM campaign_recipients r JOIN campaign_runs run ON(run.tenant_id,run.id)=(r.tenant_id,r.run_id) WHERE(m.tenant_id,m.campaign_recipient_id)=(r.tenant_id,r.id) AND run.tenant_id=$1 AND run.campaign_id=$2 AND run.automated AND m.state='queued'",
        [t, i.id]
      );
    return { id: i.id, revision: rev };
  });
}
export async function matchCampaign(db: PoolClient, t: string) {
  if (
    !(
      await db.query('SELECT 1 FROM campaign_triggers WHERE tenant_id=$1 AND disabled_at IS NULL LIMIT 1', [
        t
      ])
    ).rowCount
  )
    return false;
  const now = await retentionNow(db);
  const r = (
    await db.query(
      `WITH close_times AS (
 SELECT e.aggregate_id id,j.client_id,coalesce(e.retention_clock_at,e.recorded_at) at FROM fsm.retention_outbox e JOIN jobs j ON(j.tenant_id,j.id)=(e.tenant_id,e.aggregate_id) WHERE e.tenant_id=$1 AND e.topic='job.closed' AND j.status='closed'
 ), signals AS (
 SELECT 'referral' kind,id,client_id,at FROM close_times UNION ALL SELECT 'inactive_client',id,client_id,at FROM (SELECT DISTINCT ON(client_id) id,client_id,at FROM close_times ORDER BY client_id,at DESC,id) recent
 UNION ALL SELECT 'lost_lead',id,client_id,closed_at FROM pipeline_opportunities WHERE tenant_id=$1 AND outcome='lost' AND closed_at IS NOT NULL
 UNION ALL SELECT 'awaiting_quote',q.id,q.client_id,max(d.sent_at) FROM quotes q JOIN quote_deliveries d ON(d.tenant_id,d.quote_id)=(q.tenant_id,q.id) WHERE q.tenant_id=$1 AND q.status='awaiting_response' AND d.sent_at IS NOT NULL GROUP BY q.id,q.client_id)
 SELECT d.channel,tr.id trigger,tr.campaign_id,tr.sponsor_id,tr.trigger_kind,signals.at,signals.id source_id,signals.client_id FROM campaign_triggers tr JOIN campaign_drafts d ON(d.tenant_id,d.id,d.revision)=(tr.tenant_id,tr.campaign_id,tr.revision) JOIN signals ON tr.trigger_kind=signals.kind
 WHERE tr.tenant_id=$1 AND tr.disabled_at IS NULL AND d.state='running' AND signals.at+make_interval(days=>tr.delay_days)>tr.activated_at AND signals.at+make_interval(days=>tr.delay_days)<=$2 AND NOT EXISTS(SELECT FROM campaign_matches m WHERE(m.tenant_id,m.trigger_id,m.client_id,m.source_id)=(tr.tenant_id,tr.id,signals.client_id,signals.id))
 ORDER BY signals.at,tr.id,signals.id LIMIT 1 FOR UPDATE OF tr SKIP LOCKED`,
      [t, now]
    )
  ).rows[0];
  if (!r) return false;
  const sponsor = await serviceMember(db, t, r.sponsor_id);
  let status = 'excluded';
  let runId: string | null = null;
  if (sponsor) {
    await db.query('SAVEPOINT campaign_match');
    try {
      const client = await fieldParent(db, sponsor, { kind: 'client', id: r.client_id });
      await workerPermission(
        db,
        sponsor,
        'AP-012',
        'write',
        client.target,
        r.trigger + '/' + r.source_id,
        addressPermission(true, r.channel==='postcard' || quoteSenderAvailable(t,r.channel))
      );
      const audience = await campaignAudience(db, sponsor, r.campaign_id, r.client_id);
      if (audience.length) {
        const run = randomUUID();
        await db.query(
          "INSERT INTO campaign_runs(tenant_id,id,campaign_id,command_key,snapshot_at,approved_recipient_count,content_snapshot,automated) SELECT tenant_id,$3,id,$4,$5,1,jsonb_build_object('subject',subject,'body',body_blocks),true FROM campaign_drafts WHERE tenant_id=$1 AND id=$2",
          [t, r.campaign_id, run, r.trigger + '/' + r.source_id, now]
        );
        await materializeCampaign(db, sponsor, r.campaign_id, run, audience, now);
        status = 'queued';
        runId = run;
      }
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'INVALID_INPUT'].includes((e as { code: string }).code))
        throw e;
      await db.query('ROLLBACK TO SAVEPOINT campaign_match');
    }
    await db.query('RELEASE SAVEPOINT campaign_match');
  }
  await db.query(
    'INSERT INTO campaign_matches(tenant_id,trigger_id,client_id,source_id,occurred_at,state,run_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [t, r.trigger, r.client_id, r.source_id, r.at, status, runId]
  );
  return true;
}
