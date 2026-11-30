import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { recurringTransaction } from '../../../packages/domains/src/recurring-transaction.ts';
import {
  fieldParent,
  fail,
  type FieldScopeContext
} from '../../../packages/domains/src/field-records-access.ts';
import {
  retentionGuard,
  serviceMember,
  workerPermission,
  retentionClock
} from '../../../packages/domains/src/retention-core.ts';
import { makeRequestDraft } from '../../../packages/domains/src/request-ai-draft.ts';
import { notifyQuoteValue } from '../../../packages/domains/src/request-ai.ts';
import { authorizeNamed } from '../../../packages/policy/src/index.ts';
type Settings = {
  id: string;
  auto_draft: boolean;
  high_value_minor: string | null;
  request_archive_days: number | null;
  quote_archive_days: number | null;
  approved_by: string;
  revision: number;
  notify_members: string[];
  timezone: string;
};
async function configs(db: PoolClient, t: string) {
  return (
    await db.query<Settings>(
      'SELECT a.*,t.timezone FROM ai_quote_settings a JOIN tenants t ON t.id=a.tenant_id WHERE a.tenant_id=$1',
      [t]
    )
  ).rows[0];
}
async function automationAuthority(
  db: PoolClient,
  c: FieldScopeContext,
  feature: string,
  event: string,
  cfg: Settings
) {
  const t = c.actor.tenantId;
  await workerPermission(db, c, feature, 'write', { tenantId: t, id: t }, event, {
    settings: [
      ...(cfg.auto_draft ? (['auto_draft'] as const) : []),
      ...(cfg.high_value_minor != null ? (['high_value_alerts'] as const) : [])
    ]
  });
}
async function draftNext(db: PoolClient, t: string, cfg: Settings) {
  const queue = (
    await db.query(
      `SELECT id,request_id,sponsor_id,attempts FROM request_ai_queue WHERE tenant_id=$1 AND state='queued' AND due_at<=${retentionClock} ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [t]
    )
  ).rows[0];
  if (!queue) return false;
  const sponsor =
    cfg.auto_draft && queue.sponsor_id === cfg.approved_by
      ? await serviceMember(db, t, cfg.approved_by)
      : null;
  let state = 'skipped',
    reason: string | null = 'sponsor_inactive_or_disabled';
  if (sponsor) {
    await db.query('SAVEPOINT draft_one');
    try {
      await automationAuthority(db, sponsor, 'AP-092', queue.id, cfg);
      const result = await makeRequestDraft(db, sponsor, queue.request_id, 'automatic', queue.id);
      if (result.created && cfg.high_value_minor != null) {
        await automationAuthority(db, sponsor, 'AP-093', queue.id, cfg);
        await notifyQuoteValue(
          db,
          sponsor,
          { threshold: cfg.high_value_minor, recipients: cfg.notify_members },
          result
        );
      }
      state = 'complete';
      reason = null;
    } catch (e) {
      await db.query('ROLLBACK TO SAVEPOINT draft_one');
      const code = (e as { code?: string }).code;
      if (['FORBIDDEN', 'CONFLICT', 'INVALID_INPUT', 'NOT_FOUND'].includes(code ?? '')) {
        state = 'skipped';
        reason = code!;
      } else {
        state = queue.attempts < 4 ? 'queued' : 'failed';
        reason =
          (e as { severity?: string }).severity === 'ERROR'
            ? 'database_operation_failed'
            : 'provider_unavailable';
      }
    }
    await db.query('RELEASE SAVEPOINT draft_one');
  }
  await db.query(
    `UPDATE request_ai_queue SET state=$3,reason=$4,attempts=attempts+1,due_at=${retentionClock}+make_interval(secs=>power(2,attempts)::int*30) WHERE tenant_id=$1 AND id=$2`,
    [t, queue.id, state, reason]
  );
  return true;
}
const requestAge = 'coalesce(r.ai_activity_at,r.created_at)',
  quoteAge =
    'greatest(coalesce(r.ai_activity_at,r.created_at),r.issued_at,(SELECT max(d.sent_at) FROM quote_deliveries d WHERE(d.tenant_id,d.quote_id)=(r.tenant_id,r.id)))';
async function archiveNext(db: PoolClient, t: string, cfg: Settings, kind: 'request' | 'quote') {
  const days = kind === 'request' ? cfg.request_archive_days : cfg.quote_archive_days;
  if (days == null) return false;
  const table = kind === 'request' ? 'requests' : 'quotes',
    age = kind === 'request' ? requestAge : quoteAge;
  const eligible =
    kind === 'request'
      ? `r.status IN('new','assessed') AND NOT EXISTS(SELECT FROM assessments a WHERE(a.tenant_id,a.request_id)=(r.tenant_id,r.id) AND a.status IN('pending','accepted','scheduled')) AND NOT EXISTS(SELECT FROM quotes q WHERE(q.tenant_id,q.request_id)=(r.tenant_id,r.id) AND q.reverted_at IS NULL) AND NOT EXISTS(SELECT FROM jobs j WHERE(j.tenant_id,j.request_id)=(r.tenant_id,r.id))`
      : `r.status='awaiting_response' AND r.reverted_at IS NULL AND EXISTS(SELECT FROM quote_deliveries d WHERE(d.tenant_id,d.quote_id)=(r.tenant_id,r.id) AND d.sent_at IS NOT NULL)`;
  const col = kind + '_id',
    record = (
      await db.query(
        `SELECT r.id,${age} touched FROM ${table} r WHERE r.tenant_id=$1 AND ${eligible} AND (${age} AT TIME ZONE $2)::date<=(${retentionClock} AT TIME ZONE $2)::date-$3::int AND NOT EXISTS(SELECT FROM request_ai_cleanup_log l WHERE l.tenant_id=r.tenant_id AND l.${col}=r.id AND l.setting_revision=$4 AND l.source_updated_at=${age}) ORDER BY ${age},r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`,
        [t, cfg.timezone, days, cfg.revision]
      )
    ).rows[0];
  if (!record) return false;
  const sponsor = await serviceMember(db, t, cfg.approved_by),
    event = randomUUID();
  let decision = 'skipped';
  if (sponsor)
    try {
      await automationAuthority(db, sponsor, 'AP-094', event, cfg);
      const src = await fieldParent(db, sponsor, { kind, id: record.id });
      if (kind === 'quote') retentionGuard(sponsor, 'FIN-012', 'write', src.target);
      else if (
        !authorizeNamed(src.policy, 'archiveStaleRequest', {
          featureId: 'OPS022',
          operation: 'write',
          surface: 'api',
          target: src.target
        }).allowed
      )
        fail('FORBIDDEN', 'The sponsoring member cannot archive this request.');
      const update =
        kind === 'request'
          ? "UPDATE requests SET status='archived' WHERE tenant_id=$1 AND id=$2 AND status IN('new','assessed')"
          : "UPDATE quotes SET status='archived',loss_reason='Unanswered quote' WHERE tenant_id=$1 AND id=$2 AND status='awaiting_response'";
      if ((await db.query(update, [t, record.id])).rowCount) {
        decision = 'archived';
        await db.query(
          "INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,$2,'worker','request_ai.stale_archived',$3,$4,$5,$6)",
          [
            t,
            cfg.approved_by,
            kind,
            record.id,
            { configuredDays: days, settingRevision: cfg.revision },
            event
          ]
        );
      }
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  await db.query(
    `INSERT INTO request_ai_cleanup_log(tenant_id,id,config_id,sponsor_id,setting_revision,${col},source_updated_at,decided_at,outcome) VALUES($1,$2,$3,$4,$5,$6,$7,${retentionClock},$8)`,
    [t, event, cfg.id, cfg.approved_by, cfg.revision, record.id, record.touched, decision]
  );
  return true;
}
export async function drainRequestAi(pool: Pool, t: string) {
  return recurringTransaction(pool, t, async (db) => {
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    if (!(await configs(db, t))) return false;
    await db.query('SELECT fsm.lock_ai_business($1)', [t]);
    const cfg = await configs(db, t);
    if (!cfg) return false;
    const drafted = await draftNext(db, t, cfg),
      rq = await archiveNext(db, t, cfg, 'request'),
      qt = await archiveNext(db, t, cfg, 'quote');
    return drafted || rq || qt;
  });
}
