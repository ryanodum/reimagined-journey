import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { issueInvoiceDocument } from '../../packages/domains/src/financial-invoices.ts';
import { recordInvoicePayment } from '../../packages/domains/src/financial-payments.ts';

test('Divisional accounting and qualified dispatch through the staff API', async (suite) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool: app, identityPool: identity });
  suite.after(async () => {
    await api.close();
    await Promise.all([fixture.end(), app.end(), identity.end()]);
  });
  const t = uuid(),
    client = uuid(),
    site = uuid(),
    nearSite = uuid(),
    farSite = uuid(),
    password = uuid() + uuid(),
    hash = await hashPassword(password);
  const sql = (q: string, ...args: unknown[]) => fixture.query(q, [t, ...args]);
  await sql(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'HVAC','US','USD','America/New_York')",
  );
  await sql(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',10,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)",
  );
  async function member(name: string, role: string, login = false) {
    const id = uuid(),
      email = id + '@example.test';
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [id, email, hash]);
    await sql(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$2,$3,$4,'active')",
      id,
      name,
      role,
    );
    if (!login) return { id, token: '' };
    const response = await api.inject({
      method: 'POST',
      url: '/v1/session/login',
      payload: { tenantId: t, email, password },
    });
    assert.equal(response.statusCode, 200, response.body);
    return { id, token: response.json().accessToken as string };
  }
  const owner = await member('Owner', 'owner', true),
    manager = await member('Manager', 'manager', true),
    near = await member('Near', 'field_crew', true),
    far = await member('Far', 'senior_field_crew'),
    expired = await member('Expired', 'field_crew'),
    missing = await member('Missing', 'field_crew');
  async function graph(query: string, i: unknown = {}, token = owner.token, error?: string) {
    const result = await api.inject({
      method: 'POST',
      url: GRAPHQL_PATH,
      headers: { authorization: 'Bearer ' + token },
      payload: { query, variables: { i } },
    });
    assert.equal(result.statusCode, 200, result.body);
    const body = result.json();
    if (error) assert.equal(body.errors?.[0]?.extensions.code, error, result.body);
    else assert(!body.errors, result.body);
    return body.data;
  }
  const write = async (name: string, type: string, input: object, fields = 'id') =>
    (
      await graph(
        'mutation($i:' + type + '!){' + name + '(input:$i)' + (fields ? ' {' + fields + '}' : '') + '}',
        { commandId: uuid(), ...input },
      )
    )[name];
  const assign = (recordKind: string, recordId: string, businessUnitId: string) =>
    write('assignRecordBusinessUnit', 'AssignBusinessUnitInput', { recordKind, recordId, businessUnitId });
  const division = async (name: string, code: string, goal: string) =>
    (
      await write('saveBusinessUnit', 'BusinessUnitInput', {
        code,
        name,
        divisionKind: code === 'SVC' ? 'service' : 'install',
        glClassCode: 'GL-' + code,
        monthlyRevenueGoalMinor: goal,
      })
    ).id;
  const service = await division('HVAC Service', 'SVC', '20000'),
    install = await division('HVAC Install', 'INS', '10000');
  const divisions = (await graph('{listBusinessUnits{id code glClassCode}}')).listBusinessUnits;
  assert.deepEqual(
    divisions.map((u: { glClassCode: string }) => u.glClassCode),
    ['GL-INS', 'GL-SVC'],
  );
  for (const m of [near, expired, missing]) await assign('member', m.id, service);
  await assign('member', far.id, install);
  await sql("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Client','person')", client);
  for (const [p, lon] of [
    [site, -74],
    [nearSite, -74.002],
    [farSite, -74.18],
  ])
    await sql(
      `INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code,location)
      VALUES($1,$2,$3,'1 Main','New York','US',ST_SetSRID(ST_MakePoint($4,40.7),4326))`,
      p,
      client,
      lon,
    );
  async function quote(memberId: string, won: boolean, value: number, bu: string) {
    const key = uuid();
    await sql(
      `INSERT INTO quotes(tenant_id,id,client_id,property_id,quote_number,currency,status,salesperson_id,issued_at,approved_at)
      VALUES($1,$2,$3,$4,$5,'USD',$6,$7,'2026-11-01T14:00Z',$8)`,
      key,
      client,
      site,
      key,
      won ? 'approved' : 'awaiting_response',
      memberId,
      won ? '2026-11-02T14:00Z' : null,
    );
    await sql(
      `INSERT INTO quote_revisions(tenant_id,quote_id,revision,render_input,grand_total_minor,currency,created_at)
      VALUES($1,$2,1,'{}',$3,'USD','2026-11-01T14:00Z')`,
      key,
      value,
    );
    await assign('quote', key, bu);
    return key;
  }
  const q = await quote(near.id, true, 10000, service);
  await quote(far.id, true, 4000, install);
  await quote(far.id, false, 6000, install);
  const job = (
    await graph('mutation($i:ConvertQuoteInput!){convertQuoteToJob(input:$i){jobId}}', {
      requestId: uuid(),
      quoteId: q,
      expectedRevision: 1,
    })
  ).convertQuoteToJob.jobId;
  assert.equal(
    (await sql('SELECT business_unit_id FROM jobs WHERE tenant_id=$1 AND id=$2', job)).rows[0].business_unit_id,
    service,
  );
  const other = uuid();
  await sql(
    "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,2,'recurring','Installs','active','USD')",
    other,
    client,
    site,
  );
  await assign('job', other, install);
  const fields =
    'businessUnitId invoicedRevenueMinor collectedRevenueMinor materialCostMinor laborCostMinor expensesMinor grossProfitMinor grossMarginPct quoteConversionPct averageTicketMinor goalAttainmentPct';
  const report = 'query($i:DivisionalPnlFilter!){divisionalPnlReport(input:$i){' + fields + '}}';
  const month = { startDate: '2026-11-01', endDate: '2026-11-30' };
  await suite.test('posted sales, collections, historical costs and division-specific goals', async () => {
    const db = await app.connect();
    try {
      await db.query('BEGIN');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
      for (const [jobId, price, cost, bu] of [
        [job, '10000', '2000', service],
        [other, '4000', '400', install],
      ] as const) {
        const invoice = await issueInvoiceDocument(db, {
          tenantId: t,
          memberId: owner.id,
          clientId: client,
          propertyId: site,
          jobId,
          sourceKey: uuid(),
          issuedOn: '2026-11-03',
          dueOn: '2026-12-03',
          currency: 'USD',
          publish: false,
          lines: [
            { description: 'Parts', quantity: '1', unitPriceMinor: price, unitCostMinor: cost, taxable: false },
          ],
        });
        assert.equal(
          (await db.query('SELECT business_unit_id FROM invoices WHERE tenant_id=$1 AND id=$2', [t, invoice.id]))
            .rows[0].business_unit_id,
          bu,
        );
        if (jobId === job)
          await recordInvoicePayment(db, {
            tenantId: t,
            memberId: owner.id,
            commandId: uuid(),
            invoiceId: invoice.id,
            amountMinor: '3000',
            method: 'cash',
            receivedOn: '2026-11-04',
          });
      }
      await db.query('COMMIT');
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
    const inv = (await sql('SELECT id FROM invoices WHERE tenant_id=$1 AND business_unit_id=$2', install)).rows[0]
      .id;
    await assign('invoice', inv, install);
    const category = (
      await sql(
        "INSERT INTO time_categories(tenant_id,code,label,is_payable) VALUES($1,'visit','Visit',true) ON CONFLICT(tenant_id,code) DO UPDATE SET label='Visit' RETURNING id",
      )
    ).rows[0].id;
    await sql(
      `INSERT INTO labor_rates(tenant_id,member_id,effective_at,hourly_minor,currency)
      VALUES($1,$2,'2026-10-01',600,'USD'),($1,$2,'2026-11-06',9000,'USD')`,
      near.id,
    );
    await sql(
      `INSERT INTO time_entries(tenant_id,job_id,member_id,category_id,label_snapshot,is_payable,source,started_at,ended_at,frozen_hourly_minor,currency)
      VALUES($1,$2,$3,$4,'Visit',true,'manual','2026-11-05T12:00Z','2026-11-05T14:00Z',600,'USD')`,
      job,
      near.id,
      category,
    );
    const exp = (
      await write('saveExpenseCategory', 'WorkExpenseCategory', { code: 'PART', name: 'Parts delivery' }, '')
    ).id;
    await write(
      'recordJobExpense',
      'WorkExpenseInput',
      {
        jobId: job,
        workerId: near.id,
        categoryId: exp,
        amountMinor: '300',
        title: 'Delivery',
        expenseOn: '2026-11-03',
        reimbursable: false,
      },
      '',
    );
    const rows = (await graph(report, month)).divisionalPnlReport;
    assert.deepEqual(rows, [
      {
        businessUnitId: install,
        invoicedRevenueMinor: '4000',
        collectedRevenueMinor: '0',
        materialCostMinor: '400',
        laborCostMinor: '0',
        expensesMinor: '0',
        grossProfitMinor: '3600',
        grossMarginPct: 90,
        quoteConversionPct: 50,
        averageTicketMinor: '4000',
        goalAttainmentPct: 40,
      },
      {
        businessUnitId: service,
        invoicedRevenueMinor: '10000',
        collectedRevenueMinor: '3000',
        materialCostMinor: '2000',
        laborCostMinor: '1200',
        expensesMinor: '300',
        grossProfitMinor: '6500',
        grossMarginPct: 65,
        quoteConversionPct: 100,
        averageTicketMinor: '10000',
        goalAttainmentPct: 50,
      },
    ]);
    const [redacted] = (await graph(report, { ...month, businessUnitId: service }, manager.token))
      .divisionalPnlReport;
    assert.equal(redacted.invoicedRevenueMinor, '10000');
    for (const field of [
      'grossMarginPct',
      'grossProfitMinor',
      'materialCostMinor',
      'laborCostMinor',
      'expensesMinor',
    ])
      assert.equal(redacted[field], null);
    await graph(report, month, near.token, 'FORBIDDEN');
    await sql(
      "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by) VALUES($1,$2,'margin','read','deny',$2)",
      owner.id,
    );
    const hidden = (await graph(report, { ...month, businessUnitId: service })).divisionalPnlReport[0];
    assert.equal(hidden.grossProfitMinor, null);
    await sql(
      "DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='margin'",
      owner.id,
    );
  });

  const targetDay = '2026-11-09';
  for (const m of [near, far, expired, missing])
    await sql(
      "INSERT INTO dispatch_worker_hours(tenant_id,member_id,weekday,local_start,local_end,timezone) VALUES($1,$2,1,'08:00','17:00','America/New_York')",
      m.id,
    );
  async function visit(
    jobId: string,
    memberId: string,
    property: string,
    start: string,
    end: string,
    slot?: number,
  ) {
    const item = uuid();
    await sql(
      `INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state)
      VALUES($1,$2,'visit','Service',$3,$4,($4::date+$5::time) AT TIME ZONE 'America/New_York',($4::date+$6::time) AT TIME ZONE 'America/New_York',
      extract(epoch FROM $6::time-$5::time)/60,'America/New_York','open')`,
      item,
      property,
      targetDay,
      start,
      end,
    );
    const result = await sql(
      'INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4) RETURNING id',
      jobId,
      item,
      slot ?? null,
    );
    await sql(
      'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
      item,
      memberId,
    );
    return result.rows[0].id;
  }
  const rank =
    'query($i:DispatchAssignmentInput!){recommendDispatchAssignments(input:$i){memberId eligible score reasons driveMinutes breakdown{businessUnit closingRate averageTicket proximity workload}}}';
  const window = { jobId: job, targetDay, windowStart: '11:00', windowEnd: '12:00' };
  await suite.test(
    'skill and certification gates, historical performance, routing and workload scores',
    async () => {
      for (const m of [near, far, expired])
        await write('upsertMemberSkill', 'MemberSkillInput', {
          memberId: m.id,
          skillKey: 'EPA-608',
          label: 'Refrigerant handling',
          proficiency: 4,
          certificationNumber: 'HV-' + m.id,
          expiresOn: m === expired ? '2026-11-08' : '2026-11-09',
        });
      const expiring = (
        await graph('query($i:MemberSkillFilter!){listMemberSkills(input:$i){memberId}}', {
          expiresBy: '2026-11-08',
        })
      ).listMemberSkills;
      assert.deepEqual(expiring, [{ memberId: expired.id }]);
      await write('setJobRequiredSkills', 'JobSkillsInput', {
        jobId: job,
        skills: [{ skillKey: 'EPA-608', minProficiency: 3, requireValidCertification: true }],
      });
      await visit(other, near.id, nearSite, '09:00', '10:00');
      await visit(other, far.id, farSite, '08:00', '10:00');
      const rows = (await graph(rank, window)).recommendDispatchAssignments;
      assert.deepEqual(
        rows.filter((r: { eligible: boolean }) => r.eligible).map((r: { memberId: string }) => r.memberId),
        [near.id, far.id],
      );
      const [best, next] = rows;
      assert.deepEqual(
        [best.breakdown.businessUnit, best.breakdown.closingRate, best.breakdown.averageTicket],
        [25, 25, 15],
      );
      assert.deepEqual(
        [next.breakdown.businessUnit, next.breakdown.closingRate, next.breakdown.averageTicket],
        [0, 12.5, 6],
      );
      assert(
        best.driveMinutes < next.driveMinutes &&
          best.breakdown.proximity > next.breakdown.proximity &&
          best.breakdown.workload > next.breakdown.workload,
      );
      assert(Math.abs(best.score - Object.values<number>(best.breakdown).reduce((a, b) => a + b, 0)) < 0.01);
      assert.deepEqual(rows.find((r: { memberId: string }) => r.memberId === expired.id).reasons, [
        'Expired certification: EPA-608',
      ]);
      assert.deepEqual(rows.find((r: { memberId: string }) => r.memberId === missing.id).reasons, [
        'Missing skill: EPA-608',
      ]);
    },
  );
  await suite.test(
    'booked visits consume actual staffed capacity and overlapping assignments are excluded',
    async () => {
      await write('saveCapacityBucket', 'CapacityBucketInput', {
        businessUnitId: service,
        dayOfWeek: 1,
        windowStart: '11:00',
        windowEnd: '13:00',
        maxJobs: 2,
        maxMinutes: 120,
      });
      const read = async (durationMinutes = 60) =>
        (
          await graph(
            'query($i:CapacityAvailabilityInput!){evaluateCapacityAvailability(input:$i){bookedJobs bookedMinutes availableJobs availableMinutes utilizationPct bookable}}',
            { businessUnitId: service, date: targetDay, durationMinutes, jobId: job },
          )
        ).evaluateCapacityAvailability[0];
      assert.deepEqual(await read(), {
        bookedJobs: 0,
        bookedMinutes: 0,
        availableJobs: 2,
        availableMinutes: 120,
        utilizationPct: 0,
        bookable: true,
      });
      // A visit for another division splits the only certified technician's window.
      const interruption = await visit(other, near.id, nearSite, '11:45', '12:15');
      const fragmented = await read();
      assert.equal(fragmented.bookedJobs, 0);
      assert.equal(fragmented.availableMinutes, 90);
      assert.equal(fragmented.availableJobs, 0);
      assert.equal(fragmented.bookable, false);
      await sql(`UPDATE schedule_items s SET state='cancelled' FROM visits v
        WHERE v.tenant_id=$1 AND v.id=$2 AND (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)`, interruption);
      const visitId = await visit(job, near.id, site, '11:00', '12:00', 1);
      assert.deepEqual(await read(), {
        bookedJobs: 1,
        bookedMinutes: 60,
        availableJobs: 1,
        availableMinutes: 60,
        utilizationPct: 50,
        bookable: true,
      });
      assert.equal((await read(90)).bookable, false);
      const recommendation = async (input: object) =>
        (await graph(rank, input)).recommendDispatchAssignments.find(
          (r: { memberId: string }) => r.memberId === near.id,
        );
      assert.deepEqual((await recommendation(window)).reasons, ['Conflicting scheduled appointment']);
      assert.equal((await recommendation({ ...window, visitId })).eligible, true);
      await visit(job, near.id, site, '12:00', '13:00', 2);
      assert.deepEqual(await read(), {
        bookedJobs: 2,
        bookedMinutes: 120,
        availableJobs: 0,
        availableMinutes: 0,
        utilizationPct: 100,
        bookable: false,
      });
    },
  );
  await suite.test('crew leads see their assigned jobs and current crew only', async () => {
    const lead = await member('Lead', 'crew_lead', true),
      crew = uuid();
    await sql("INSERT INTO crews(tenant_id,id,name) VALUES($1,$2,'Service crew')", crew);
    await sql(
      'INSERT INTO crew_memberships(tenant_id,crew_id,member_id,joined_at) VALUES($1,$2,$3,now()),($1,$2,$4,now())',
      crew,
      lead.id,
      near.id,
    );
    await sql('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)', job, lead.id);
    assert.deepEqual((await graph('{listMemberSkills{memberId}}', {}, lead.token)).listMemberSkills, [
      { memberId: near.id },
    ]);
    const rows = (await graph(rank, window, lead.token)).recommendDispatchAssignments;
    assert.deepEqual(rows.map((r: { memberId: string }) => r.memberId).sort(), [near.id, lead.id].sort());
    await graph(rank, { ...window, jobId: other }, lead.token, 'FORBIDDEN');
    await graph('{listCapacityBuckets{id}}', {}, lead.token, 'FORBIDDEN');
  });
});
