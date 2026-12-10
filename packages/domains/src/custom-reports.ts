import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  CustomReportPlan,
  CustomReportRecord,
  ReportOutput,
} from '../../contracts/src/custom-reports.ts';
import type { TrustedPolicyContext } from '../../policy/src/types.ts';
import { checkCustomCatalog, compileCustomReport } from './custom-report-query.ts';
import { command, conflict, WorkError, id, lost, note, type WorkContext } from './workforce-access.ts';
import { digest } from './intake-validation.ts';
import { reserveAiCredit } from './ai-metering.ts';
export const reportRecord =
  'id,title,owner_id AS "ownerId",visibility,revision,published_revision AS "publishedRevision",invalidated_at AS "invalidatedAt"';
type RecordRow = CustomReportRecord & { invalidatedAt: Date | null };
export type DraftCustomInput = {
  commandId: string;
  id?: string;
  expectedRevision?: number;
  title: string;
  prompt: string;
};
export type RefreshCustomInput = { commandId: string; id: string; revision: number };
export type PublishCustomInput = RefreshCustomInput & { visibility: 'private' | 'all_admins' };
export const deadline = () => Date.now() + 300000;
export function remaining(until: number) {
  const n = until - Date.now();
  if (n <= 0)
    throw Object.assign(new Error('Report generation exceeded the five-minute deadline.'), {
      code: 'TIMEOUT',
    });
  return n;
}
export async function setDeadline(db: PoolClient, until: number) {
  await db.query("SELECT set_config('statement_timeout',$1,true)", [String(remaining(until))]);
}
export async function getReportRecord(db: PoolClient, c: WorkContext, key: string, ownerOnly = false) {
  const t = c.actor.tenantId,
    r = (
      await db.query<RecordRow>(
        'SELECT ' + reportRecord + ' FROM custom_reports WHERE tenant_id=$1 AND id=$2',
        [t, id(key)],
      )
    ).rows[0];
  if (!r || (r.ownerId !== c.actor.memberId && (r.visibility !== 'all_admins' || !r.publishedRevision)))
    return lost('Report unavailable.');
  if (ownerOnly && r.ownerId !== c.actor.memberId) throw new WorkError('FORBIDDEN', 'Only the report owner can change this custom report.');
  return r;
}
export async function reportRevision(db: PoolClient, t: string, key: string, n: number) {
  const r = (
    await db.query<{
      id: string;
      plan: CustomReportPlan;
      instruction: string;
      model: string;
      title: string;
    }>(
      'SELECT id,plan,instruction,model,title FROM report_revisions WHERE tenant_id=$1 AND report_id=$2 AND revision=$3',
      [t, key, n],
    )
  ).rows[0];
  if (!r?.plan) return lost('Report revision unavailable.');
  return r;
}
export async function epoch(db: PoolClient, t: string) {
  return String((await db.query('SELECT policy_epoch FROM tenants WHERE id=$1', [t])).rows[0].policy_epoch);
}
export async function receiptReplay(
  db: PoolClient,
  c: WorkContext,
  op: string,
  input: { commandId: string },
) {
  const old = (
    await db.query(
      'SELECT member_id,input_hash,result FROM workforce_commands WHERE tenant_id=$1 AND id=$2',
      [c.actor.tenantId, id(input.commandId)],
    )
  ).rows[0];
  if (!old) return null;
  if (old.member_id !== c.actor.memberId || !old.input_hash.equals(digest({ op, input })))
    return conflict('Command key was used for a different report.');
  return old.result as { id: string; revision: number };
}
export async function listCustomReports(db: PoolClient, c: WorkContext) {
  const catalog = await checkCustomCatalog(db, c.policy);
  const result = await db.query<RecordRow>(
    `SELECT ${reportRecord} FROM custom_reports WHERE tenant_id=$1 AND (owner_id=$2 OR visibility='all_admins' AND published_revision IS NOT NULL) ORDER BY created_at DESC,id`,
    [c.actor.tenantId, c.actor.memberId],
  );
  const reports: CustomReportRecord[] = [];
  for (const r of result.rows) {
    try {
      const rev = await reportRevision(
        db,
        c.actor.tenantId,
        r.id,
        r.ownerId === c.actor.memberId ? r.revision : r.publishedRevision!,
      );
      await compileCustomReport(db, c.policy, rev.plan, r.id, 'OPS119', false);
      reports.push(
        r.ownerId === c.actor.memberId
          ? r
          : { ...r, revision: r.publishedRevision!, title: rev.title ?? r.title },
      );
    } catch (e) {
      if (!['FORBIDDEN', 'INVALID_INPUT', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  return { reports, catalog, viewer: c.actor.memberId };
}
export async function getCustomReport(
  db: PoolClient,
  c: WorkContext,
  key: string,
  view: 'published' | 'draft',
  page: number,
) {
  if (!Number.isInteger(page) || page < 1 || page > 100) return lost('Result page unavailable.');
  const r = await getReportRecord(db, c, key, view === 'draft'),
    n = view === 'draft' ? r.revision : r.publishedRevision;
  if (!n) return lost('This report has not been published.');
  const rev = await reportRevision(db, c.actor.tenantId, key, n);
  const checked = await compileCustomReport(db, c.policy, rev.plan, key, 'OPS121', false);
  const current = await epoch(db, c.actor.tenantId);
  const snap = (
    await db.query<{
      output: ReportOutput;
      scope_digest: string;
      policy_epoch: string;
      finished_at: Date;
      record_provenance: Record<string, string[]> | null;
    }>(
      `SELECT output,scope_digest,policy_epoch,finished_at,record_provenance FROM report_snapshots WHERE tenant_id=$1 AND revision_id=$2 AND status='ready' ORDER BY finished_at DESC,id LIMIT 1`,
      [c.actor.tenantId, rev.id],
    )
  ).rows[0];
  const permitted =
    snap &&
    snap.scope_digest === checked.scopeDigest &&
    String(snap.policy_epoch) === current &&
    (!r.invalidatedAt || r.invalidatedAt < snap.finished_at) &&
    (await originalsVisible(db, checked.provenance, snap.record_provenance));
  const snapshot = permitted
    ? { ...snap.output, rows: snap.output.rows.slice((page - 1) * 50, page * 50), page }
    : null;
  if (snapshot && page > snapshot.pageCount) return lost('Result page unavailable.');
  return {
    report: r.ownerId === c.actor.memberId ? r : { ...r, revision: n, title: rev.title ?? r.title },
    revision: n,
    plan: rev.plan,
    prompt: r.ownerId === c.actor.memberId ? rev.instruction : null,
    model: rev.model,
    snapshot,
    needsRefresh: !permitted,
  };
}
async function originalsVisible(
  db: PoolClient,
  sources: { dataset: string; sql: string; values: unknown[] }[],
  captured: Record<string, string[]> | null,
) {
  for (const source of sources) {
    const ids = captured?.[source.dataset];
    if (!Array.isArray(ids)) return false;
    // Check the entire contributor set, including records folded into other groups or omitted by pagination.
    // Newly assigned records do not invalidate a previously safe cached snapshot.
    const sql =
      'SELECT NOT EXISTS(SELECT unnest($' +
      (source.values.length + 1) +
      '::uuid[]) EXCEPT SELECT id::uuid FROM (' +
      source.sql +
      ') authorized) allowed';
    if (!(await db.query<{ allowed: boolean }>(sql, [...source.values, ids])).rows[0].allowed) return false;
  }
  return true;
}
export type Calculated = {
  provenance: Record<string, string[]>;
  output: ReportOutput;
  scopeDigest: string;
  epoch: string;
  sql: string;
  startedAt: string;
};
async function saveSnapshot(
  db: PoolClient,
  c: WorkContext,
  revId: string,
  commandId: string,
  calc: Calculated,
) {
  await db.query(
    `INSERT INTO report_snapshots(tenant_id,id,revision_id,requested_by,as_of,finished_at,status,artifact_ref,row_count,output,scope_digest,policy_epoch,command_id,record_provenance) VALUES($1,$2,$3,$4,$5,clock_timestamp(),'ready',$6,$7,$8,$9,$10,$11,$12)`,
    [
      c.actor.tenantId,
      randomUUID(),
      revId,
      c.actor.memberId,
      calc.startedAt,
      'database:report-snapshot',
      calc.output.totalRows,
      calc.output,
      calc.scopeDigest,
      calc.epoch,
      commandId,
      calc.provenance,
    ],
  );
}
export async function reserveCustomDraft(db: PoolClient, c: WorkContext, commandId: string) {
  const tenant = c.actor.tenantId, revisionId = randomUUID(), sub = c.policy.account.subscription;
  await db.query('SELECT fsm.lock_ai_business($1)', [tenant]);
  const reservedAt = await reserveAiCredit(db, tenant, c.actor.memberId,
    sub?.customAgreement?.basePlan ?? sub?.plan ?? '', 'report', revisionId, commandId);
  return { revisionId, reservedAt };
}

export async function storeCustomDraft(
  db: PoolClient,
  c: WorkContext,
  i: DraftCustomInput,
  key: string,
  plan: CustomReportPlan,
  model: string,
  calc: Calculated,
  reservation: { revisionId: string; reservedAt: Date },
) {
  const checked = await compileCustomReport(db, c.policy, plan, key, 'OPS119', true),
    t = c.actor.tenantId;
  if (
    checked.scopeDigest !== calc.scopeDigest ||
    (await epoch(db, t)) !== calc.epoch ||
    !(await originalsVisible(db, checked.provenance, calc.provenance))
  )
    return conflict('Report permissions changed during generation.');
  const title = note(i.title, 180);
  if (!title) return conflict('A report needs a title.');
  return command(db, c, 'custom-report.draft', i, async () => {
    let revision = 1;
    if (i.id) {
      const r = await getReportRecord(db, c, key, true);
      if (r.revision !== i.expectedRevision) return conflict('Report has a newer revision.');
      revision = r.revision + 1;
      await db.query('UPDATE custom_reports SET title=$3,revision=$4 WHERE tenant_id=$1 AND id=$2', [
        t,
        key,
        title,
        revision,
      ]);
    } else
      await db.query(
        "INSERT INTO custom_reports(tenant_id,id,title,owner_id,visibility,revision) VALUES($1,$2,$3,$4,'private',1)",
        [t, key, title, c.actor.memberId],
      );
    const rev = reservation.revisionId;
    await db.query(
      'INSERT INTO report_revisions(tenant_id,id,report_id,revision,author_id,instruction,validated_select,chart_spec,referenced_columns,plan,model,title,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
      [
        t,
        rev,
        key,
        revision,
        c.actor.memberId,
        i.prompt,
        calc.sql,
        { kind: plan.chart, columns: calc.output.columns },
        [
          ...new Set(
            plan.series
              .flatMap((s) => [...s.metrics.map((m) => m.column), ...s.filters.map((f) => f.column)])
              .concat(plan.columns, plan.groupBy),
          ),
        ],
        plan,
        model,
        title,
        reservation.reservedAt,
      ],
    );
    // The revision now accounts for the reserved credit in its original billing month.
    await db.query(
      `INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,request_id)
       VALUES($1,$2,'member','ai.report.committed','ai_operation',$3,$4)`,
      [t, c.actor.memberId, rev, i.commandId],
    );
    await saveSnapshot(db, c, rev, i.commandId, calc);
    return { id: key, revision };
  });
}
export async function publishCustomReport(db: PoolClient, c: WorkContext, i: PublishCustomInput) {
  const r = await getReportRecord(db, c, i.id, true),
    rev = await reportRevision(db, c.actor.tenantId, r.id, i.revision);
  await compileCustomReport(db, c.policy, rev.plan, r.id, 'OPS120', true);
  return command(db, c, 'custom-report.publish', i, async () => {
    if (r.revision !== i.revision) return conflict('Publish the current draft revision.');
    const preview = await getCustomReport(db, c, r.id, 'draft', 1);
    if (!preview.snapshot)
      return conflict('Refresh the draft with the current permissions before publishing.');
    await db.query(
      'UPDATE custom_reports SET published_revision=$3,visibility=$4 WHERE tenant_id=$1 AND id=$2',
      [c.actor.tenantId, r.id, i.revision, i.visibility],
    );
    return { id: r.id, revision: i.revision, visibility: i.visibility };
  });
}
export async function storeCustomRefresh(
  db: PoolClient,
  c: WorkContext,
  i: RefreshCustomInput,
  calc: Calculated,
) {
  const r = await getReportRecord(db, c, i.id),
    rev = await reportRevision(db, c.actor.tenantId, r.id, i.revision);
  if (i.revision !== r.publishedRevision && (r.ownerId !== c.actor.memberId || i.revision !== r.revision))
    return lost('Revision unavailable.');
  const checked = await compileCustomReport(db, c.policy, rev.plan, i.id, 'OPS121', true);
  if (
    checked.scopeDigest !== calc.scopeDigest ||
    calc.epoch !== (await epoch(db, c.actor.tenantId)) ||
    !(await originalsVisible(db, checked.provenance, calc.provenance))
  )
    return conflict('Report authorization changed. Refresh again.');
  return command(db, c, 'custom-report.refresh', i, async () => {
    await saveSnapshot(db, c, rev.id, i.commandId, calc);
    return { id: i.id, revision: i.revision };
  });
}
export async function calculateSnapshot(
  db: PoolClient,
  p: TrustedPolicyContext,
  plan: CustomReportPlan,
  key: string,
  feature: string,
  until: number,
): Promise<Calculated> {
  const current = await epoch(db, p.account.id),
    checked = await compileCustomReport(db, p, plan, key, feature, false);
  const startedAt = (
    await db.query<{ now: Date }>('SELECT transaction_timestamp() now')
  ).rows[0].now.toISOString();
  await setDeadline(db, until);
  await db.query('SET LOCAL ROLE fsm_report_reader');
  const provenance: Record<string, string[]> = {};
  for (const source of checked.provenance) {
    const records = await db.query<{ id: string }>(
      'SELECT DISTINCT id::text FROM (' + source.sql + ') records ORDER BY id',
      source.values,
    );
    provenance[source.dataset] = records.rows.map((record) => record.id);
    remaining(until);
  }
  const data = await db.query<Record<string, string | null>>(checked.sql, checked.values);
  remaining(until);
  const totalRows = Number(data.rows[0]?.__count ?? 0),
    rows = data.rows.map(({ __count, ...record }) => record);
  return {
    epoch: current,
    provenance,
    scopeDigest: checked.scopeDigest,
    sql: checked.sql,
    startedAt,
    output: {
      chart: plan.chart,
      columns: checked.columns,
      rows,
      asOf: startedAt,
      totalRows,
      page: 1,
      pageCount: Math.max(1, Math.ceil(rows.length / 50)),
    },
  };
}
