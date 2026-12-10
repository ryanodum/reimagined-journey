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
import { prepareRequestDraft, commitRequestDraft, selectDraft } from '../../../packages/domains/src/request-ai-draft.ts';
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
type QueueRow = { id: string; request_id: string; sponsor_id: string; attempts: number };

function workerTransaction<T>(pool: Pool, t: string, work: (db: PoolClient) => Promise<T>) {
  return recurringTransaction(pool, t, async (db) => {
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    return work(db);
  });
}

async function draftSponsor(db: PoolClient, t: string, cfg: Settings, row: QueueRow) {
  if (!cfg.auto_draft || row.sponsor_id !== cfg.approved_by) fail('FORBIDDEN', 'Automation disabled.');
  const sponsor = await serviceMember(db, t, row.sponsor_id);
  if (!sponsor) fail('FORBIDDEN', 'The sponsoring member is unavailable.');
  await automationAuthority(db, sponsor, 'AP-092', row.id, cfg);
  return sponsor;
}

async function markFailure(db: PoolClient, t: string, row: QueueRow, error: unknown) {
  const { code, severity } = error as { code?: string; severity?: string };
  const skipped = ['FORBIDDEN', 'CONFLICT', 'INVALID_INPUT', 'NOT_FOUND', 'QUOTA_EXCEEDED'].includes(code ?? '');
  const reason = skipped ? code : severity === 'ERROR' ? 'database_operation_failed' : 'provider_unavailable';
  await db.query(
    `UPDATE request_ai_queue SET state=$4,reason=$5,
       due_at=CASE WHEN $4='queued' THEN ${retentionClock}+make_interval(secs=>60*power(2,attempts-1)::int)
                   ELSE ${retentionClock} END
     WHERE tenant_id=$1 AND id=$2 AND attempts=$3 AND state='queued'`,
    [t, row.id, row.attempts, skipped ? 'skipped' : row.attempts >= 5 ? 'failed' : 'queued', reason]
  );
}

async function claimDraft(db: PoolClient, t: string, cfg: Settings) {
  const row = (await db.query<QueueRow>(
    `SELECT id,request_id,sponsor_id,attempts FROM request_ai_queue
     WHERE tenant_id=$1 AND state='queued' AND due_at<=${retentionClock} ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`, [t]
  )).rows[0];
  if (!row) return { worked: false } as const;
  if (row.attempts >= 5) {
    await markFailure(db, t, row, new Error('Final lease expired.'));
    return { worked: true } as const;
  }
  await db.query(`UPDATE request_ai_queue SET attempts=attempts+1,reason='draft_in_progress',
    due_at=${retentionClock}+interval '2 minutes' WHERE tenant_id=$1 AND id=$2`, [t, row.id]);
  // Commit the attempt and lease before inference. A stale worker cannot finalize a later attempt.
  row.attempts++;
  await db.query('SAVEPOINT draft_prepare');
  try {
    const sponsor = await draftSponsor(db, t, cfg, row);
    const prepared = await prepareRequestDraft(db, sponsor, row.request_id, 'automatic', row.id);
    if (prepared.facts) return { worked: true, row, facts: prepared.facts } as const;
    await db.query(`UPDATE request_ai_queue SET state='complete',reason=NULL,due_at=${retentionClock}
      WHERE tenant_id=$1 AND id=$2`, [t, row.id]);
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT draft_prepare');
    await markFailure(db, t, row, error);
  }
  return { worked: true } as const;
}

async function draftNext(pool: Pool, t: string, claim: Extract<Awaited<ReturnType<typeof claimDraft>>, { row: QueueRow }>) {
  const { row, facts } = claim;
  try {
    const outcome = await selectDraft(facts);
    await workerTransaction(pool, t, async (db) => {
      await db.query('SELECT fsm.lock_ai_business($1)', [t]);
      const held = await db.query(`SELECT FROM request_ai_queue WHERE tenant_id=$1 AND id=$2 AND attempts=$3
        AND state='queued' AND reason='draft_in_progress' FOR UPDATE`, [t, row.id, row.attempts]);
      if (!held.rowCount) return;
      const cfg = await configs(db, t);
      if (!cfg) fail('FORBIDDEN', 'Automation disabled.');
      const sponsor = await draftSponsor(db, t, cfg, row);
      const result = await commitRequestDraft(db, sponsor, facts, outcome, 'automatic', row.id);
      if (result.created && cfg.high_value_minor != null) {
        await automationAuthority(db, sponsor, 'AP-093', row.id, cfg);
        await notifyQuoteValue(db, sponsor, { threshold: cfg.high_value_minor, recipients: cfg.notify_members }, result);
      }
      await db.query(`UPDATE request_ai_queue SET state='complete',reason=NULL,due_at=${retentionClock}
        WHERE tenant_id=$1 AND id=$2`, [t, row.id]);
    });
  } catch (error) {
    await workerTransaction(pool, t, db => markFailure(db, t, row, error));
  }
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
      ? `r.status IN('new','assessed') AND NOT EXISTS(SELECT FROM request_ai_queue active WHERE active.tenant_id=r.tenant_id AND active.request_id=r.id AND active.state='queued' AND active.reason='draft_in_progress' AND active.due_at>${retentionClock}) AND NOT EXISTS(SELECT FROM assessments a WHERE(a.tenant_id,a.request_id)=(r.tenant_id,r.id) AND a.status IN('pending','accepted','scheduled')) AND NOT EXISTS(SELECT FROM quotes q WHERE(q.tenant_id,q.request_id)=(r.tenant_id,r.id) AND q.reverted_at IS NULL) AND NOT EXISTS(SELECT FROM jobs j WHERE(j.tenant_id,j.request_id)=(r.tenant_id,r.id))`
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
  const claimed = await workerTransaction(pool, t, async (db) => {
    if (!(await configs(db, t))) return;
    await db.query('SELECT fsm.lock_ai_business($1)', [t]);
    const cfg = await configs(db, t);
    if (!cfg) return;
    const claim = await claimDraft(db, t, cfg);
    // Avoid archiving a request while its freshly claimed draft is being generated.
    if (claim.row) return { claim, archived: false };
    const rq = await archiveNext(db, t, cfg, 'request');
    const qt = await archiveNext(db, t, cfg, 'quote');
    return { claim, archived: rq || qt };
  });
  if (!claimed) return false;
  if (claimed.claim.row) await draftNext(pool, t, claimed.claim);
  return claimed.claim.worked || claimed.archived;
}
