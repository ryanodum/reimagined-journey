import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { TeamError } from './team.ts';
import type { ReportInput } from './reporting.ts';
import { createReportExport } from './report-exports.ts';
import { exportScope, originalRecordsStillVisible } from './report-export-scope.ts';
import { recurringTransaction } from './recurring-transaction.ts';
import { serviceMember, retentionClock } from './retention-core.ts';
import {
  marketplaceAuthority,
  scheduledReports,
  scheduleScope,
  schedulerConnection,
  schedulerDenied
} from './report-schedule-scope.ts';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const invalid = (m: string): never => {
  throw new TeamError('INVALID_INPUT', m);
};
export interface ScheduleInput {
  commandId: string;
  name: string;
  selection: ReportInput;
  timezone: string;
  time: string;
  cadence: string;
  day?: number | null;
  recipients: string[];
}
export async function enableScheduler(db: PoolClient, p: TrustedPolicyContext, enable: boolean) {
  marketplaceAuthority(db, p, true);
  const existing = await schedulerConnection(db, p.account.id);
  if (enable && !existing)
    await db.query(
      `INSERT INTO connector_connections(tenant_id,provider_key,member_id,external_account,mode,authorization_scopes,status) VALUES($1,'report_scheduler',$2,'native-csv/'||gen_random_uuid()::text,$3,ARRAY['reports:export','mail:team'],'connected')`,
      [
        p.account.id,
        p.principal.memberId,
        process.env.FSM_QUOTE_MESSAGES_MODE === 'production' ? 'production' : 'simulator'
      ]
    );
  if (!enable && existing) {
    await db.query('UPDATE report_schedules SET enabled=false WHERE tenant_id=$1 AND connection_id=$2', [
      p.account.id,
      existing.id
    ]);
    await db.query("UPDATE connector_connections SET status='disconnected' WHERE tenant_id=$1 AND id=$2", [
      p.account.id,
      existing.id
    ]);
  }
  return { enabled: enable };
}
export async function permitExternal(db: PoolClient, p: TrustedPolicyContext, name: string, email: string) {
  marketplaceAuthority(db, p, true);
  if (p.principal.role !== 'owner') schedulerDenied();
  name = name.trim();
  email = email.trim().toLowerCase();
  if (
    !name ||
    name.length > 100 ||
    email.length > 254 ||
    !/^[^\s@<>(),;:]+@[^\s@<>(),;:.]+(?:\.[^\s@<>(),;:.]+)+$/.test(email)
  )
    invalid('Enter a recipient name and one valid email address.');
  const prior = (
    await db.query(
      'SELECT id,authorized_by FROM report_external_recipients WHERE tenant_id=$1 AND lower(email)=$2 AND revoked_at IS NULL',
      [p.account.id, email]
    )
  ).rows[0];
  if (prior && prior.authorized_by !== p.principal.memberId) schedulerDenied();
  const id =
    prior?.id ??
    (
      await db.query(
        'INSERT INTO report_external_recipients(tenant_id,name,email,authorized_by) VALUES($1,$2,$3,$4) RETURNING id',
        [p.account.id, name, email, p.principal.memberId]
      )
    ).rows[0].id;
  return { id };
}
export async function revokeExternal(db: PoolClient, p: TrustedPolicyContext, id: string) {
  marketplaceAuthority(db, p, true);
  if (p.principal.role !== 'owner') schedulerDenied();
  const updated = await db.query(
    'UPDATE report_external_recipients SET revoked_at=coalesce(revoked_at,now()) WHERE tenant_id=$1 AND id=$2',
    [p.account.id, id]
  );
  if (!updated.rowCount) schedulerDenied();
  return { id };
}
async function contact(db: PoolClient, p: TrustedPolicyContext, ref: string, selection: ReportInput) {
  const external = (
    await db.query(
      'SELECT authorized_by,email,revoked_at FROM report_external_recipients WHERE tenant_id=$1 AND id=$2',
      [p.account.id, ref]
    )
  ).rows[0];
  if (external) {
    if (
      p.principal.role !== 'owner' ||
      external.authorized_by !== p.principal.memberId ||
      external.revoked_at
    )
      schedulerDenied();
    return { policy: p, externalId: ref, address: String(external.email).toLowerCase() };
  }
  const recipient = await serviceMember(db, p.account.id, ref);
  const address = (await db.query('SELECT fsm.report_recipient($1,$2) email', [p.account.id, ref])).rows[0]
    ?.email;
  if (!recipient || !address) schedulerDenied();
  await exportScope(db, recipient.policy, selection);
  return { policy: recipient.policy, externalId: undefined, address: String(address).toLowerCase() };
}
export async function scheduleReport(db: PoolClient, p: TrustedPolicyContext, i: ScheduleInput) {
  const t = p.account.id,
    m = p.principal.memberId!;
  const name = i.name.trim(),
    recipients = [...i.recipients].sort();
  if (
    !uuid.test(i.commandId) ||
    !name ||
    name.length > 100 ||
    !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(i.time) ||
    !['daily', 'weekdays', 'weekly', 'monthly'].includes(i.cadence) ||
    !recipients.length ||
    recipients.length > 50 ||
    recipients.some((id) => !uuid.test(id)) ||
    new Set(recipients).size !== recipients.length
  )
    invalid('Choose a name, local time, frequency and up to 50 distinct recipients.');
  const day = i.day ?? 0;
  if (
    (i.cadence === 'weekly' && (day < 1 || day > 7)) ||
    (i.cadence === 'monthly' && (day < 1 || day > 31)) ||
    (!['weekly', 'monthly'].includes(i.cadence) && day !== 0)
  )
    invalid('Choose the correct recurrence day.');
  if (!(await db.query('SELECT 1 FROM pg_timezone_names WHERE name=$1', [i.timezone])).rowCount)
    invalid('Choose an IANA timezone.');
  const conn = await schedulerConnection(db, t);
  if (!conn) schedulerDenied();
  const selection = { ...i.selection };
  delete selection.limit;
  delete selection.offset;
  await scheduleScope(db, p, selection, conn.id);
  const addresses = new Set<string>();
  for (const ref of recipients) {
    const recipient = await contact(db, p, ref, selection);
    if (addresses.has(recipient.address)) invalid('Choose each email destination once.');
    addresses.add(recipient.address);
  }
  const source = await exportScope(db, p, selection);
  selection.columns = [...source.columns];
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        name,
        selection: Object.entries(selection).sort(([a], [b]) => a.localeCompare(b)),
        recipients,
        day,
        cadence: i.cadence,
        time: i.time,
        zone: i.timezone
      })
    )
    .digest('hex');
  const previous = (
    await db.query(
      'SELECT id,owner_id,command_digest FROM report_schedules WHERE tenant_id=$1 AND command_id=$2',
      [t, i.commandId]
    )
  ).rows[0];
  if (previous) {
    if (previous.owner_id !== m || previous.command_digest !== digest)
      throw new TeamError('CONFLICT', 'This command already identifies a different schedule.');
    return { id: previous.id };
  }
  if (
    (
      await db.query(
        'SELECT 1 FROM report_presets WHERE tenant_id=$1 AND owner_id=$2 AND name=$3 AND report_key=$4',
        [t, m, name, selection.dataset]
      )
    ).rowCount
  )
    throw new TeamError('CONFLICT', 'Choose a distinct name for this report schedule.');
  const preset = (
    await db.query(
      'INSERT INTO report_presets(tenant_id,report_key,name,owner_id,filters,visible_columns,include_account_benchmark) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [t, selection.dataset, name, m, selection, selection.columns, !!selection.includeAccountBenchmark]
    )
  ).rows[0].id;
  const recurrence = {
    daily: 'FREQ=DAILY',
    weekdays: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
    weekly: 'FREQ=WEEKLY;BYDAY=' + ['', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'][day],
    monthly: 'FREQ=MONTHLY;BYMONTHDAY=' + day
  }[i.cadence];
  return (
    await db.query(
      `INSERT INTO report_schedules(tenant_id,preset_id,owner_id,timezone,local_rrule,recipients,next_run_at,connection_id,cadence,local_time,period_day,command_id,command_digest)
  VALUES($1,$2,$3,$4,$5,$6,fsm.next_report_delivery(${retentionClock},$4,$7,$8,$9),$10,$8,$7,$9,$11,$12) RETURNING id`,
      [t, preset, m, i.timezone, recurrence, recipients, i.time, i.cadence, day, conn.id, i.commandId, digest]
    )
  ).rows[0];
}
export async function pauseSchedule(db: PoolClient, p: TrustedPolicyContext, id: string) {
  marketplaceAuthority(db, p, true);
  if (
    !(
      await db.query(
        'UPDATE report_schedules SET enabled=false WHERE tenant_id=$1 AND id=$2 AND owner_id=$3',
        [p.account.id, id, p.principal.memberId]
      )
    ).rowCount
  )
    schedulerDenied();
  return { id };
}
export async function schedulerDesk(db: PoolClient, p: TrustedPolicyContext) {
  marketplaceAuthority(db, p, false);
  const tenant = p.account.id;
  return {
    enabled: !!(await schedulerConnection(db, tenant)),
    supported: scheduledReports,
    owner: p.principal.role === 'owner',
    members: (
      await db.query(
        "SELECT id,display_name name FROM members WHERE tenant_id=$1 AND state='active' AND fsm.report_recipient($1,id) IS NOT NULL ORDER BY name,id",
        [tenant]
      )
    ).rows,
    external: (
      await db.query(
        'SELECT id,name,email, authorized_by=$2 AS own FROM report_external_recipients WHERE tenant_id=$1 AND authorized_by=$2 AND revoked_at IS NULL ORDER BY name,id',
        [tenant, p.principal.memberId]
      )
    ).rows,
    schedules: (
      await db.query(
        `SELECT s.id,p.name,p.filters selection,s.enabled,s.timezone,s.cadence,s.local_time::text time,to_char(s.next_run_at AT TIME ZONE s.timezone,'YYYY-MM-DD HH24:MI') AS "nextRun",s.recipients,
   coalesce((SELECT jsonb_agg(to_jsonb(recent) ORDER BY recent.scheduled DESC,recent.recipient) FROM (
    SELECT r.scheduled_at AS scheduled,r.recipient_ref AS recipient,coalesce(e.status,r.result) AS status,coalesce(e.error_message,r.detail) AS detail
    FROM report_schedule_runs r LEFT JOIN report_exports e ON(e.tenant_id,e.id)=(r.tenant_id,r.export_id) WHERE r.tenant_id=s.tenant_id AND r.schedule_id=s.id ORDER BY r.scheduled_at DESC,r.recipient_ref LIMIT 10
   ) recent),'[]') AS runs
   FROM report_schedules s JOIN report_presets p ON(p.tenant_id,p.id)=(s.tenant_id,s.preset_id)
   WHERE s.tenant_id=$1 AND s.owner_id=$2 AND s.connection_id IS NOT NULL ORDER BY s.next_run_at,s.id`,
        [tenant, p.principal.memberId]
      )
    ).rows
  };
}
export async function drainReportSchedule(pool: Pool, t: string) {
  return recurringTransaction(pool, t, async (db) => {
    const due = await db.query(
      `SELECT id FROM tenants WHERE id=$1 AND EXISTS(SELECT FROM report_schedules WHERE tenant_id=$1 AND enabled AND connection_id IS NOT NULL AND next_run_at<=${retentionClock}) FOR SHARE`,
      [t]
    );
    if (!due.rowCount) return false;
    const row = (
      await db.query(
        `SELECT s.*,p.filters selection FROM report_schedules s JOIN report_presets p ON (p.tenant_id,p.id)=(s.tenant_id,s.preset_id)
   WHERE s.tenant_id=$1 AND s.enabled AND s.connection_id IS NOT NULL AND s.next_run_at<=${retentionClock} ORDER BY s.next_run_at,s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`,
        [t]
      )
    ).rows[0];
    if (!row) return false;
    const sponsor = await serviceMember(db, t, row.owner_id);
    const deliveredAddresses = new Set<string>();
    for (const ref of row.recipients as string[]) {
      let exportId: string | null = null,
        detail: string | null = null;
      const external = !!(
        await db.query('SELECT 1 FROM report_external_recipients WHERE tenant_id=$1 AND id=$2', [t, ref])
      ).rowCount;
      await db.query('SAVEPOINT recipient_export');
      try {
        if (!sponsor) schedulerDenied();
        await scheduleScope(db, sponsor.policy, row.selection, row.connection_id, row.id);
        const target = await contact(db, sponsor.policy, ref, row.selection);
        if (deliveredAddresses.has(target.address))
          invalid('Duplicate email destination for this occurrence.');
        const file = await createReportExport(db, target.policy, row.selection, true, target.externalId);
        const ids = (
          await db.query(
            'SELECT authorized_record_ids FROM report_export_files WHERE tenant_id=$1 AND id=$2',
            [t, file.id]
          )
        ).rows[0].authorized_record_ids;
        if (!(await originalRecordsStillVisible(db, sponsor.policy, row.selection, ids))) schedulerDenied();
        deliveredAddresses.add(target.address);
        exportId = file.id;
      } catch (e) {
        if (!(e instanceof TeamError)) throw e;
        await db.query('ROLLBACK TO SAVEPOINT recipient_export');
        detail = e.code;
      }
      await db.query('RELEASE SAVEPOINT recipient_export');
      await db.query(
        'INSERT INTO report_schedule_runs(tenant_id,schedule_id,scheduled_at,recipient_ref,recipient_id,external_recipient_id,export_id,result,detail) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [
          t,
          row.id,
          row.next_run_at,
          ref,
          external ? null : ref,
          external ? ref : null,
          exportId,
          exportId ? 'queued' : 'skipped',
          detail
        ]
      );
    }
    await db.query(
      `UPDATE report_schedules SET next_run_at=fsm.next_report_delivery(${retentionClock},timezone,local_time,cadence,period_day) WHERE tenant_id=$1 AND id=$2`,
      [t, row.id]
    );
    return true;
  });
}
