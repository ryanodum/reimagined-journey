import { randomUUID as uuid } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { drainExpenseOcr } from '../../services/worker/src/expense-ocr.ts';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { deliverProfitMail, runScheduledDigest } from '../../packages/domains/src/workforce-costs.ts';
import { drainQboPayroll } from '../../packages/domains/src/workforce-qbo.ts';

test('E2E-07 | Frozen labor, trailing job margins, overtime and irreversible payroll confirmation', async () => {
  const required = (key: string) => {
    assert(process.env[key]);
    return process.env[key];
  };
  const admin = new Pool({ connectionString: required('FSM_TEST_DATABASE_URL') }),
    worker = new Pool({
      connectionString: required('FSM_TEST_DATABASE_URL'),
      options: '-c role=fsm_worker_runtime',
    }),
    app = new Pool({ connectionString: required('FSM_DATABASE_URL') }),
    identity = new Pool({ connectionString: required('FSM_IDENTITY_DATABASE_URL') });
  const t = uuid(),
    owner = uuid(),
    alice = uuid(),
    ben = uuid(),
    client = uuid(),
    property = uuid(),
    one = uuid(),
    rec = uuid(),
    conn = uuid(),
    tip = uuid(),
    visit = uuid();
  const password = uuid() + uuid(),
    email = 'owner-' + t + '@example.test',
    sql = (q: string, args: unknown[]) => admin.query(q, args);
  const workerAction = async (fn: typeof drainQboPayroll) => {
    const dbc = await worker.connect();
    try {
      await dbc.query('BEGIN');
      await dbc.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
      const done = await fn(dbc, t);
      await dbc.query('COMMIT');
      return done;
    } finally {
      await dbc.query('ROLLBACK');
      dbc.release();
    }
  };
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await sql(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Brookline Services','US','USD','UTC')",
      [t]
    );
    const hash = await hashPassword(password);
    for (const [id, name, role, mail] of [
      [owner, 'Operator', 'owner', email],
      [alice, 'Alice Taylor', 'field_crew', 'alice-' + t + '@example.test'],
      [ben, 'Ben Jordan', 'field_crew', 'ben-' + t + '@example.test'],
    ]) {
      const ident = uuid();
      await sql('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [ident, mail, hash]);
      await sql(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,$4,$5,'active',now())",
        [t, id, ident, name, role]
      );
    }
    await sql(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),59900)",
      [t]
    );
    await sql("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Client','person')", [
      t,
      client,
    ]);
    await sql(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'10 Oak Street','Boston','US')",
      [t, property, client]
    );
    await sql(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,job_type,title,status,currency) VALUES($1,$2,$4,$5,1,'one_off','install','Installation','active','USD'),($1,$3,$4,$5,2,'recurring','maintenance','Annual maintenance','active','USD')",
      [t, one, rec, client, property]
    );
    await sql(
      "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,0,'Installation',1,100000,20000)",
      [t, one]
    );
    const slot = uuid(),
      otherSlot = uuid(),
      otherVisit = uuid();
    await sql(
      "INSERT INTO schedule_items(tenant_id,id,kind,title,duration_minutes,tzid,state) VALUES($1,$2,'visit','Installation',240,'UTC','open'),($1,$3,'visit','Maintenance',60,'UTC','completed')",
      [t, slot, otherSlot]
    );
    await sql(
      'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,1),($1,$5,$6,$7,NULL)',
      [t, visit, one, slot, otherVisit, rec, otherSlot]
    );
    await sql(
      "INSERT INTO job_visit_earnings(tenant_id,visit_id,job_id,completed_at,currency,revenue_minor,line_cost_minor) VALUES($1,$2,$3,'2026-11-06T10:00Z','USD',30000,0)",
      [t, otherVisit, rec]
    );
    await sql(
      'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3),($1,$2,$4)',
      [t, slot, alice, ben]
    );
    await sql(
      "INSERT INTO accounting_connections(tenant_id,id,provider,account_ref,credential_ref,country,profile,sync_on,payroll_enabled) VALUES($1,$2,'qbo',$3,'simulator:qbo-payroll','US','current','creation',true)",
      [t, conn, 'test-' + conn]
    );
    await sql(
      "INSERT INTO accounting_mappings(tenant_id,connection_id,entity_type,local_id,external_id,verified_employee_name) VALUES($1,$2,'employee',$3,'001','Alice Taylor'),($1,$2,'employee',$4,'002','Ben Jordan')",
      [t, conn, alice, ben]
    );
    const gateway = uuid(),
      attempt = uuid(),
      cash = uuid(),
      payable = uuid(),
      je = uuid();
    await sql(
      "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:wallet','acct_tip',true)",
      [t, gateway]
    );
    await sql(
      "INSERT INTO payment_attempts(tenant_id,id,client_id,job_id,gateway_id,currency,principal_minor,tip_minor,channel,state,idempotency_key) VALUES($1,$2,$3,$4,$5,'USD',5000,1000,'card','succeeded',$6)",
      [t, attempt, client, one, gateway, uuid()]
    );
    await sql(
      "INSERT INTO chart_accounts(tenant_id,id,code,name,kind) VALUES($1,$2,'TIP-CASH','Tip cash','asset'),($1,$3,'TIP-PAY','Tips payable','liability')",
      [t, cash, payable]
    );
    const tx = await admin.connect();
    try {
      await tx.query('BEGIN');
      await tx.query(
        "INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo) VALUES($1,$2,'payment:tip','payment.received',$3,'2026-11-06','USD','Received tipped payment')",
        [t, je, uuid()]
      );
      await tx.query(
        'INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,debit_minor,credit_minor) VALUES($1,$2,1,$3,6000,0),($1,$2,2,$4,0,6000)',
        [t, je, cash, payable]
      );
      await tx.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [t, je]);
      await tx.query(
        "INSERT INTO payments(tenant_id,id,client_id,attempt_id,currency,principal_minor,tip_minor,method,posted_entry_id,received_at) VALUES($1,$2,$3,$4,'USD',5000,1000,'card',$5,'2026-11-06T12:00:00Z')",
        [t, tip, client, attempt, je]
      );
      await tx.query('COMMIT');
    } finally {
      await tx.query('ROLLBACK');
      tx.release();
    }
    server = await buildServer({ appPool: app, identityPool: identity });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const req = (path: string, data: unknown, bearer = '') =>
      fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer },
        body: JSON.stringify(data),
      });
    const login = await req('/v1/session/login', { email, password, tenantId: t });
    assert.equal(login.status, 200);
    let token = (await login.json()).accessToken as string;
    const graph = async (q: string, v: Record<string, unknown> = {}, error?: RegExp) => {
      const res = await req('/api/graphql/2026-11-01', { query: q, variables: v }, token);
      const json = await res.json();
      if (error) {
        assert.match(JSON.stringify(json.errors ?? []), error, json.errors?.[0]?.message);
        return null;
      }
      assert.equal(json.errors, undefined, JSON.stringify(json.errors));
      return json.data;
    };
    const cmd = async (
      name: string,
      type: string,
      input: Record<string, unknown>,
      fields = '',
      error?: RegExp
    ) => {
      const data = await graph(
        'mutation($i:' + type + '!){' + name + '(input:$i)' + (fields ? ' {' + fields + '}' : '') + '}',
        { i: { commandId: uuid(), ...input } },
        error
      );
      return data?.[name];
    };
    const home = (await graph('{workforceHome}')).workforceHome;
    assert(home.canPrepare);
    assert(home.canCost);
    const setRate = (d: string, hourlyMinor: string) =>
      cmd('setWorkforceLaborRate', 'WorkRateInput', {
        memberId: alice,
        effectiveAt: d + 'T00:00:00Z',
        hourlyMinor,
      });
    await setRate('2026-11-01', '3000');
    const stamp = (d: number, h: string) => '2026-11-' + String(d).padStart(2, '0') + 'T' + h + ':00Z';
    const entry = (m: string, d: number, start: string, end: string, c = 'general', jobId?: string) =>
      cmd(
        'saveManualTime',
        'WorkManualInput',
        {
          memberId: m,
          startedAt: stamp(d, start),
          endedAt: stamp(d, end),
          category: c,
          jobId,
          note: 'Shift ' + d,
        },
        'id version'
      );
    const entries = [];
    const stopped = await entry(alice, 2, '08:00', '12:00', 'general', one);
    entries.push(stopped.id);
    await setRate('2026-11-03', '4000');
    const category = (
      await cmd('saveExpenseCategory', 'WorkExpenseCategory', { code: 'travel', name: 'Field purchases' })
    ).id;
    const expense = (
      jobId: string,
      amountMinor: string,
      expenseOn: string,
      receiptReference: string,
      reimbursable = false,
      error?: RegExp
    ) =>
      cmd(
        'recordJobExpense',
        'WorkExpenseInput',
        {
          jobId,
          workerId: alice,
          categoryId: category,
          title: 'Supplies',
          amountMinor,
          expenseOn,
          receiptReference,
          reimbursable,
        },
        '',
        error
      );
    const reimb = await expense(one, '8000', '2026-11-02', 'R-001', true);
    await expense(rec, '7500', '2026-11-06', 'R-002');
    await expense(rec, '5000', '2026-10-08', 'R-003');
    const limit = (scope: string, marginBps: number | null, key = {}) =>
      cmd('setWorkProfitThreshold', 'WorkThresholdInput', { scope, marginBps, ...key });
    await limit('account', 7000);
    await limit('job_type', 6500, { jobType: 'install' });
    await limit('job', 5500, { jobId: one });
    const margin = async (job: string) =>
      (
        await graph(
          'query($id:ID!){workforceJobMargin(jobId:$id,asOf:"2026-11-08"){profitMinor laborMinor materialMinor revenueMinor expensesMinor marginBps thresholdBps below}}',
          { id: job }
        )
      ).workforceJobMargin;
    assert.deepEqual(await margin(one), {
      profitMinor: '60000',
      laborMinor: '12000',
      materialMinor: '20000',
      revenueMinor: '100000',
      expensesMinor: '8000',
      marginBps: 6000,
      thresholdBps: 5500,
      below: false,
    });
    const rolling = await margin(rec);
    assert.equal(rolling.profitMinor, '22500');
    assert.equal(rolling.expensesMinor, '7500');
    const digest = () => cmd('runWorkProfitDigest', 'WorkDigestInput', { asOf: '2026-11-08' });
    assert.deepEqual((await digest()).jobIds, []);
    await limit('job', null, { jobId: one });
    assert.equal((await margin(one)).thresholdBps, 6500);
    assert.deepEqual((await digest()).jobIds, [one]);
    await limit('job_type', null, { jobType: 'install' });
    assert.equal((await margin(one)).thresholdBps, 7000);
    const flags=(await graph('query($id:ID!){jobProfitFlag(jobId:$id){id marginBps thresholdBps} calendar:staffWorkspaceHome{day} staffWorkspaceHome{...Flags} runBuiltInReport(input:{dataset:"one-off-jobs",columns:["jobId","belowThreshold"]})} fragment Flags on WorkspaceToday {alerts:profitFlags{id}}',{id:one}));
    assert.equal(flags.jobProfitFlag.id,one);
    assert.equal(flags.jobProfitFlag.thresholdBps,7000);
    assert(flags.staffWorkspaceHome.alerts.some((f:{id:string})=>f.id===one));
    assert(flags.runBuiltInReport.rows.some((r:{jobId:string;belowThreshold:boolean})=>r.jobId===one && r.belowThreshold));
    assert((await graph('query($id:ID!){recordHistory(type:"job",id:$id){eventType}}',{id:one})).recordHistory.some((row:{eventType:string})=>row.eventType==='job.below_margin'));
    assert.deepEqual((await digest()).jobIds, [one]);
    assert(await workerAction(deliverProfitMail));
    assert(!(await workerAction(deliverProfitMail)));
    assert.equal(
      (await sql('SELECT count(*)::int n FROM workforce_mailbox WHERE tenant_id=$1', [t])).rows[0].n,
      1
    );
    const p = await cmd(
      'createWorkPayPeriod',
      'WorkPeriodInput',
      { start: '2026-11-02', cadence: 'weekly' },
      'id end status'
    );
    assert.equal(p.end, '2026-11-08');
    await cmd('setWorkOvertimeRule', 'WorkOvertimeInput', {
      effectiveOn: '2026-11-02',
      weekStart: 1,
      dailyMinutes: 480,
      doubleMinutes: 720,
      weeklyMinutes: 2400,
      seventhDay: true,
      seventhDoubleMinutes: 480,
    });
    for (const d of [2, 3, 4, 5]) entries.push((await entry(ben, d, '08:00', '16:00')).id);
    for (const [a, b, c] of [
      ['08:00', '12:00', 'driving'],
      ['12:00', '12:30', 'break'],
      ['12:30', '21:30', 'office'],
    ])
      entries.push((await entry(ben, 6, a, b, c)).id);
    const allocation = await cmd('allocateWorkTip', 'WorkTipInput', {
      jobId: one,
      paymentId: tip,
      memberIds: [ben, alice],
      earnedOn: '2026-11-06',
    });
    assert.equal(allocation.totalMinor, '1000');
    await cmd('prepareWorkPayPeriod', 'WorkPeriodAction', { periodId: p.id }, '', /approve/i);
    await cmd('approveWorkTime', 'WorkApproval', { entryIds: entries });
    await cmd('approveJobExpense', 'WorkExpenseApproval', { expenseId: reimb.id });
    const prepared = await cmd('prepareWorkPayPeriod', 'WorkPeriodAction', { periodId: p.id });
    assert.equal(prepared.status, 'approved');
    const b = prepared.time.find((x: { memberId: string }) => x.memberId === ben);
    assert.deepEqual(
      [b.regularSeconds, b.overtimeSeconds, b.doubleSeconds, b.breakSeconds],
      [40 * 3600, 4 * 3600, 3600, 1800]
    );
    const extras: Record<string, unknown>[] = prepared.extras;
    assert.deepEqual(
      extras.filter((e) => e.kind === 'invoice_tip').map((e) => e.amountMinor),
      ['500', '500']
    );
    assert.equal(extras.find((e) => e.kind === 'expense_reimbursement')?.amountMinor, '8000');
    const exportId = uuid(),
      x = { periodId: p.id, connectionId: conn };
    const exported = await cmd('exportWorkPayrollToQbo', 'WorkQboExport', { ...x, commandId: exportId });
    assert.equal(exported.queued, 7);
    while (await workerAction(drainQboPayroll)) {}
    const records = (await sql('SELECT payload FROM qbo_payroll_simulator WHERE tenant_id=$1', [t])).rows;
    assert.equal(records.length, 7);
    for (const r of records) {
      assert.equal(r.payload.request.TxnDate, r.payload.date);
      assert.equal(r.payload.request.EmployeeRef.value, r.payload.employee);
      assert.equal(r.payload.request.Hours * 60 + r.payload.request.Minutes, r.payload.seconds / 60);
      assert.equal(r.payload.request.Description, r.payload.note);
    }
    assert.equal(
      records.reduce((sum, r) => sum + r.payload.seconds, 0),
      49 * 3600
    );
    const paid = await cmd('confirmWorkPayrollPaid', 'WorkPayConfirmation', { periodId: p.id, confirm: true });
    assert.equal(paid.status, 'paid');
    assert.deepEqual(
      await cmd('exportWorkPayrollToQbo', 'WorkQboExport', { ...x, commandId: exportId }),
      exported
    );
    assert.equal((await cmd('exportWorkPayrollToQbo', 'WorkQboExport', x)).queued, 0);
    assert.equal(await workerAction(drainQboPayroll), false);
    await cmd(
      'saveManualTime',
      'WorkManualInput',
      {
        memberId: alice,
        entryId: stopped.id,
        expectedVersion: stopped.version,
        startedAt: stamp(2, '08:00'),
        endedAt: stamp(2, '13:00'),
      },
      'id',
      /locked|changed/i
    );
    await expense(one, '8000', '2026-11-02', 'R-001', true, /already recorded/i);
    assert.equal(
      (
        await sql(
          "SELECT count(*)::int n FROM payroll_extras WHERE tenant_id=$1 AND kind='expense_reimbursement'",
          [t]
        )
      ).rows[0].n,
      1
    );
    assert.equal((await sql('SELECT count(*)::int n FROM payments WHERE tenant_id=$1', [t])).rows[0].n, 1);
    assert.equal(
      (
        await sql(
          "SELECT count(*)::int n FROM profit_alerts WHERE tenant_id=$1 AND job_id=$2 AND as_of='2026-11-08'",
          [t, one]
        )
      ).rows[0].n,
      1
    );

    // The scheduled worker uses the tenant's local day and rechecks each recipient immediately before delivery.
    const scheduled = (instant: string) =>
      workerAction((db, t) => runScheduledDigest(db, t, new Date(instant)));
    assert.equal(await scheduled('2026-11-09T17:59:59Z'), false);
    assert.equal(await scheduled('2026-11-09T18:00:00Z'), true);
    assert.equal(await scheduled('2026-11-09T18:05:00Z'), false);
    await sql(
      "INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'pricing','read',NULL,'deny',$2)",
      [t, owner]
    );
    assert(await workerAction(deliverProfitMail));
    assert.equal(
      (await sql('SELECT count(*)::int n FROM workforce_mailbox WHERE tenant_id=$1', [t])).rows[0].n,
      1
    );
    await sql(
      "DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='pricing' AND action='read'",
      [t, owner]
    );
    // Weekly rollover prepares the next period. Six short ordinary days make the seventh eligible for overtime,
    // independently of weekly overtime, including double time after the eighth hour.
    const next = (await graph('{workforceHome}')).workforceHome.periods.find(
      (p: { start: string }) => p.start === '2026-11-09'
    );
    assert(next && next.status === 'open');
    const week = [];
    for (const d of [9, 10, 11, 12, 13, 14]) week.push((await entry(ben, d, '08:00', '09:00')).id);
    week.push((await entry(ben, 15, '08:00', '17:00')).id);
    const queryWeek = async (start: string) => (await graph('query($start:String!){workforceWeek(start:$start)}', { start })).workforceWeek as {
      members: { id: string }[];
      days: { memberId: string; day: string; seconds: number; unapproved: number }[];
    };
    const displayed = await queryWeek('2026-11-09');
    const bensWeek = displayed.days.filter((row) => row.memberId === ben);
    assert.equal(bensWeek.length, 7);
    assert.equal(bensWeek.reduce((seconds, row) => seconds + row.seconds, 0), 15 * 3600);
    assert.equal(bensWeek.reduce((count, row) => count + row.unapproved, 0), 7);
    const prior = await queryWeek('2026-11-02');
    assert.equal(prior.days.filter((row) => row.memberId === ben).reduce((seconds, row) => seconds + row.seconds, 0), 45 * 3600);
    const preview = (await graph('query($p:ID!){workforcePayroll(periodId:$p)}', { p: next.id }))
      .workforcePayroll.time[0];
    assert.deepEqual(
      [preview.regularSeconds, preview.overtimeSeconds, preview.doubleSeconds],
      [6 * 3600, 8 * 3600, 3600]
    );
    await cmd('approveWorkTime', 'WorkApproval', { entryIds: week });
    const confirmed = await cmd('prepareWorkPayPeriod', 'WorkPeriodAction', { periodId: next.id });
    assert.equal(confirmed.time[0].doubleSeconds, 3600);
    // Genuine online geofence crossings use PostGIS and fresh device consent. Field actors may see only their own points.
    const dev = uuid(),
      ownerToken = token;
    await sql(
      "INSERT INTO field_devices(tenant_id,id,member_id,install_key,platform) VALUES($1,$2,$3,$4,'ios')",
      [t, dev, alice, uuid()]
    );
    await sql(
      'UPDATE properties SET location=ST_SetSRID(ST_MakePoint(-71.05,42.36),4326)::geography WHERE tenant_id=$1 AND id=$2',
      [t, property]
    );
    await sql(
      "UPDATE schedule_items SET local_day=(now() AT TIME ZONE 'UTC')::date,starts_at=date_trunc('day',now())+interval '9 hours',ends_at=date_trunc('day',now())+interval '13 hours' WHERE tenant_id=$1 AND id=$2",
      [t, slot]
    );
    const technician = await req('/v1/session/login', {
      email: 'alice-' + t + '@example.test',
      password,
      tenantId: t,
    });
    assert.equal(technician.status, 200);
    const fieldToken = (await technician.json()).accessToken;
    const mode = (mode: string) => cmd('configureWorkLocation', 'WorkLocationConfig', { mode, radiusM: 100 });
    await mode('remind');
    token = fieldToken;
    const ownWeek = await queryWeek('2026-11-02');
    assert.deepEqual(ownWeek.members.map((m) => m.id), [alice]);
    assert(ownWeek.days.length && ownWeek.days.every((row) => row.memberId === alice));
    const geo = (kind: string, n: number, cmdId = uuid(), sourceId?: string, error?: RegExp) =>
      cmd(
        'recordWorkLocation',
        'WorkLocationEvent',
        {
          commandId: cmdId,
          deviceId: dev,
          visitId: visit,
          kind,
          observedAt: new Date(n).toISOString(),
          latitude: kind === 'geofence_exit' ? 42.39 : 42.36,
          longitude: -71.05,
          accuracyM: 6,
          sourceId,
        },
        '',
        error
      );
    await geo('geofence_enter', Date.now(), uuid(), undefined, /unavailable/i);
    await cmd('setWorkLocationPermission', 'WorkPermissionInput', { deviceId: dev, consent: 'background' });
    const settings = async () =>
      (await graph('query($d:ID!){workLocationSettings(deviceId:$d)}', { d: dev })).workLocationSettings;
    assert((await settings()).regions.some((v: { visitId: string }) => v.visitId === visit));
    const first = Date.now();
    assert.equal((await geo('geofence_enter', first)).outcome, 'reminder');
    assert.equal((await geo('geofence_exit', first + 1000)).outcome, 'reminder');
    token = ownerToken;
    await mode('automatic');
    token = fieldToken;
    const observed = Math.max(Date.now(), first + 2000),
      key = uuid(),
      started = await geo('geofence_enter', observed, key);
    assert.equal(started.outcome, 'started');
    assert.deepEqual(await geo('geofence_enter', observed, key), started);
    assert.equal((await geo('geofence_enter', observed + 1000)).outcome, 'ignored');
    assert.equal((await geo('visit_start', observed + 1500, uuid(), started.timerId)).outcome, 'recorded');
    assert.equal((await geo('visit_start', observed + 1600, uuid(), started.timerId)).outcome, 'ignored');
    assert.equal((await geo('geofence_exit', observed + 5000)).outcome, 'stopped');
    assert.equal((await geo('clock_out', observed + 5100, uuid(), started.timerId)).outcome, 'recorded');
    await geo('movement', observed, uuid(), undefined, /supported field action/);
    const local = (await sql("SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD') d", [])).rows[0].d;
    const pinQuery = 'query($m:ID!,$d:String!){workActionWaypoints(memberId:$m,start:$d,end:$d)}';
    const pins = (await graph(pinQuery, { m: alice, d: local })).workActionWaypoints;
    assert.equal(pins.filter((p: { kind: string }) => p.kind === 'visit_start').length, 1);
    await graph(pinQuery, { m: ben, d: local }, /unavailable/);
    await cmd('setWorkLocationPermission', 'WorkPermissionInput', { deviceId: dev, consent: 'none' });
    assert.deepEqual((await settings()).regions, []);
    await geo('geofence_enter', observed + 6000, uuid(), undefined, /unavailable/);

    token = ownerToken;
    const adminDevice = uuid();
    await sql(
      "INSERT INTO field_devices(tenant_id,id,member_id,install_key,platform) VALUES($1,$2,$3,$4,'android')",
      [t, adminDevice, owner, uuid()]
    );
    // General crew clock uses any selected workers. Stopping one worker leaves the other timer running.
    const crew = (action: string, members: string[], error?: RegExp) =>
      cmd(
        'workCrewClock',
        'WorkCrewClockInput',
        { deviceId: adminDevice, memberIds: members, action },
        '',
        error
      );
    const choices = async () =>
      (await graph('query($d:ID!){workCrewClockChoices(deviceId:$d)}', { d: adminDevice }))
        .workCrewClockChoices;
    assert.equal((await choices()).members.length, 3);
    // The prior automatic timer was set a few seconds ahead to test the device's bounded clock skew.
    // Put the independent crew shift after that deterministic instant without sleeping or editing the prior timer.
    const general = await crew('start', [owner, ben]);
    assert.equal(general.entries.length, 2);
    await crew('stop', [ben]);
    assert((await choices()).members.find((m: { id: string }) => m.id === owner).runningTimerId);
    await crew('stop', [owner]);
    await cmd('configureWorkCrewClock', 'CrewClockSetting', { enabled: false });
    await crew('start', [owner], /unavailable/);
    await cmd('configureWorkCrewClock', 'CrewClockSetting', { enabled: true });

    const custom = await cmd('configureWorkCategory', 'WorkCategoryInput', {
      label: 'Inventory',
      enabled: true,
    });
    const readHome = async () => (await graph('{workforceHome}')).workforceHome;
    const code = (await readHome()).categories.find((c: { id: string }) => c.id === custom.id).code;
    const owned = uuid();
    await cmd(
      'workTimer',
      'WorkTimerInput',
      { memberId: owner, timerId: owned, action: 'start', category: code, note: 'Parts sorted' },
      'id startedAt'
    );
    await cmd('workTimer', 'WorkTimerInput', { memberId: owner, timerId: owned, action: 'stop' }, 'id endedAt');
    await cmd('configureWorkCategory', 'WorkCategoryInput', {
      id: custom.id,
      label: 'Stockroom',
      enabled: false,
    });
    const personal = async () =>
      (
        await graph('query($m:ID!,$d:String!){workforceTime(memberId:$m,start:$d,end:$d)}', {
          m: owner,
          d: local,
        })
      ).workforceTime;
    assert.equal((await personal()).find((e: { id: string }) => e.id === owned).category, 'Inventory');
    const assessment = uuid(), assessmentSlot = uuid(), inquiry = uuid();
    await sql("INSERT INTO requests(tenant_id,id,client_id,property_id,origin,status,summary,submission_key) VALUES($1,$2,$3,$4,'staff','scheduled','Site survey',$2::uuid::text)",[t,inquiry,client,property]);
    await sql("INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,duration_minutes,tzid,state) VALUES($1,$2,'assessment','Site survey',$3,45,'UTC','open')",[t,assessmentSlot,local]);
    await sql("INSERT INTO assessments(tenant_id,id,request_id,schedule_item_id,assigned_to,status) VALUES($1,$2,$3,$4,$5,'scheduled')",[t,assessment,inquiry,assessmentSlot,owner]);
    await sql("INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES ($1,$2,$3)",[t,assessmentSlot,owner]);
    const phoneChoices = async () => (await graph('query($d:String!){workPhoneClockOptions(day:$d)}',{d:local})).workPhoneClockOptions;
    assert.deepEqual((await phoneChoices()).assessments,[{id:assessment,title:'Site survey'}]);
    assert.deepEqual((await phoneChoices()).activities.map((a:{code:string})=>a.code).sort(),['driving','office','supplies']);
    const surveyTimer = uuid();
    await cmd('workTimer','WorkTimerInput',{memberId:owner,timerId:surveyTimer,action:'start',assessmentId:assessment},'id');
    assert.equal((await graph('{workforceHome}')).workforceHome.currentTimer.assessmentId,assessment);
    token = fieldToken;
    assert.deepEqual((await phoneChoices()).assessments,[]);
    token = ownerToken;
    await sql("UPDATE assessments SET status='cancelled' WHERE tenant_id=$1 AND id=$2",[t,assessment]);
    assert.deepEqual((await phoneChoices()).assessments,[]);
    await cmd('workTimer','WorkTimerInput',{memberId:owner,timerId:surveyTimer,action:'stop',assessmentId:assessment},'id');
    const surveyEntry = (await personal()).find((row:{id:string})=>row.id===surveyTimer);
    assert.equal(surveyEntry.assessmentId,assessment);
    assert.equal(surveyEntry.jobId,null);
    assert.equal(surveyEntry.category,'Assessment');
    const breakHome = async () => (await graph('{workforceHome}')).workforceHome;
    assert.equal((await breakHome()).canStartBreak, true);
    const breakId = uuid();
    await cmd(
      'workTimer',
      'WorkTimerInput',
      { memberId: owner, timerId: breakId, action: 'start', category: 'break', breakMinutes: 30 },
      'id'
    );
    const due = (
      await sql(
        "SELECT due_at,acknowledged_at FROM workforce_notifications WHERE tenant_id=$1 AND kind='break_end' AND source_id=$2",
        [t, breakId]
      )
    ).rows[0];
    assert(due.due_at.getTime() > Date.now() + 29 * 60000);
    assert.equal(due.acknowledged_at, null);
    const onBreak = await breakHome();
    assert.equal(onBreak.canStartBreak, false);
    assert.equal(onBreak.currentTimer.id, breakId);
    assert.equal(onBreak.currentTimer.payable, false);
    assert.equal(Date.parse(onBreak.currentTimer.breakDueAt), due.due_at.getTime());
    await cmd('workTimer', 'WorkTimerInput', { memberId: owner, timerId: breakId, action: 'stop' }, 'id');
    assert.equal((await personal()).find((e: { id: string }) => e.id === breakId).payable, false);
    assert.equal((await breakHome()).currentTimer, null);
    token = fieldToken;
    await graph('query($d:ID!){workCrewClockChoices(deviceId:$d)}', { d: dev }, /unavailable/);
    token = ownerToken;
    const invoice = await graph('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{
      i:{commandId:uuid(),jobId:rec,clientId:client,propertyId:property,issuedOn:'2026-11-07',dueOn:'2026-11-30',currency:'USD',
      lines:[{description:'Completed November 6 maintenance visit',quantity:'1',unitPriceMinor:'30000',taxable:false}]},
    });
    const earlier=await margin(rec);
    const currentJob=(await graph('query($id:ID!){job(id:$id){version}}',{id:rec})).job;
    await graph('mutation($i:ConfigureBillingScheduleInput!){configureBillingSchedule(input:$i){id}}',{
      i:{requestId:uuid(),jobId:rec,expectedVersion:currentJob.version,billing:{mode:'periodic',fixedAmountMinor:'45000',frequency:'MONTHLY',tzid:'UTC',anchorDate:'2026-11-01'}},
    });
    const after=await margin(rec);
    assert.equal(invoice.issueFinancialInvoice.totalMinor,'30000');
    assert.equal(earlier.revenueMinor,'30000');
    assert.equal(after.revenueMinor,earlier.revenueMinor);
    assert.equal(after.profitMinor,earlier.profitMinor);
    await sql(
      "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount,quote_ref) VALUES($1,'bookkeeping',tstzrange(now(),NULL,'[)'),9900,'test-books')",
      [t],
    );
    await sql(
      "INSERT INTO purchase_orders(tenant_id,number,supplier_ref,job_id,currency,status,created_by) VALUES($1,'FIXTURE-PO','Alder',$2,'USD','sent',$3)",
      [t, one, owner],
    );
    const supplier = await readFile('tests/fixtures/expense-ocr/supplier.pdf');
    async function expenseRequest(path: string, data?: unknown) {
      const response = await fetch(base + '/v1/expenses/' + path, {
        method: data === undefined ? 'GET' : 'POST',
        headers: {
          authorization: 'Bearer ' + ownerToken,
          'content-type': data instanceof Uint8Array ? 'application/octet-stream' : 'application/json',
        },
        body:
          data === undefined
            ? undefined
            : data instanceof Uint8Array
              ? new Uint8Array(data)
              : JSON.stringify(data),
      });
      const json = await response.json();
      assert.ok(response.ok, JSON.stringify(json));
      return json;
    }
    const upload = await expenseRequest('uploads', {
      commandId: uuid(),
      channel: 'supplier_upload',
      mode: 'auto',
      files: [{ name: 'Supplier.pdf', mime: 'application/pdf', size: supplier.length }],
    });
    await expenseRequest('uploads/' + upload.batchId + '/files/1', supplier);
    const { documents } = await expenseRequest('uploads/' + upload.batchId + '/submit', {});
    assert.ok(await drainExpenseOcr(worker, t));
    const draft = (await expenseRequest('workspace')).drafts.find(
      (row: { id: string }) => row.id === documents[0],
    );
    assert.deepEqual(
      [draft.matchReason, draft.proposedJobId, draft.amountMinor],
      ['Purchase order', one, '10800'],
    );
    const posted = await expenseRequest('drafts/' + draft.id, {
      commandId: uuid(),
      action: 'approve',
      revision: draft.revision,
      title: 'Matched hardware',
      categoryId: category,
      amountMinor: draft.amountMinor,
    });
    assert.equal(
      (await sql('SELECT job_id FROM expenses WHERE tenant_id=$1 AND id=$2', [t, posted.expenseId])).rows[0]
        .job_id,
      one,
    );
    const item = uuid();
    await sql(
      "INSERT INTO catalog_items(tenant_id,id,name,kind,currency,unit_price_minor,unit_cost_minor) VALUES($1,$2,'Installation','service','USD',100000,20000)",
      [t, item],
    );
    await sql('UPDATE job_lines SET catalog_item_id=$3 WHERE tenant_id=$1 AND job_id=$2', [t, one, item]);
    for (const rule of [
      { mode: 'percent_gross_profit', rateBps: 1000 },
      { mode: 'spiff', flatAmountMinor: '75', appliesToCatalogItemId: item },
    ])
      await cmd(
        'saveCommissionRule',
        'CommissionRuleInput',
        { ...rule, name: rule.mode, appliesToMemberId: alice },
        'id',
      );
    const currentJobVersion = (await graph('query($id:ID!){job(id:$id){version}}', { id: one })).job.version;
    await graph('mutation($i:JobStatusInput!){setJobStatus(input:$i){id}}', {
      i: {
        jobId: one,
        requestId: uuid(),
        expectedVersion: currentJobVersion,
        status: 'closed',
        cancelOpenVisits: true,
      },
    });
    const earned = (
      await graph(
        '{listCommissionEntries{id ruleName memberId basisAmountMinor commissionAmountMinor calculationDetail earnedOn}}',
      )
    ).listCommissionEntries;
    assert.equal(earned.length, 2);
    const gross = earned.find((r: { ruleName: string }) => r.ruleName === 'percent_gross_profit');
    assert.equal(gross.memberId, alice);
    const costs = (
      await graph(
        'query($j:ID!,$d:String!){workforceJobMargin(jobId:$j,asOf:$d){laborMinor expensesMinor profitMinor}}',
        { j: one, d: gross.earnedOn },
      )
    ).workforceJobMargin;
    assert.equal(gross.calculationDetail.laborMinor, costs.laborMinor);
    assert.equal(gross.basisAmountMinor, costs.profitMinor);
    assert.ok(Number(costs.expensesMinor) >= 18800);
    assert.equal(gross.commissionAmountMinor, String(Math.round(Number(gross.basisAmountMinor) / 10)));
    assert.equal(
      earned.find((r: { ruleName: string }) => r.ruleName === 'spiff').commissionAmountMinor,
      '75',
    );
    for (const e of earned) await cmd('approveCommissionEntry', 'CommissionAction', { id: e.id }, 'id');
    const pay = await cmd(
      'createWorkPayPeriod',
      'WorkPeriodInput',
      { start: gross.earnedOn, end: gross.earnedOn, cadence: 'custom' },
      'id',
    );
    const currentEntries = await sql(
      "SELECT id FROM time_entries WHERE tenant_id=$1 AND (started_at AT TIME ZONE 'UTC')::date=$2 AND approved_at IS NULL",
      [t, gross.earnedOn],
    );
    if (currentEntries.rowCount)
      await cmd('approveWorkTime', 'WorkApproval', { entryIds: currentEntries.rows.map((row) => row.id) });
    await cmd('prepareWorkPayPeriod', 'WorkPeriodAction', { periodId: pay.id });
    await cmd('confirmWorkPayrollPaid', 'WorkPayConfirmation', { periodId: pay.id, confirm: true });
    const locked = await sql(
      'SELECT status,pay_period_id FROM commission_entries WHERE tenant_id=$1 AND job_id=$2',
      [t, one],
    );
    assert.ok(
      locked.rows.length === 2 &&
        locked.rows.every((row) => row.status === 'paid' && row.pay_period_id === pay.id),
    );
    await assert.rejects(
      sql('UPDATE commission_entries SET commission_amount_minor=0 WHERE tenant_id=$1 AND job_id=$2', [
        t,
        one,
      ]),
      /confirmed/i,
    );
  } finally {
    await server?.close();
    await Promise.all([admin.end(), worker.end(), app.end(), identity.end()]);
  }
});
