import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import type { FieldSnapshot } from '../../packages/contracts/src/field-offline.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';

test('Workforce state at payroll and dispatch boundaries', async (t) => {
  assert(
    process.env.FSM_TEST_DATABASE_URL && process.env.FSM_DATABASE_URL && process.env.FSM_IDENTITY_DATABASE_URL
  );
  const fixtures = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const app = await buildServer({ appPool, identityPool });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await Promise.all([fixtures.end(), appPool.end(), identityPool.end()]);
  });
  const tenant = randomUUID(),
    password = randomUUID(),
    hash = await hashPassword(password);
  await fixtures.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Night Shift','US','USD','UTC')",
    [tenant]
  );
  await fixtures.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),49900)",
    [tenant]
  );
  async function post(route: string, body: unknown, token?: string) {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        connection: 'close',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, 200, JSON.stringify(result));
    return result;
  }
  async function person(role: string) {
    const identity = randomUUID(),
      id = randomUUID(),
      email = identity + '@example.test';
    await fixtures.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      identity,
      email,
      hash,
    ]);
    await fixtures.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,$4,$4,'active')",
      [tenant, id, identity, role]
    );
    return {
      id,
      token: (await post('/v1/session/login', { tenantId: tenant, email, password })).accessToken as string,
    };
  }
  const owner = await person('owner'),
    crew = await person('field_crew');
  const field = await seedFieldDay(fixtures, tenant);
  async function graphql(token: string, query: string, variables: Record<string, unknown> = {}) {
    return post('/api/graphql/2026-11-01', { query, variables }, token);
  }
  async function mutate(
    token: string,
    name: string,
    type: string,
    input: Record<string, unknown>,
    fields = '',
    expectedError?: RegExp
  ) {
    const r = await graphql(
      token,
      'mutation($i:' + type + '!){' + name + '(input:$i)' + (fields ? '{' + fields + '}' : '') + '}',
      { i: input }
    );
    if (expectedError) {
      assert.match(r.errors?.[0]?.message ?? 'Mutation unexpectedly succeeded', expectedError);
      return;
    }
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    return r.data[name];
  }
  const snap = (await post(
    '/v1/field/snapshot',
    { installKey: randomUUID(), platform: 'ios', locale: 'en' },
    owner.token
  )) as FieldSnapshot;
  await t.test(
    'overnight running time blocks preparation on both sides of midnight; paid confirmation is repeat-safe',
    async () => {
      const startDay = new Date(Date.parse(snap.localDay + 'T00:00Z') - 3 * 86400000)
        .toISOString()
        .slice(0, 10);
      const nextDay = new Date(Date.parse(snap.localDay + 'T00:00Z') - 2 * 86400000).toISOString().slice(0, 10);
      const visit = snap.visits.find((v) => v.id === field.today.id)!;
      const first = await mutate(
        owner.token,
        'createWorkPayPeriod',
        'WorkPeriodInput',
        { commandId: randomUUID(), start: startDay, end: startDay, cadence: 'custom' },
        'id'
      );
      const second = await mutate(
        owner.token,
        'createWorkPayPeriod',
        'WorkPeriodInput',
        { commandId: randomUUID(), start: nextDay, end: nextDay, cadence: 'custom' },
        'id'
      );
      const timerId = randomUUID();
      const event = (action: string, instant: string) =>
        post(
          '/v1/field/sync',
          {
            operationId: randomUUID(),
            deviceId: snap.deviceId,
            visitId: visit.id,
            baseVersion: visit.version,
            body: { kind: 'timer_event', action, instant, timerId },
          },
          owner.token
        );
      await event('start', startDay + 'T23:45:00Z');
      for (const period of [first, second]) {
        const view = await graphql(owner.token, 'query($id:ID!){workforcePayroll(periodId:$id)}', {
          id: period.id,
        });
        assert.equal(view.errors, undefined);
        const running =
          view.data.workforcePayroll.time.find((r: { memberId: string }) => r.memberId === owner.id)?.running ??
          0;
        await mutate(
          owner.token,
          'prepareWorkPayPeriod',
          'WorkPeriodAction',
          { commandId: randomUUID(), periodId: period.id },
          '',
          /stop and approve/i
        );
        assert.equal(running, 1, 'A running overnight shift must be visible in every intersected period');
      }
      await event('stop', nextDay + 'T00:15:00Z');
      const entries = (
        await fixtures.query(
          'SELECT id FROM time_entries WHERE tenant_id=$1 AND (id=$2 OR origin_timer_id=$2) ORDER BY started_at',
          [tenant, timerId]
        )
      ).rows;
      assert.equal(entries.length, 2);
      await mutate(owner.token, 'approveWorkTime', 'WorkApproval', {
        commandId: randomUUID(),
        entryIds: entries.map((e) => e.id),
      });
      for (const period of [first, second]) {
        const prepared = await mutate(owner.token, 'prepareWorkPayPeriod', 'WorkPeriodAction', {
          commandId: randomUUID(),
          periodId: period.id,
        });
        assert.equal(prepared.time[0].regularSeconds, 900);
        assert.equal(prepared.time[0].running, 0);
        const commandId = randomUUID();
        const pay = (key: string) =>
          mutate(owner.token, 'confirmWorkPayrollPaid', 'WorkPayConfirmation', {
            commandId: key,
            periodId: period.id,
            confirm: true,
          });
        const [a, b] = await Promise.all([pay(commandId), pay(commandId)]);
        assert.equal(a.status, 'paid');
        assert.deepEqual(a, b);
        assert.deepEqual(await pay(randomUUID()), a);
        assert.equal(
          (
            await fixtures.query(
              'SELECT count(*)::int n FROM time_entries WHERE tenant_id=$1 AND pay_period_id=$2 AND paid_at IS NOT NULL',
              [tenant, period.id]
            )
          ).rows[0].n,
          1
        );
      }
    }
  );
  await t.test(
    'paid payroll retains its approved day, duration and export after a regional timezone change',
    async () => {
      const date = new Date(Date.parse(snap.localDay + 'T00:00Z') - 8 * 86400000).toISOString().slice(0, 10);
      const period = await mutate(
        owner.token,
        'createWorkPayPeriod',
        'WorkPeriodInput',
        { commandId: randomUUID(), start: date, end: date, cadence: 'custom' },
        'id'
      );
      const entry = await mutate(
        owner.token,
        'saveManualTime',
        'WorkManualInput',
        {
          commandId: randomUUID(),
          memberId: crew.id,
          startedAt: date + 'T01:00:00Z',
          endedAt: date + 'T02:00:00Z',
        },
        'id'
      );
      await mutate(owner.token, 'approveWorkTime', 'WorkApproval', {
        commandId: randomUUID(),
        entryIds: [entry.id],
      });
      const prepared = await mutate(owner.token, 'prepareWorkPayPeriod', 'WorkPeriodAction', {
        commandId: randomUUID(),
        periodId: period.id,
      });
      assert.equal(prepared.time[0].regularSeconds, 3600);
      const conn = randomUUID();
      await fixtures.query(
        "INSERT INTO accounting_connections(tenant_id,id,provider,account_ref,credential_ref,country,profile,sync_on,payroll_enabled) VALUES($1,$2,'qbo',$3,'simulator:qbo-payroll','US','current','creation',true)",
        [tenant, conn, 'acct-' + conn]
      );
      await fixtures.query(
        "INSERT INTO accounting_mappings(tenant_id,connection_id,entity_type,local_id,external_id,verified_employee_name) VALUES($1,$2,'employee',$3,'001','field_crew')",
        [tenant, conn, crew.id]
      );
      const send = () =>
        mutate(owner.token, 'exportWorkPayrollToQbo', 'WorkQboExport', {
          commandId: randomUUID(),
          periodId: period.id,
          connectionId: conn,
        });
      assert.equal((await send()).queued, 1);
      await mutate(owner.token, 'confirmWorkPayrollPaid', 'WorkPayConfirmation', {
        commandId: randomUUID(),
        periodId: period.id,
        confirm: true,
      });
      const region = (timezone: string) =>
        mutate(
          owner.token,
          'updateRegionalSettings',
          'RegionalSettingsInput',
          { requestId: randomUUID(), timezone },
          'timezone'
        );
      await region('America/Los_Angeles');
      try {
        const view = await graphql(owner.token, 'query($id:ID!){workforcePayroll(periodId:$id)}', {
          id: period.id,
        });
        assert.deepEqual(view.data.workforcePayroll.time, prepared.time);
        assert.equal((await send()).queued, 0);
        await mutate(
          owner.token,
          'saveManualTime',
          'WorkManualInput',
          {
            commandId: randomUUID(),
            memberId: crew.id,
            startedAt: date + 'T00:10:00Z',
            endedAt: date + 'T00:20:00Z',
          },
          'id',
          /locked pay period/i
        );
      } finally {
        await region('UTC');
      }
    }
  );
  await t.test(
    'closed visits reject new time starts but replay an original successful start receipt',
    async () => {
      const tech = await person('field_crew');
      const schedule = await graphql(
        owner.token,
        'query($day:String!){schedule(fromDay:$day,toDay:$day){id version}}',
        { day: snap.localDay }
      );
      const parent = schedule.data.schedule.find((item: { id: string }) => item.id === field.other.item);
      assert(parent);
      const assign = await mutate(
        owner.token,
        'assignWorkers',
        'DispatchAssignInput',
        {
          commandId: randomUUID(),
          itemId: field.other.item,
          expectedVersion: parent.version,
          memberIds: [tech.id],
        },
        'version'
      );
      const timerId = randomUUID(),
        commandId = randomUUID();
      const clock = (action: string, key: string, id: string, error?: RegExp) =>
        mutate(
          tech.token,
          'workTimer',
          'WorkTimerInput',
          { commandId: key, timerId: id, visitId: field.other.id, memberId: tech.id, action },
          'id startedAt endedAt version',
          error
        );
      const start = await clock('start', commandId, timerId);
      await clock('stop', randomUUID(), timerId);
      await mutate(
        owner.token,
        'completeJobVisit',
        'CompleteJobVisitInput',
        {
          requestId: randomUUID(),
          visitId: field.other.id,
          expectedVersion: assign.version,
          acceptWarnings: true,
        },
        'version'
      );
      assert.deepEqual(await clock('start', commandId, timerId), start);
      await clock('start', randomUUID(), randomUUID(), /closed|completed|open visit/i);
    }
  );
  await t.test('reassigned workers can stop their own open time without regaining visit access', async () => {
    const v = snap.visits.find((x) => x.id === field.changed.id)!;
    const assign = (version: number, ids: string[]) =>
      mutate(
        owner.token,
        'assignWorkers',
        'DispatchAssignInput',
        { commandId: randomUUID(), itemId: field.changed.item, expectedVersion: version, memberIds: ids },
        'version'
      );
    const assigned = await assign(v.version, [crew.id]);
    const key = randomUUID();
    const command = (action: string, commandId: string, timerId = key, error?: RegExp) =>
      mutate(
        crew.token,
        'workTimer',
        'WorkTimerInput',
        { commandId, timerId, visitId: v.id, memberId: crew.id, action },
        'id startedAt endedAt version',
        error
      );
    const startId = randomUUID();
    const started = await command('start', startId);
    await assign(assigned.version, [owner.id]);
    await command('start', randomUUID(), randomUUID(), /unavailable/i);
    const stopId = randomUUID();
    const [a, b] = await Promise.all([command('stop', stopId), command('stop', stopId)]);
    assert.deepEqual(a, b);
    assert(a.endedAt && a.id === started.id);
    const home = await graphql(crew.token, '{workforceHome}');
    assert.equal(home.data.workforceHome.currentTimer, null);
    const reloaded = (await post(
      '/v1/field/snapshot',
      { installKey: randomUUID(), platform: 'ios', locale: 'en' },
      crew.token
    )) as FieldSnapshot;
    assert(!reloaded.visits.some((r) => r.id === v.id));
  });
  await t.test('Timesheet shows and stops the assigned clock after its visit is cancelled', async () => {
    const visit = snap.visits.find((row) => row.id === field.today.id)!;
    await mutate(
      owner.token,
      'assignWorkers',
      'DispatchAssignInput',
      {
        commandId: randomUUID(),
        itemId: field.today.item,
        expectedVersion: visit.version,
        memberIds: [crew.id],
      },
      'version'
    );
    const timerId = randomUUID();
    const clock = (action: string, id: string, error?: RegExp) =>
      mutate(
        crew.token,
        'workTimer',
        'WorkTimerInput',
        {
          commandId: randomUUID(),
          memberId: crew.id,
          visitId: visit.id,
          timerId: id,
          action,
        },
        'id endedAt',
        error
      );
    await clock('start', timerId);
    const current = await graphql(owner.token, 'query($id:ID!){job(id:$id){version}}', { id: field.job });
    assert.equal(current.errors, undefined);
    const closed = await mutate(
      owner.token,
      'setJobStatus',
      'JobStatusInput',
      {
        requestId: randomUUID(),
        jobId: field.job,
        expectedVersion: current.data.job.version,
        status: 'closed',
        cancelOpenVisits: true,
      },
      'visits{id state memberIds}'
    );
    const cancelled = closed.visits.find((row: { id: string }) => row.id === visit.id);
    assert.equal(cancelled.state, 'cancelled');
    assert.deepEqual(cancelled.memberIds, [crew.id]);
    const fieldView = (await post(
      '/v1/field/snapshot',
      { installKey: randomUUID(), platform: 'ios', locale: 'en' },
      crew.token
    )) as FieldSnapshot;
    assert(!fieldView.visits.some((row) => row.id === visit.id));
    const home = async () => {
      const response = await graphql(crew.token, '{workforceHome}');
      assert.equal(response.errors, undefined);
      return response.data.workforceHome;
    };
    const active = await home();
    assert.equal(active.canClockWrite, true);
    assert.equal(active.currentTimer.id, timerId);
    assert.equal(active.currentTimer.visitId, visit.id);
    assert((await clock('stop', active.currentTimer.id)).endedAt);
    assert.equal((await home()).currentTimer, null);
    await clock('start', randomUUID(), /open visit/i);
    assert.equal((await home()).currentTimer, null);
  });
});
