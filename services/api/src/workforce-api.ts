import { phoneClockOptions } from '../../../packages/domains/src/workforce.ts';
import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import {
  access,
  config,
  tenantTarget,
  day as checkedDay,
  WorkError,
  memberTarget,
  workJobRows,
  workJobScope,
  activeTimeMembers,
  memberScope,
  type WorkContext
} from '../../../packages/domains/src/workforce-access.ts';
import {
  authorizeActivityCategory,
  configureCrewControl,
  crewClock,
  crewClockChoices,
  configureCategory,
  deleteManualTime,
  listWorkTime,
  saveManualTime,
  setLaborRate,
  workTimer,
} from '../../../packages/domains/src/workforce.ts';
import {
  allocateTip,
  approveEntries,
  confirmPaid,
  createPeriod,
  payrollSummary,
  preparePeriod,
  setOvertimeRule,
} from '../../../packages/domains/src/workforce-payroll.ts';
import {
  reviewExpense,
  canReviewExpense,
  digestProfit,
  expenseCategory,
  jobMargin,
  logExpense,
  setThreshold,
} from '../../../packages/domains/src/workforce-costs.ts';
import {
  configureLocation,
  locationPermission,
  locationSettings,
  locationWaypoints,
  recordLocation,
} from '../../../packages/domains/src/workforce-location.ts';
import { exportQboPayroll } from '../../../packages/domains/src/workforce-qbo.ts';
export const workforceSchema = `
 type WorkforceEntryResult{id:ID!,startedAt:String!,endedAt:String,version:Int!}
 type WorkPeriod{id:ID!,start:String!,end:String!,cadence:String!,status:String!}
 enum ProfitWindow{rolling_30d lifetime}
 type WorkMargin{jobId:ID!,asOf:String!,revenueMinor:String!,materialMinor:String!,laborMinor:String!,expensesMinor:String!,costMinor:String!,profitMinor:String!,marginBps:Float,thresholdBps:Int,thresholdId:ID,below:Boolean!}
 input WorkCrewClockInput{commandId:ID!,deviceId:ID!,visitId:ID,memberIds:[ID!]!,action:String!}
 input CrewClockSetting{commandId:ID!,enabled:Boolean!}
 input WorkLocationConfig{commandId:ID!,mode:String!,radiusM:Int!}
 input WorkPermissionInput{commandId:ID!,deviceId:ID!,consent:String!}
 input WorkLocationEvent{commandId:ID!,deviceId:ID!,visitId:ID!,kind:String!,observedAt:String!,latitude:Float!,longitude:Float!,accuracyM:Float!,sourceId:ID}
 input WorkTimerInput{commandId:ID!,timerId:ID!,visitId:ID,assessmentId:ID,memberId:ID!,action:String!,category:String,note:String,breakMinutes:Int}
 input WorkManualInput{commandId:ID!,memberId:ID!,entryId:ID,expectedVersion:Int,jobId:ID,visitId:ID,category:String,startedAt:String!,endedAt:String!,note:String}
 input WorkDeleteInput{commandId:ID!,entryId:ID!,memberId:ID!,expectedVersion:Int!}
 input WorkRateInput{commandId:ID!,memberId:ID!,effectiveAt:String!,hourlyMinor:String!}
 input WorkCategoryInput{commandId:ID!,id:ID,label:String!,enabled:Boolean!}
 input WorkPeriodInput{commandId:ID!,start:String!,end:String,cadence:String!}
 input WorkPeriodAction{commandId:ID!,periodId:ID!}
 input WorkPayConfirmation{commandId:ID!,periodId:ID!,confirm:Boolean!}
 input WorkApproval{commandId:ID!,entryIds:[ID!]!}
 input WorkOvertimeInput{commandId:ID!,effectiveOn:String!,weekStart:Int!,dailyMinutes:Int,doubleMinutes:Int,weeklyMinutes:Int,seventhDay:Boolean!,seventhDoubleMinutes:Int}
 input WorkTipInput{commandId:ID!,paymentId:ID!,jobId:ID!,memberIds:[ID!]!,earnedOn:String!}
 input WorkExpenseCategory{commandId:ID!,code:String!,name:String!}
 input WorkExpenseInput{commandId:ID!,jobId:ID!,workerId:ID!,categoryId:ID!,amountMinor:String!,title:String!,supplier:String,expenseOn:String!,receiptReference:String,receiptAssetId:ID,reimbursable:Boolean!,requiresReview:Boolean}
 enum ExpenseReviewDecision{approved rejected}
 input WorkExpenseApproval{commandId:ID!,expenseId:ID!,decision:ExpenseReviewDecision}
 input WorkThresholdInput{commandId:ID!,scope:String!,jobId:ID,jobType:String,marginBps:Int}
 input WorkDigestInput{commandId:ID!,asOf:String!}
 input WorkQboExport{commandId:ID!,periodId:ID!,connectionId:ID!}
 extend type Query{workCrewClockChoices(deviceId:ID!,visitId:ID):Answers!,workLocationSettings(deviceId:ID!):Answers!,workActionWaypoints(memberId:ID!,start:String!,end:String!):Answers!,workforceHome:Answers!,workPhoneClockOptions(day:String!):Answers!,workforceWeek(start:String!):Answers!,workforceTime(memberId:ID!,start:String!,end:String!):Answers!,workforcePayroll(periodId:ID!):Answers!,workforceJobMargin(jobId:ID!,asOf:String!,window:ProfitWindow,invoiced:Boolean):WorkMargin!}
 extend type Mutation{workCrewClock(input:WorkCrewClockInput!):Answers!,configureWorkCrewClock(input:CrewClockSetting!):Answers!,configureWorkLocation(input:WorkLocationConfig!):Answers!,setWorkLocationPermission(input:WorkPermissionInput!):Answers!,recordWorkLocation(input:WorkLocationEvent!):Answers!,
 workTimer(input:WorkTimerInput!):WorkforceEntryResult!,saveManualTime(input:WorkManualInput!):WorkforceEntryResult!,deleteManualTime(input:WorkDeleteInput!):Answers!,
 setWorkforceLaborRate(input:WorkRateInput!):Answers!,configureWorkCategory(input:WorkCategoryInput!):Answers!,
 createWorkPayPeriod(input:WorkPeriodInput!):WorkPeriod!,approveWorkTime(input:WorkApproval!):Answers!,setWorkOvertimeRule(input:WorkOvertimeInput!):Answers!,
 allocateWorkTip(input:WorkTipInput!):Answers!,prepareWorkPayPeriod(input:WorkPeriodAction!):Answers!,confirmWorkPayrollPaid(input:WorkPayConfirmation!):Answers!,
 saveExpenseCategory(input:WorkExpenseCategory!):Answers!,recordJobExpense(input:WorkExpenseInput!):Answers!,approveJobExpense(input:WorkExpenseApproval!):Answers!,
 setWorkProfitThreshold(input:WorkThresholdInput!):Answers!,runWorkProfitDigest(input:WorkDigestInput!):Answers!,exportWorkPayrollToQbo(input:WorkQboExport!):Answers!
 }
`;
function run<T>(ctx: ApiContext, write: boolean, fn: (db: PoolClient, c: WorkContext) => Promise<T>) {
  return withStaffContext(ctx, write, (db, policy) =>
    fn(db, { actor: ctx.actor, policy: { ...policy, transaction: db } })
  ).catch((e) => {
    if (e instanceof WorkError || e instanceof CrmError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  });
}
function write<I, R>(fn: (db: PoolClient, c: WorkContext, i: I) => Promise<R>) {
  return (_: unknown, { input }: { input: I }, ctx: ApiContext) => run(ctx, true, (db, c) => fn(db, c, input));
}
function can(f: () => unknown) {
  try {
    f();
    return true;
  } catch (e) {
    if (e instanceof WorkError) return false;
    throw e;
  }
}
function visibleTimeMembers(c: WorkContext, membersWithCrews: Awaited<ReturnType<typeof activeTimeMembers>>, includePayrollMembers = false) {
  const members: { id: string; name: string }[] = [];
  for (const m of membersWithCrews) {
    const b = memberScope(c,m.id,m.id,m.crews,m.actor_crews);
    if (includePayrollMembers || can(() => access(b.ctx, 'OPS082', b.target, 'read', 'workforceTime')))
      members.push({id:m.id,name:m.name});
  }
  return members;
}

async function weeklyTime(db: PoolClient, c: WorkContext, start: string) {
  checkedDay(start);
  const members = visibleTimeMembers(c, await activeTimeMembers(db, c));
  const { timezone } = await config(db, c.actor.tenantId);
  const result = await db.query<{
    memberId: string;
    day: string;
    seconds: number;
    unapproved: number;
    running: number;
  }>(
    `WITH days AS (
    SELECT ($3::date + offset_days) AS day FROM generate_series(0,6) AS d(offset_days)
  ), bounds AS (
    SELECT day, day::timestamp AT TIME ZONE $4 AS starts, (day+1)::timestamp AT TIME ZONE $4 AS ends FROM days
  ) SELECT e.member_id AS "memberId",to_char(b.day,'YYYY-MM-DD') AS day,
      coalesce(sum(extract(epoch FROM least(e.ended_at,b.ends)-greatest(e.started_at,b.starts)))
        FILTER (WHERE e.ended_at IS NOT NULL AND e.is_payable),0)::int AS seconds,
      count(*) FILTER (WHERE e.ended_at IS NOT NULL AND e.approved_at IS NULL AND e.started_at>=b.starts)::int AS unapproved,
      count(*) FILTER (WHERE e.ended_at IS NULL AND e.started_at>=b.starts)::int AS running
    FROM bounds b JOIN time_entries e ON e.started_at<b.ends AND
      ((e.ended_at IS NOT NULL AND e.ended_at>b.starts) OR (e.ended_at IS NULL AND e.started_at>=b.starts))
    WHERE e.tenant_id=$1 AND e.member_id=ANY($2::uuid[])
    GROUP BY e.member_id,b.day ORDER BY b.day,e.member_id`,
    [c.actor.tenantId, members.map((m) => m.id), start, timezone]
  );
  return { members, days: result.rows };
}
async function home(db: PoolClient, c: WorkContext) {
  const t = c.actor.tenantId,
    cfg = await config(db, t),
    cap = (feature: string) =>
      can(() =>
        access(c, feature, tenantTarget(c), 'write', undefined, {
          transition: { expected: 'capability', current: 'capability', permitted: true },
          device: { online: true, mobile: false },
        })
      );
  const prepare = cap('OPS086'),
    rates = cap('OPS102'),
    thresholds = cap('OPS103'),
    category = cap('OPS094'),
    costing = can(() => access(c, 'OPS101', tenantTarget(c), 'read'));
  const membersWithCrews = await activeTimeMembers(db, c);
  const members = visibleTimeMembers(c, membersWithCrews, prepare || rates);
  const jobs = [];
  for (const row of await workJobRows(db,c,null)) {
    try {
      const r = workJobScope(c,row);
      jobs.push({
        id: r.row.id,
        title: r.row.title,
        jobType: r.row.job_type, kind:r.row.kind,
        memberIds: r.row.active_workers,
        canCost: can(() => access(r.ctx, 'OPS101', r.target, 'read')),
      });
    } catch (e) {
      if (!(e instanceof WorkError)) throw e;
    }
  }
  const periods = prepare
    ? (
        await db.query(
          "SELECT id,to_char(starts_on,'YYYY-MM-DD') start,to_char(ends_on,'YYYY-MM-DD') AS end,cadence,status FROM pay_periods WHERE tenant_id=$1 ORDER BY starts_on DESC",
          [t]
        )
      ).rows
    : [];
  const categories = (
    await db.query(
      'SELECT id,code,label,enabled,is_payable AS payable FROM time_categories WHERE tenant_id=$1 ORDER BY label',
      [t]
    )
  ).rows;
  const own = await memberTarget(db, c, c.actor.memberId),
    canExpense = can(() =>
      access(own.ctx, 'OPS096', own.target, 'write', undefined, {
        transition: { expected: 'available', current: 'available', permitted: true },
      })
    );
  const expenses = canExpense
    ? (
        await db.query(
          'SELECT id,name FROM expense_categories WHERE tenant_id=$1 AND retired_at IS NULL ORDER BY name',
          [t]
        )
      ).rows
    : [];
  const reviewContext = {
    ...c,
    policy: {
      ...c.policy,
      evidence: {
        ...c.policy.evidence,
        transition: { expected: 'available', current: 'available', permitted: true },
      },
    },
  };
  const reviewableWorkers = membersWithCrews
    .filter((m) => canReviewExpense(memberScope(reviewContext, m.id, m.id, m.crews, m.actor_crews)))
    .map((m) => m.id);
  const approvals = (
    await db.query(
      `SELECT e.id,e.title,e.amount_minor AS "amountMinor",e.expense_on AS "expenseOn" FROM expenses e
     WHERE tenant_id=$1 AND e.approved_at IS NULL AND e.reimbursable AND $2::boolean
     UNION ALL SELECT id,expense_submission->>'title',(expense_submission->>'amountMinor')::bigint,
       (expense_submission->>'expenseOn')::date FROM workforce_commands WHERE tenant_id=$1
       AND expense_review_state='pending' AND (expense_submission->>'workerId')::uuid=ANY($3::uuid[])
     ORDER BY "expenseOn",id`,
      [t, cap('OPS099'), reviewableWorkers],
    )
  ).rows;
  const qbo =
    prepare && ['owner', 'admin'].includes(String(c.policy.principal.role))
      ? (
          await db.query(
            "SELECT id,account_ref AS account FROM accounting_connections WHERE tenant_id=$1 AND provider='qbo' AND active AND payroll_enabled",
            [t]
          )
        ).rows
      : [];
  const tips = cap('OPS087')
    ? (
        await db.query(
          `SELECT p.id,p.tip_minor AS "amountMinor",to_char(p.received_at AT TIME ZONE a.timezone,'YYYY-MM-DD') AS date,link.job_id AS "jobId" FROM payments p JOIN tenants a ON a.id=p.tenant_id
 JOIN LATERAL(SELECT at.job_id FROM payment_attempts at WHERE (at.tenant_id,at.id)=(p.tenant_id,p.attempt_id) AND at.job_id IS NOT NULL
 UNION SELECT s.job_id FROM payment_allocations x JOIN invoice_sources s ON(s.tenant_id,s.invoice_id)=(x.tenant_id,x.invoice_id) WHERE (x.tenant_id,x.payment_id)=(p.tenant_id,p.id)) link ON true
 WHERE p.tenant_id=$1 AND p.tip_minor>0 AND link.job_id=ANY($2::uuid[]) AND NOT EXISTS(SELECT FROM payroll_extras e WHERE e.tenant_id=p.tenant_id AND e.kind='invoice_tip' AND e.source_id=p.id) ORDER BY date,p.id`,
          [t, jobs.map((j) => j.id)]
        )
      ).rows
    : [];
  const visits = (
    await db.query(
      `SELECT v.id,s.title FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) WHERE v.tenant_id=$1 AND v.job_id=ANY($3::uuid[]) AND s.state='open' AND (EXISTS(SELECT FROM schedule_assignments a WHERE(a.tenant_id,a.schedule_item_id,a.member_id)=(v.tenant_id,v.schedule_item_id,$2) AND a.source_crew_id IS NULL) OR EXISTS(SELECT FROM schedule_crews sc JOIN fsm.current_crew_memberships cm USING(tenant_id,crew_id) WHERE(sc.tenant_id,sc.schedule_item_id,cm.member_id)=(v.tenant_id,v.schedule_item_id,$2))) ORDER BY s.local_day,s.starts_at LIMIT 250`,
      [t, c.actor.memberId, jobs.map((j) => j.id)]
    )
  ).rows;
  const reminders = (
    await db.query(
      "SELECT id,subject,body FROM workforce_notifications WHERE tenant_id=$1 AND member_id=$2 AND kind='break_end' AND due_at<=now() AND acknowledged_at IS NULL",
      [t, c.actor.memberId]
    )
  ).rows;
  const canLocation = cap('OPS090');
  const loc = canLocation
    ? ((
        await db.query(
          'SELECT location_timer_mode mode,geofence_radius_m AS "radiusM" FROM field_settings WHERE tenant_id=$1',
          [t]
        )
      ).rows[0] ?? { mode: 'off', radiusM: 100 })
    : null;
  const self = own;
  const currentTimer = can(() => access(self.ctx, 'OPS082', self.target, 'read', 'workforceTime'))
    ? ((
        await db.query(
          `SELECT e.id,v.id AS "visitId",(SELECT a.id FROM assessments a WHERE(a.tenant_id,a.schedule_item_id)=(e.tenant_id,e.schedule_item_id)) AS "assessmentId",e.label_snapshot AS category,
       (SELECT due_at FROM workforce_notifications n WHERE n.tenant_id=e.tenant_id AND n.member_id=e.member_id
       AND n.source_id=e.id AND n.kind='break_end' AND n.acknowledged_at IS NULL LIMIT 1) AS "breakDueAt",
       e.is_payable AS payable,e.started_at AS "startedAt",e.ended_at AS "endedAt"
       FROM time_entries e LEFT JOIN visits v ON (v.tenant_id,v.schedule_item_id)=(e.tenant_id,e.schedule_item_id)
       WHERE e.tenant_id=$1 AND e.member_id=$2 AND e.ended_at IS NULL ORDER BY e.started_at DESC LIMIT 1`,
          [t, c.actor.memberId]
        )
      ).rows[0] ?? null)
    : null;
  const lock = await db.query(
    'SELECT fsm.payroll_time_locked($1,now(),NULL) AS locked',
    [t]
  );
  const canClockWrite =
    !lock.rows[0].locked &&
    can(() =>
      access(self.ctx, 'OPS083', self.target, 'write', undefined, {
        transition: { expected: 'start', current: 'start', permitted: true }
      })
    );
  const canStartBreak =
    canClockWrite &&
    !currentTimer &&
    can(() => authorizeActivityCategory(self, 'break', categories.find((row) => row.code === 'break')?.enabled ?? true));
  const crewSetting =
    category && ['owner', 'admin'].includes(c.policy.principal.role ?? '')
      ? ((await db.query('SELECT crew_clock_enabled FROM field_settings WHERE tenant_id=$1', [t])).rows[0]
          ?.crew_clock_enabled ?? true)
      : null;
  return {
    ...cfg,
    locationConfig: loc,
    crewClockEnabled: crewSetting,
    canClockWrite,
    canStartBreak,
    currentTimer,
    viewerId: c.actor.memberId,
    members,
    jobs,
    periods,
    categories,
    expenses,
    approvals,
    qbo,
    reminders,
    tips,
    visits,
    canExpense,
    canExpenseCategory: cap('OPS097'),
    canSetOvertime: cap('OPS095'),
    canPrepare: prepare,
    canSetRates: rates,
    canSetThresholds: thresholds,
    canCost: costing || jobs.some((j) => j.canCost),
    canConfigureCategories: category,
    canApprove: cap('OPS085'),
    canConfirm: cap('OPS088')
  };
}
export const workforceResolvers = {
  Query: {
    workCrewClockChoices: (_: unknown, a: { deviceId: string; visitId?: string }, ctx: ApiContext) =>
      run(ctx, false, (db, c) => crewClockChoices(db, c, a.deviceId, a.visitId)),
    workLocationSettings: (_: unknown, a: { deviceId: string }, ctx: ApiContext) =>
      run(ctx, false, (db, c) => locationSettings(db, c, a.deviceId)),
    workActionWaypoints: (_: unknown, a: { memberId: string; start: string; end: string }, ctx: ApiContext) =>
      run(ctx, false, (db, c) => locationWaypoints(db, c, a.memberId, a.start, a.end)),
    workPhoneClockOptions: (_:unknown,a:{day:string},ctx:ApiContext) => run(ctx,false,(db,c)=>phoneClockOptions(db,c,a.day)),
    workforceHome: (_: unknown, __: unknown, ctx: ApiContext) => run(ctx, false, home),
    workforceWeek: (_: unknown, a: { start: string }, ctx: ApiContext) =>
      run(ctx, false, (db, c) => weeklyTime(db, c, a.start)),
    workforceTime: (_: unknown, a: { memberId: string; start: string; end: string }, ctx: ApiContext) =>
      run(ctx, false, (db, c) => listWorkTime(db, c, a.memberId, a.start, a.end)),
    workforcePayroll: (_: unknown, a: { periodId: string }, ctx: ApiContext) =>
      run(ctx, false, (db, c) => payrollSummary(db, c, a.periodId)),
    workforceJobMargin: (_: unknown, a: { jobId: string; asOf: string }, ctx: ApiContext) =>
      run(ctx, false, (db, c) => jobMargin(db, c, a))
  },
  Mutation: {
    workCrewClock: write(crewClock),
    configureWorkCrewClock: write(configureCrewControl),
    configureWorkLocation: write(configureLocation),
    setWorkLocationPermission: write(locationPermission),
    recordWorkLocation: write(recordLocation),
    workTimer: write(workTimer),
    saveManualTime: write(saveManualTime),
    deleteManualTime: write(deleteManualTime),
    setWorkforceLaborRate: write(setLaborRate),
    configureWorkCategory: write(configureCategory),
    createWorkPayPeriod: write(createPeriod),
    approveWorkTime: write(approveEntries),
    setWorkOvertimeRule: write(setOvertimeRule),
    allocateWorkTip: write(allocateTip),
    prepareWorkPayPeriod: write(preparePeriod),
    confirmWorkPayrollPaid: write(confirmPaid),
    saveExpenseCategory: write(expenseCategory),
    recordJobExpense: write(logExpense),
    approveJobExpense: write(reviewExpense),
    setWorkProfitThreshold: write(setThreshold),
    runWorkProfitDigest: write(digestProfit),
    exportWorkPayrollToQbo: write(exportQboPayroll)
  }
};
