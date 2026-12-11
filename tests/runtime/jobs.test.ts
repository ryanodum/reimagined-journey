import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, after, describe, it } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { drainJobRecurrence } from '../../packages/domains/src/jobs-worker.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
describe('Jobs in the versioned staff API', () => {
  const key = randomUUID,
    t = key(),
    client = key(),
    property = key(),
    otherProperty = key(),
    owner = key(),
    field = key(),
    password = 'Jobs suite ' + key();
  let admin: Pool, db: Pool, identity: Pool, api: Awaited<ReturnType<typeof buildServer>>;
  const tokens = new Map<string, string>();
  const fields =
    'id version status kind number title instructions propertyId quoteId requestId lines{id quantity unitPriceMinor unitCostMinor} visits{id scheduleItemId day state version startsAt instructions instructionOverride memberIds} pattern{startsOn endsOn through rrule} billing{id nextBillAt anchorDate mode fixedAmountMinor autocollect}';
  async function result(query: string, variables: object = {}, actor = owner) {
    const response = await api.inject({
      method: 'POST',
      url: GRAPHQL_PATH,
      headers: { authorization: 'Bearer ' + tokens.get(actor) },
      payload: { query, variables },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }
  async function run(query: string, variables: object = {}, actor = owner) {
    const r = await result(query, variables, actor);
    assert(!r.errors, JSON.stringify(r.errors));
    return r.data;
  }
  function query(op: string, type: string, selection = fields) {
    return 'mutation($input:' + type + '!){' + op + '(input:$input){' + selection + '}}';
  }
  async function command(op: string, type: string, input: object, selection = fields, actor = owner) {
    return (await run(query(op, type, selection), { input }, actor))[op];
  }
  function base(title: string, kind: string) {
    return { requestId: key(), clientId: client, propertyId: property, title, kind };
  }
  function mark(j: { id: string; version: number }) {
    return { requestId: key(), jobId: j.id, expectedVersion: j.version };
  }
  before(async () => {
    for (const s of ['FSM_TEST_DATABASE_URL', 'FSM_DATABASE_URL', 'FSM_IDENTITY_DATABASE_URL'])
      assert(process.env[s]);
    admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    db = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
    api = await buildServer({ appPool: db, identityPool: identity });
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Jobs','US','USD','America/New_York')",
      [t],
    );
    await admin.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Connect',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),9900)",
      [t],
    );
    const hash = await hashPassword(password);
    for (const [id, role] of [
      [owner, 'owner'],
      [field, 'field_crew'],
    ]) {
      const ident = key(),
        email = ident + '@example.test';
      await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
        ident,
        email,
        hash,
      ]);
      await admin.query(
        "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$3,$4,'active',$4)",
        [t, id, ident, role],
      );
      const login = await api.inject({
        method: 'POST',
        url: '/v1/session/login',
        payload: { tenantId: t, email, password },
      });
      assert.equal(login.statusCode, 200, login.body);
      tokens.set(id, login.json().accessToken);
    }
    await admin.query(
      "INSERT INTO clients(tenant_id,id,created_by,display_name,kind) VALUES($1,$2,$3,'Casey','person')",
      [t, client, owner],
    );
    for (const p of [property, otherProperty])
      await admin.query(
        "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,$4,'Boston','US')",
        [t, p, client, 'Park ' + p],
      );
  });
  after(async () => {
    await api?.close();
    await Promise.all([db?.end(), identity?.end(), admin?.end()]);
  });
  it('OPS044 · recurring work can move to a timed DST-spanning pattern without revising billing or duplicating expansion',async()=>{
    const j=await command('createJob','CreateJobInput',{...base('Recurring route','recurring'),billing:{mode:'periodic',frequency:'MONTHLY',anchorDate:'2028-04-01',fixedAmountMinor:'2800'}});
    const pattern={startsOn:'2028-03-06',endsOn:'2028-03-20',through:'2028-03-20',frequency:'WEEKLY',weekdays:[1],durationMinutes:60,localTime:'09:00'};
    const input={...mark(j),pattern};
    const put=await command('setVisitPattern','ConfigureJobPatternInput',input);
    assert.deepEqual(put.visits.map((x:{startsAt:string})=>x.startsAt),['2028-03-06T14:00:00.000Z','2028-03-13T13:00:00.000Z','2028-03-20T13:00:00.000Z']);
    const again=await command('setVisitPattern','ConfigureJobPatternInput',input);
    assert.deepEqual(again.visits.map((v:{id:string})=>v.id),put.visits.map((v:{id:string})=>v.id));assert.deepEqual(again.billing,j.billing);
  });
  it('OPS045 · effective window inherits account default, accepts a job override and restores the default on reset',async()=>{
    const config='mutation($i:DefaultWindowInput!){setDefaultArrivalWindow(input:$i)}';
    assert((await result(config,{i:{requestId:key(),minutes:14}})).errors);
    assert.equal((await run(config,{i:{requestId:key(),minutes:45}})).setDefaultArrivalWindow,45);
    const created=await command('createJob','CreateJobInput',{...base('Arrival service','one_off'),visits:[{day:'2031-06-04',localTime:'09:00',durationMinutes:45}]});
    const read=async()=>{const cx=await admin.connect();try{await cx.query('BEGIN');await cx.query("SELECT set_config('fsm.tenant_id',$1,true)",[t]);return(await cx.query('SELECT fsm.visit_arrival_window($1,$2) minutes',[t,created.id])).rows[0].minutes;}finally{await cx.query('ROLLBACK');cx.release();}};
    assert.equal(await read(),45);
    const override=await command('setJobArrivalWindow','SetJobWindowInput',{...mark(created),minutes:120});assert.equal(await read(),120);
    assert((await result(query('setJobArrivalWindow','SetJobWindowInput'),{input:{...mark(override),minutes:241}})).errors);
    await command('setJobArrivalWindow','SetJobWindowInput',{...mark(override),minutes:null});assert.equal(await read(),45);
    assert((await result(config,{i:{requestId:key(),minutes:30}},field)).errors);
  });
  it('OPS063/064 · assigned crew search, scoped mobile itinerary in dispatch order and protected job prices',async()=>{
    const day=(await admin.query("SELECT (current_date+21)::text d")).rows[0].d;
    await admin.query('UPDATE properties SET location=ST_SetSRID(ST_MakePoint(-73.751,42.653),4326)::geography WHERE tenant_id=$1 AND id=$2',[t,property]);
    const assigned=await command('createJob','CreateJobInput',{...base('Field search scope · Lawn','one_off'),instructions:'Use side entrance',memberIds:[field],
       lines:[{description:'Pruning',quantity:'1',unitPriceMinor:'2350'}],visits:[{day,durationMinutes:30,memberIds:[field]},{day,durationMinutes:30,memberIds:[field]}]});
    const hidden=await command('createJob','CreateJobInput',{...base('Field search scope · Unassigned','one_off'),visits:[{day,durationMinutes:30,memberIds:[owner]}]});
    const route=(await admin.query('INSERT INTO dispatch_routes(tenant_id,member_id,route_day,calculated_at) VALUES($1,$2,$3,now()) RETURNING id',[t,field,day])).rows[0].id;
    await admin.query('INSERT INTO dispatch_stops(tenant_id,route_id,visit_id,position) VALUES($1,$2,$3,1),($1,$2,$4,2)',[t,route,assigned.visits[1].id,assigned.visits[0].id]);
    const page=(await run('query{fieldWorkspace(search:"Field search scope"){clients{id} jobs{id title}}}',{},field)).fieldWorkspace;
    assert.deepEqual(page.jobs.map((j:{id:string})=>j.id),[assigned.id]);assert.equal(page.clients.length,0);
    const priced=(await run('query($id:ID!){job(id:$id){canPrice lines{unitPriceMinor unitCostMinor}}}',{id:assigned.id},field)).job;
    assert.equal(priced.canPrice,false);assert.deepEqual(priced.lines,[{unitPriceMinor:null,unitCostMinor:null}]);
    const stops=(await run('query($d:String!){mobileItinerary(day:$d){id routePosition clientName instructions latitude longitude}}',{d:day},field)).mobileItinerary;
    assert.deepEqual(stops.map((r:{id:string;routePosition:number})=>[r.id,r.routePosition]),[[assigned.visits[1].id,1],[assigned.visits[0].id,2]]);
    assert.deepEqual([stops[0].clientName,stops[0].instructions,stops[0].latitude,stops[0].longitude],['Casey','Use side entrance',42.653,-73.751]);
    const navigation='query($v:ID!){visitNavigation(visitId:$v){id routePosition latitude longitude}}';
    assert.equal((await run(navigation,{v:assigned.visits[1].id},field)).visitNavigation.routePosition,1);
    assert((await result(navigation,{v:hidden.visits[0].id},field)).errors);
  });
  it('permits twenty one-off visits, preserves job line IDs on edit, guards sibling instructions and field scope', async () => {
    const initial = {
      ...base('Installation', 'one_off'),
      memberIds: [field],
      instructions: 'Gate code at dispatch',
      lines: [{ description: 'Labor', quantity: '1.500000', unitPriceMinor: '2400' }],
      visits: Array.from({ length: 20 }, (_, i) => ({
        day: '2028-02-' + String(i + 1).padStart(2, '0'),
        localTime: '08:00',
        durationMinutes: 30,
      })),
    };
    const j = await command('createJob', 'CreateJobInput', initial);
    assert.equal((await command('createJob', 'CreateJobInput', initial)).id, j.id);
    assert.equal(j.visits.length, 20);
    const v = j.visits[0],
      extra = await result(query('addOneOffVisit', 'AddOneOffVisitInput'), {
        input: { ...mark(j), visit: { day: '2028-03-01', durationMinutes: 10 } },
      });
    assert.equal(extra.errors[0].extensions.code, 'CONFLICT');
    const edited = await command('reviseJob', 'ReviseJobInput', {
      ...mark(j),
      propertyId: otherProperty,
      lines: [{ id: j.lines[0].id, description: 'Onsite labor', quantity: '2', unitPriceMinor: '2500' }],
    });
    assert.equal(edited.lines[0].id, j.lines[0].id);
    assert.equal(edited.propertyId, otherProperty);
    assert.equal(edited.number, j.number);
    const amended = await command('setVisitInstructions', 'VisitInstructionsInput', {
      ...mark(edited),
      visitId: v.id,
      instructions: 'Use the side door',
    });
    assert.equal(amended.visits[0].instructions, 'Use the side door');
    assert.equal(amended.visits[1].instructions, initial.instructions);
    const assigned = (
      await run(
        'query($id:ID!){job(id:$id){id lines{unitPriceMinor unitCostMinor} visits{id}}}',
        { id: j.id },
        field,
      )
    ).job;
    assert.equal(assigned.lines[0].unitPriceMinor, null);
    assert.equal(assigned.lines[0].unitCostMinor, null);
    const finish = { requestId: key(), visitId: v.id, expectedVersion: amended.visits[0].version };
    const ack = await command(
      'completeJobVisit',
      'CompleteJobVisitInput',
      finish,
      'visitId version completedAt',
      field,
    );
    assert.deepEqual(
      await command(
        'completeJobVisit',
        'CompleteJobVisitInput',
        finish,
        'visitId version completedAt',
        field,
      ),
      ack,
    );
    const earned = await admin.query(
      'SELECT revenue_minor::text FROM job_visit_earnings WHERE tenant_id=$1 AND visit_id=$2',
      [t, v.id],
    );
    assert.equal(earned.rows[0].revenue_minor, '5000');
    const split = await command('createJob', 'CreateJobInput', {
      ...base('Split coverage', 'one_off'),
      visits: [
        { day: '2028-02-21', durationMinutes: 30, memberIds: [field] },
        { day: '2028-02-22', durationMinutes: 30, memberIds: [owner] },
      ],
    });
    const scoped = (await run('query($id:ID!){job(id:$id){visits{id}}}', { id: split.id }, field)).job;
    assert.deepEqual(scoped.visits, [{ id: split.visits[0].id }]);
    const unrelated = await result(
      query('setVisitInstructions', 'VisitInstructionsInput'),
      { input: { ...mark(split), visitId: split.visits[1].id, instructions: 'Unauthorized change' } },
      field,
    );
    assert.equal(unrelated.errors[0].extensions.code, 'FORBIDDEN');
    const stranger = await command('createJob', 'CreateJobInput', base('Unassigned', 'one_off'));
    assert.equal(
      (await result('query($id:ID!){job(id:$id){id}}', { id: stranger.id }, field)).errors[0].extensions.code,
      'FORBIDDEN',
    );
    assert(!(await run('{jobs{id}}', {}, field)).jobs.some((r: { id: string }) => r.id === stranger.id));
  });
  it('extends an authorized contract with a durable lookahead, backs off when permissions change and retains conflicting occurrences for dispatch', async () => {
    const worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    });
    try {
      const dates = (
        await admin.query(
          "SELECT d::text AS today,(d+1)::text tomorrow,(d+14)::text short_end,(d+60)::text horizon FROM (SELECT (now() AT TIME ZONE 'America/New_York')::date d) x",
        )
      ).rows[0];
      const desired = {
        startsOn: dates.today,
        through: dates.today,
        frequency: 'DAILY',
        durationMinutes: 30,
        localTime: '07:15',
      };
      const j = await command('createJob', 'CreateJobInput', {
        ...base('Rolling lookahead', 'recurring'),
        pattern: desired,
        billing: {
          mode: 'periodic',
          anchorDate: dates.today,
          frequency: 'MONTHLY',
          fixedAmountMinor: '12000',
        },
      });
      assert.equal(j.visits.length, 1);
      assert.equal(await drainJobRecurrence(worker, key()), 'idle');
      assert.deepEqual(
        (await Promise.all([drainJobRecurrence(worker, t), drainJobRecurrence(worker, t)])).sort(),
        ['advanced', 'idle'],
      );
      const first = (await run('query($id:ID!){job(id:$id){' + fields + '}}', { id: j.id })).job;
      assert.equal(first.pattern.through, dates.horizon);
      assert.equal(first.visits.length, 61);
      assert.equal(new Set(first.visits.map((v: { day: string }) => v.day)).size, 61);
      assert.deepEqual(first.billing, j.billing);
      assert.equal(await drainJobRecurrence(worker, t), 'idle');
      const restricted = await command('createJob', 'CreateJobInput', {
        ...base('Rolling assignment', 'recurring'),
        memberIds: [field],
        pattern: { ...desired, endsOn: dates.short_end },
      });
      const block = await command('createJob', 'CreateJobInput', {
        ...base('First call', 'one_off'),
        memberIds: [field],
        visits: [{ day: dates.tomorrow, localTime: desired.localTime, durationMinutes: 30 }],
      });
      await admin.query(
        "INSERT INTO member_permissions(tenant_id,member_id,changed_by,capability,action,scope,effect) VALUES($1,$2,$2,'jobs','edit','all','deny')",
        [t, owner],
      );
      const direct = await worker.connect();
      try {
        await direct.query('BEGIN');
        await direct.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
        assert.equal(
          (
            await direct.query(
              'SELECT fsm.fill_due_job_pattern(id) filled FROM visit_patterns WHERE tenant_id=$1 AND job_id=$2',
              [t, restricted.id],
            )
          ).rows[0].filled,
          false,
        );
        await direct.query('COMMIT');
      } finally {
        await direct.query('ROLLBACK');
        direct.release();
      }
      assert.equal(await drainJobRecurrence(worker, t), 'deferred');
      const fetch = async () =>
        (
          await run('query($id:ID!){job(id:$id){visits{id} pattern{through fillError retryAt}}}', {
            id: restricted.id,
          })
        ).job;
      const denied = await fetch();
      assert.equal(denied.pattern.fillError, 'permission');
      assert(denied.pattern.retryAt);
      assert.equal(denied.visits.length, 1);
      await admin.query(
        "DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='jobs' AND action='edit'",
        [t, owner],
      );
      const wake = () =>
        admin.query(
          "UPDATE visit_patterns SET fill_retry_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND job_id=$2",
          [t, restricted.id],
        );
      await wake();
      assert.equal(await drainJobRecurrence(worker, t), 'advanced');
      const blocked = await fetch();
      assert.equal(blocked.pattern.fillError, null);
      assert.equal(blocked.pattern.through, dates.short_end);
      assert.equal(blocked.visits.length, 15);
      const exceptions = await admin.query(
        `SELECT occurrence_key FROM visits v WHERE tenant_id=$1 AND job_id=$2 AND conflict_exception
         AND NOT EXISTS(SELECT FROM schedule_assignments WHERE tenant_id=v.tenant_id AND schedule_item_id=v.schedule_item_id)`,
        [t, restricted.id]);
      assert.deepEqual(exceptions.rows, [{occurrence_key:dates.tomorrow}]);
      assert.equal(await drainJobRecurrence(worker, t), 'idle');
      await command('setJobStatus', 'JobStatusInput', {
        ...mark(block),
        status: 'closed',
        cancelOpenVisits: true,
      });
      await wake();
      assert.equal(await drainJobRecurrence(worker, t), 'idle');
      const recovered = await fetch();
      assert.equal(recovered.visits.length, 15);
      assert.equal(recovered.pattern.through, dates.short_end);
      assert.equal(recovered.pattern.fillError, null);
      assert.equal(recovered.pattern.retryAt, null);
      const access = (
        await worker.query(
          "SELECT has_function_privilege(current_user,'fsm.apply_job_pattern(uuid,date)','EXECUTE') arbitrary,has_table_privilege(current_user,'visits','INSERT') visit_write",
        )
      ).rows[0];
      assert.deepEqual(access, { arbitrary: false, visit_write: false });
    } finally {
      await worker.end();
    }
  });
  it('materializes weekly, monthly and annual wall-clock occurrences independently of periodic billing and real dispatch moves', async () => {
    const p = {
      startsOn: '2028-03-06',
      endsOn: '2028-04-30',
      through: '2028-03-20',
      frequency: 'WEEKLY',
      weekdays: [1],
      durationMinutes: 60,
      localTime: '09:00',
    };
    const j = await command('createJob', 'CreateJobInput', {
      ...base('Weekly service', 'recurring'),
      pattern: p,
      billing: {
        mode: 'periodic',
        anchorDate: '2028-04-01',
        frequency: 'MONTHLY',
        fixedAmountMinor: '12000',
      },
    });
    assert.deepEqual(
      j.visits.map((v: { startsAt: string }) => v.startsAt),
      ['2028-03-06T14:00:00.000Z', '2028-03-13T13:00:00.000Z', '2028-03-20T13:00:00.000Z'],
    );
    assert.equal(j.billing.nextBillAt, '2028-04-01T04:00:00.000Z');
    await command(
      'moveScheduleItem',
      'DispatchMoveInput',
      {
        commandId: key(),
        itemId: j.visits[1].scheduleItemId,
        expectedVersion: 1,
        day: '2028-03-15',
        startsAt: '2028-03-15T13:00:00.000Z',
      },
      'id day',
    );
    const moved = (await run('query($id:ID!){job(id:$id){' + fields + '}}', { id: j.id })).job;
    assert.deepEqual(moved.billing, j.billing);
    const extension = { ...mark(moved), through: '2028-05-01', endsOn: '2028-05-08' };
    const next = await command('extendRecurringJob', 'ExtendRecurringJobInput', extension);
    assert.equal(next.visits.length, 9);
    assert.equal(
      (await command('extendRecurringJob', 'ExtendRecurringJobInput', extension)).visits.length,
      9,
    );
    assert.equal(next.visits.filter((v: { day: string }) => v.day === '2028-03-15').length, 1);
    assert.deepEqual(next.billing, j.billing);
    const noConsent = await result(query('configureBillingSchedule', 'ConfigureBillingScheduleInput'), {
      input: {
        ...mark(next),
        billing: {
          mode: 'periodic',
          anchorDate: '2028-04-01',
          frequency: 'MONTHLY',
          fixedAmountMinor: '12000',
          autocollect: true,
        },
      },
    });
    assert.equal(noConsent.errors[0].extensions.code, 'FORBIDDEN');
    const monthly = await command('createJob', 'CreateJobInput', {
      ...base('Month end', 'recurring'),
      pattern: { startsOn: '2028-01-31', through: '2028-03-31', frequency: 'MONTHLY', durationMinutes: 45 },
    });
    assert.deepEqual(
      monthly.visits.map((v: { day: string }) => v.day),
      ['2028-01-31', '2028-02-29', '2028-03-31'],
    );
    const annual = await command('createJob', 'CreateJobInput', {
      ...base('Annual', 'recurring'),
      pattern: { startsOn: '2028-02-29', through: '2030-02-28', frequency: 'YEARLY', durationMinutes: 30 },
    });
    assert.deepEqual(
      annual.visits.map((v: { day: string }) => v.day),
      ['2028-02-29', '2029-02-28', '2030-02-28'],
    );
    const gateway = key(),
      method = key();
    await admin.query(
      "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:wallet','test',true)",
      [t, gateway],
    );
    await admin.query(
      "INSERT INTO payment_methods(tenant_id,id,client_id,gateway_id,type,provider_token,consented_at) VALUES($1,$2,$3,$4,'card','pm_jobs_test',now())",
      [t, method, client, gateway],
    );
    await admin.query(
      "INSERT INTO autopay_instructions(tenant_id,job_id,client_id,payment_method_id,state,consent_ref) VALUES($1,$2,$3,$4,'active','authorization-1')",
      [t, j.id, client, method],
    );
    const autoBill = {
      mode: 'periodic',
      anchorDate: '2028-04-01',
      frequency: 'MONTHLY',
      fixedAmountMinor: '12000',
      autocollect: true,
    };
    const authorized = await command('configureBillingSchedule', 'ConfigureBillingScheduleInput', {
      ...mark(next),
      billing: autoBill,
    });
    assert.equal(authorized.billing.autocollect, true);
    assert.equal(authorized.billing.nextBillAt, j.billing.nextBillAt);
    await admin.query(
      "UPDATE subscriptions SET plan='Core',included_seats=1,extra_seats=1 WHERE tenant_id=$1",
      [t],
    );
    assert.equal(
      (
        await result(query('configureBillingSchedule', 'ConfigureBillingScheduleInput'), {
          input: { ...mark(authorized), billing: autoBill },
        })
      ).errors[0].extensions.code,
      'FORBIDDEN',
    );
    await admin.query(
      "UPDATE subscriptions SET plan='Connect',included_seats=5,extra_seats=0 WHERE tenant_id=$1",
      [t],
    );
    const c = await command('setJobStatus', 'JobStatusInput', {
      ...mark(authorized),
      status: 'closed',
      cancelOpenVisits: true,
    });
    assert.equal(c.billing, null);
    assert(c.visits.every((v: { state: string }) => v.state === 'cancelled'));
  });
  it('dispatches five as-needed contracts once and rolls back ineligible rounds', async () => {
    const jobs = [];
    for (let i = 0; i < 5; i++) {
      const j = await command('createJob', 'CreateJobInput', base('Snow ' + i, 'as_needed'));
      assert.equal(j.visits.length, 0);
      jobs.push(j.id);
    }
    const round = {
      requestId: key(),
      name: 'Snow removal',
      jobIds: jobs,
      visit: { day: '2028-01-12', durationMinutes: 40 },
    };
    const first = await command('dispatchServiceRound', 'ServiceRoundInput', round, 'id visitIds');
    assert.equal(first.visitIds.length, 5);
    assert.deepEqual(await command('dispatchServiceRound', 'ServiceRoundInput', round, 'id visitIds'), first);
    const ineligible = await command('createJob', 'CreateJobInput', base('Single', 'one_off'));
    const wrong = { ...round, requestId: key(), jobIds: [...jobs, ineligible.id] };
    const r = await result(query('dispatchServiceRound', 'ServiceRoundInput', 'id'), { input: wrong });
    assert(r.errors);
    assert.equal(
      (await admin.query('SELECT count(*)::int n FROM service_rounds WHERE tenant_id=$1', [t])).rows[0].n,
      1,
    );
  });
  it('moves jobs between actionable queues and preserves history and positive unique numbers', async () => {
    const row = (
      await admin.query(
        'SELECT current_date::text today,(current_date+7)::text soon,(current_date-5)::text past',
      )
    ).rows[0];
    const scopedQueue = async (queue: string, id: string) =>
      (await run('query($q:String!){jobQueues(queue:$q){id}}', { q: queue })).jobQueues.some(
        (j: { id: string }) => j.id === id,
      );
    const ending = await command('createJob', 'CreateJobInput', {
      ...base('Ending soon', 'as_needed'),
      startsOn: row.past,
      endsOn: row.soon,
    });
    assert(await scopedQueue('ending_soon', ending.id));
    const late = await command('createJob', 'CreateJobInput', {
      ...base('Overdue', 'one_off'),
      visits: [{ day: row.past, durationMinutes: 60 }],
    });
    assert(await scopedQueue('late', late.id));
    const attention = await command('setJobStatus', 'JobStatusInput', {
      ...mark(late),
      status: 'action_required',
    });
    assert(await scopedQueue('action_required', late.id));
    await command(
      'completeJobVisit',
      'CompleteJobVisitInput',
      { requestId: key(), visitId: attention.visits[0].id, expectedVersion: attention.visits[0].version },
      'visitId',
    );
    assert(!(await scopedQueue('late', late.id)));
    assert(!(await scopedQueue('action_required', late.id)));
    assert(await scopedQueue('requires_invoicing', late.id));
    const duplicate = await result(query('reviseJob', 'ReviseJobInput'), {
      input: { ...mark(ending), jobNumber: late.number },
    });
    assert.equal(duplicate.errors[0].extensions.code, 'CONFLICT');
    const malformed = await result(query('reviseJob', 'ReviseJobInput'), {
      input: { ...mark(ending), jobNumber: '12A' },
    });
    assert.equal(malformed.errors[0].extensions.code, 'INVALID_INPUT');
    assert.equal(
      (await run('query($id:ID!){job(id:$id){number}}', { id: ending.id })).job.number,
      ending.number,
    );
    const closed = await command('setJobStatus', 'JobStatusInput', { ...mark(ending), status: 'closed' });
    assert(!(await scopedQueue('ending_soon', ending.id)));
    await command('setJobStatus', 'JobStatusInput', { ...mark(closed), status: 'archived' });
    assert(await scopedQueue('archived', ending.id));
  });
  it('imports CSV with atomic validation, exact customer/property reuse, recurring rows and a 1,000-job batch and the 5,000-job boundary', async () => {
    const op = 'importJobsCsv',
      type = 'JobCsvInput',
      header = 'title,kind,clientName,addressLine,city,countryCode,startsOn,frequency,scheduleThrough';
    const bad = {
      requestId: key(),
      csv:
        header +
        '\nGood row,one_off,Unique Import,14 Main,Portland,US,2028-04-01,,\nOld,one_off,Unique Import,14 Main,Portland,US,2000-01-01,,',
    };
    assert.equal(
      (await result(query(op, type, 'count'), { input: bad })).errors[0].extensions.code,
      'INVALID_INPUT',
    );
    assert.equal(
      (
        await admin.query(
          "SELECT count(*)::int n FROM clients WHERE tenant_id=$1 AND display_name='Unique Import'",
          [t],
        )
      ).rows[0].n,
      0,
    );
    const create = {
      requestId: key(),
      csv:
        header +
        '\n"Season, one",recurring,Unique Import,14 Main,Portland,US,2028-04-01,WEEKLY,2028-04-15\nSecond,one_off,Unique Import,14 Main,Portland,US,2028-04-01,,',
    };
    const inserted = await command(op, type, create, 'id count');
    assert.equal(inserted.count, 2);
    assert.deepEqual(await command(op, type, create, 'id count'), inserted);
    const group = (
      await admin.query(
        "SELECT count(distinct j.client_id)::int clients,count(distinct j.property_id)::int properties,count(*)::int visits FROM jobs j JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id) JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) WHERE j.tenant_id=$1 AND c.display_name='Unique Import'",
        [t],
      )
    ).rows[0];
    assert.deepEqual(group, { clients: 1, properties: 1, visits: 4 });
    const grain =
      'title,kind,clientId,propertyId\n' +
      Array.from({ length: 1000 }, (_, i) => ['Batch ' + i, 'one_off', client, property].join(',')).join(
        '\n',
      );
    assert.equal(
      (
        await result(query(op, type, 'count'), {
          input: { requestId: key(), csv: grain + ('\nToo many,one_off,' + client + ',' + property).repeat(4001) },
        })
      ).errors[0].extensions.code,
      'INVALID_INPUT',
    );
    assert.equal((await command(op, type, { requestId: key(), csv: grain }, 'count')).count, 1000);
    assert.equal(
      (await result(query(op, type, 'count'), { input: create }, field)).errors[0].extensions.code,
      'FORBIDDEN',
    );
    const directory = await run('{workCounts{jobs}jobs(search:"Batch",limit:5,offset:995){id}}');
    assert(directory.workCounts.jobs >= 1000);
    assert.equal(directory.jobs.length, 5);
  });
  it('links completed work to equipment exactly once, requiring the job property and the actor’s scope',async()=>{
    const j=await command('createJob','CreateJobInput',{...base('Boiler inspection','one_off'),visits:[{durationMinutes:30}]});
    const visit=j.visits[0];
    const op='recordEquipmentService',type='EquipmentServiceInput',select='id equipmentId performedOn';
    const input={jobId:j.id,visitId:visit.id,requestId:key(),serialNumber:'BOILER-4',model:'Boiler',eventKind:'inspection',description:'Checked controller.'};
    const premature=await result(query(op,type,select),{input});
    assert.equal(premature.errors[0].extensions.code,'CONFLICT');
    await command('completeJobVisit','CompleteJobVisitInput',{requestId:key(),visitId:visit.id,expectedVersion:visit.version},'visitId');
    const recorded=await command(op,type,input,select);
    assert.deepEqual(await command(op,type,input,select),recorded);
    const forged=await result(query(op,type,select),{input:{...input,requestId:key(),serialNumber:null,model:null,equipmentId:key()}});
    assert.equal(forged.errors[0].extensions.code,'NOT_FOUND');
    const fromField=await result(query(op,type,select),{input},field);
    assert.equal(fromField.errors[0].extensions.code,'FORBIDDEN');
    assert.equal((await admin.query("SELECT FROM outbox_events WHERE tenant_id=$1 AND topic='equipment.serviced' AND aggregate_id=$2",[t,recorded.id])).rowCount,1);
  });

});
