import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { financialResolvers } from '../../services/api/src/financial.ts';
import { withStaffContext, type ApiContext } from '../../services/api/src/staff-context.ts';
import { financialViewer, staffBillingHome } from '../../packages/domains/src/financial-staff.ts';

test('billing returns ordered pages and evaluates scoped invoices against one policy and assignment snapshot', async () => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const tenant = randomUUID(),
    client = randomUUID(),
    property = randomUUID();
  const jobs = [randomUUID(), randomUUID()];
  const owner = randomUUID(),
    manager = randomUUID(),
    actors: ApiContext[] = [];
  try {
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Billing scope','US','USD')",
      [tenant],
    );
    for (const [member, role] of [
      [owner, 'owner'],
      [manager, 'manager'],
    ] as const) {
      const identity = randomUUID(),
        session = randomUUID();
      await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
        identity,
        identity + '@example.test',
      ]);
      await admin.query(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,$4,$4,'active')",
        [tenant, member, identity, role],
      );
      await admin.query(
        `INSERT INTO access_sessions(tenant_id,id,member_id,generation,device_ref,authenticated_at,expires_at,access_digest)
        VALUES($1,$2,$3,1,'billing test',now(),now()+interval '1 day',digest(($2::uuid)::text,'sha256'))`,
        [tenant, session, member],
      );
      actors.push({
        actor: {
          tenantId: tenant,
          identityId: identity,
          memberId: member,
          sessionId: session,
          roleKey: role,
        },
        appPool: app,
        transport: 'authenticated_service',
      });
    }
    await admin.query(
      `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
      VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL),49900)`,
      [tenant],
    );
    await admin.query(
      `INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by)
      VALUES($1,$2,'invoices','read','assigned','allow',$3)`,
      [tenant, manager, owner],
    );
    await admin.query(
      `INSERT INTO clients(tenant_id,id,display_name,kind,created_by) VALUES($1,$2,'Customer','person',$3)`,
      [tenant, client, owner],
    );
    await admin.query(
      `INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code)
      VALUES($1,$2,$3,'Service road','Sample City','US')`,
      [tenant, property, client],
    );
    for (const [n, id] of jobs.entries()) {
      await admin.query(
        `INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,title,kind,status,currency,created_by)
        VALUES($1,$2,$3,$4,$5,'Service','one_off','closed','USD',$6)`,
        [tenant, id, client, property, n + 1, owner],
      );
    }
    await admin.query('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)', [
      tenant,
      jobs[0],
      manager,
    ]);
    await admin.query(
      `INSERT INTO invoices(tenant_id,number,client_id,property_id,state,currency,subtotal_minor,issued_on,due_on,created_by)
      SELECT $1,lpad(n::text,4,'0'),$2,$3,'issued','USD',n*100,current_date,current_date+30,$4 FROM generate_series(1,503)n`,
      [tenant, client, property, owner],
    );
    for (const [number, job] of [
      ['0503', jobs[0]],
      ['0001', jobs[0]],
      ['0001', jobs[1]],
    ]) {
      await admin.query(
        `INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint)
        SELECT tenant_id,id,$3,'none' FROM invoices WHERE tenant_id=$1 AND number=$2`,
        [tenant, number, job],
      );
    }
    const home = (ctx: ApiContext) => financialResolvers.Query.financialWorkspace(undefined, undefined, ctx);
    const numbers = (data: Awaited<ReturnType<typeof home>>) =>
      data.invoices.map((i: { number: string }) => i.number);
    const api = financialResolvers.Query;
    const page = (ctx: ApiContext, input: Parameters<typeof api.financialInvoicePage>[1]['input']) =>
      api.financialInvoicePage(undefined, { input }, ctx);
    const totals = (ctx: ApiContext, input: Parameters<typeof api.financialInvoiceTotals>[1]['input']) =>
      api.financialInvoiceTotals(undefined, { input }, ctx);
    const assertList = async (ctx: ApiContext) => {
      const full = await home(ctx);
      const expected = new Map(full.invoices.map((row) => [row.id, row]));
      let after: string | null = null;
      const seen: string[] = [];
      do {
        const result = await page(ctx, { first: 91, after: after ?? undefined });
        assert(result.items.length <= 91);
        for (const row of result.items) {
          const { clientName, ...legacy } = row;
          assert.deepEqual(legacy, expected.get(row.id));
          assert.equal(clientName, full.clients.find((c) => c.id === row.clientId)?.name ?? null);
          seen.push(row.id);
        }
        after = result.nextCursor;
      } while (after);
      assert.deepEqual(
        seen,
        full.invoices.map((x) => x.id),
      );
      const sum = await totals(ctx, {});
      assert.equal(sum.totalCount, seen.length);
      const open = full.invoices.filter((x) => x.state === 'issued' && !x.pastDue);
      assert.equal(sum.open.count, open.length);
      assert.deepEqual(
        sum.open.amounts,
        open.length
          ? [
              {
                currency: 'USD',
                amountMinor: open.reduce((n, x) => n + BigInt(x.outstandingMinor), 0n).toString(),
              },
            ]
          : [],
      );
      assert.equal(sum.overdue.count, 0);
      assert.equal(sum.recent.count, 0);
    };
    await assertList(actors[0]);
    await assertList(actors[1]);
    const firstPage = await page(actors[0], { first: 3 });
    assert.deepEqual(
      firstPage.items.map((x) => x.number),
      ['0503', '0502', '0501'],
    );
    const token = firstPage.nextCursor!;
    await assert.rejects(() => page(actors[1], { first: 3, after: token }), /cursor/i);
    await assert.rejects(() => page(actors[0], { first: 3, after: token, status: 'paid' }), /cursor/i);
    await assert.rejects(() => page(actors[0], { first: 101 }), /page size/i);
    await admin.query(
      "INSERT INTO invoices(tenant_id,number,client_id,state,currency,subtotal_minor,issued_on,due_on,created_by) VALUES($1,'NEW',$2,'issued','USD',100,current_date+1,current_date+30,$3)",
      [tenant, client, owner],
    );
    assert.deepEqual(
      (await page(actors[0], { first: 2, after: token })).items.map((x) => x.number),
      ['0500', '0499'],
    );
    await admin.query("DELETE FROM invoices WHERE tenant_id=$1 AND number='NEW'", [tenant]);
    assert.deepEqual(
      (await page(actors[0], { search: '0001 cust' })).items.map((x) => x.number),
      ['0001'],
    );
    assert.deepEqual((await page(actors[0], { search: '%' })).items, []);
    assert.equal((await totals(actors[0], { search: '0001 cust' })).totalCount, 1);
    assert.equal(
      await api.financialInvoiceDetail(undefined, { invoiceId: firstPage.items[1]!.id }, actors[1]),
      null,
    );
    const choice = (input: Parameters<typeof api.financialChoices>[1]['input'], ctx = actors[0]) =>
      api.financialChoices(undefined, { input }, ctx);
    assert.deepEqual(
      (await choice({ kind: 'clients', purpose: 'create' })).items.map((x) => x.id),
      [client],
    );
    const jobPage = await choice({ kind: 'jobs', purpose: 'progress', first: 1 });
    assert.deepEqual(
      jobPage.items.map((x) => x.id),
      [jobs[0]],
    );
    assert.deepEqual(
      (await choice({ kind: 'jobs', purpose: 'progress', first: 1, after: jobPage.nextCursor! })).items.map(
        (x) => x.id,
      ),
      [jobs[1]],
    );
    assert.equal((await choice({ kind: 'jobs', purpose: 'ready' })).totalCount, 0);
    assert.deepEqual((await choice({ kind: 'credits', clientId: client, currency: 'USD' })).items, []);
    assert.deepEqual((await choice({ kind: 'reminders' })).items, []);
    assert.deepEqual((await choice({ kind: 'visits', id: randomUUID() })).items, []);
    const ownerHome = await home(actors[0]);
    assert.deepEqual(
      numbers(ownerHome),
      Array.from({ length: 503 }, (_, i) => String(503 - i).padStart(4, '0')),
    );
    assert.equal(ownerHome.invoices[502].availableMinor, '100');
    assert(!('memberIds' in ownerHome.jobs[0]) && !('ownerId' in ownerHome.clients[0]));
    const scoped = actors[1];
    assert.deepEqual(numbers(await home(scoped)), ['0503']);
    await withStaffContext(scoped, 'read-snapshot', async (db, policy) => {
      // A committed assignment in another connection becomes visible on the next request.
      await admin.query('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)', [
        tenant,
        jobs[1],
        manager,
      ]);
      assert.deepEqual(
        numbers(await staffBillingHome(db, await financialViewer(db, { actor: scoped.actor, policy }))),
        ['0503'],
      );
    });
    assert.deepEqual(numbers(await home(scoped)), ['0503', '0001']);
    await assertList(scoped);
    // Visit assignments on a merged client contribute to its surviving client's scope.
    const survivor = randomUUID(),
      originalClient = randomUUID(),
      originalProperty = randomUUID();
    const originalJob = randomUUID(),
      visitItem = randomUUID(),
      crew = randomUUID();
    await admin.query(
      `INSERT INTO clients(tenant_id,id,display_name,kind,created_by)
      VALUES($1,$2,'Surviving customer','person',$4),($1,$3,'Original customer','person',$4)`,
      [tenant, survivor, originalClient, owner],
    );
    await admin.query('UPDATE clients SET merged_into=$2 WHERE tenant_id=$1 AND id=$3', [
      tenant,
      survivor,
      originalClient,
    ]);
    await admin.query(
      `INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code)
      VALUES($1,$2,$3,'1 Road','Sample City','US')`,
      [tenant, originalProperty, originalClient],
    );
    await admin.query(
      `INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,title,kind,status,currency,created_by)
      VALUES($1,$2,$3,$4,3,'Earlier job','one_off','closed','USD',$5)`,
      [tenant, originalJob, originalClient, originalProperty, owner],
    );
    await admin.query(
      `INSERT INTO schedule_items(tenant_id,id,kind,title,duration_minutes,tzid,state)
      VALUES($1,$2,'visit','Earlier visit',45,'Etc/UTC','open')`,
      [tenant, visitItem],
    );
    await admin.query(
      'INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,1)',
      [tenant, originalJob, visitItem],
    );
    await admin.query(
      'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
      [tenant, visitItem, manager],
    );
    await admin.query(
      `INSERT INTO invoices(tenant_id,client_id,number,state,currency,subtotal_minor,issued_on,due_on,created_by)
      VALUES($1,$2,'FAMILY','issued','USD',1200,current_date,current_date+30,$3)`,
      [tenant, survivor, owner],
    );
    assert(numbers(await home(scoped)).includes('FAMILY'));
    await assertList(scoped);
    await admin.query('DELETE FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2', [
      tenant,
      visitItem,
    ]);
    assert(!numbers(await home(scoped)).includes('FAMILY'));
    await assertList(scoped);
    await admin.query(
      "UPDATE member_permissions SET scope='crew' WHERE tenant_id=$1 AND member_id=$2 AND capability='invoices' AND action='read'",
      [tenant, manager],
    );
    await admin.query("INSERT INTO crews(tenant_id,id,name) VALUES($1,$2,'Billing crew')", [tenant, crew]);
    await admin.query(
      "INSERT INTO crew_memberships(tenant_id,crew_id,member_id,joined_at) VALUES($1,$2,$3,now()-interval '2 days')",
      [tenant, crew, manager],
    );
    await admin.query('INSERT INTO schedule_crews(tenant_id,schedule_item_id,crew_id) VALUES($1,$2,$3)', [
      tenant,
      visitItem,
      crew,
    ]);
    assert(numbers(await home(scoped)).includes('FAMILY'));
    await assertList(scoped);
    await admin.query(
      "UPDATE crew_memberships SET left_at=now()-interval '1 day' WHERE tenant_id=$1 AND crew_id=$2",
      [tenant, crew],
    );
    assert(!numbers(await home(scoped)).includes('FAMILY'));
    await assertList(scoped);
    // Ordinary issued and collected documents exercise partial, past-due and
    // rolling-receipt totals across currencies. A member whose CRM permission
    // was revoked can still read an assigned invoice but cannot search its
    // customer name or learn that name from a detail or summary response.
    await admin.query(
      `INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by)
      VALUES($1,$2,'clients','read','all','deny',$3)
      ON CONFLICT(tenant_id,member_id,capability,action) DO UPDATE SET effect='deny'`,
      [tenant, manager, owner],
    );
    await admin.query(
      "UPDATE member_permissions SET scope='assigned' WHERE tenant_id=$1 AND member_id=$2 AND capability='invoices' AND action='read'",
      [tenant, manager],
    );
    const hidden = await page(scoped, { search: '0503' });
    assert.equal(hidden.items.length, 1);
    assert.equal(hidden.items[0]!.clientName, null);
    assert.deepEqual((await page(scoped, { search: 'customer' })).items, []);
    assert.equal((await totals(scoped, { search: 'customer' })).totalCount, 0);
    const dates = (
      await admin.query(
        `SELECT current_date::text today,(current_date-10)::text issued,(current_date-1)::text overdue`,
      )
    ).rows[0]!;
    const issue = (currency: string) =>
      financialResolvers.Mutation.issueFinancialInvoice(
        undefined,
        {
          input: {
            commandId: randomUUID(),
            clientId: client,
            issuedOn: dates.issued,
            dueOn: dates.overdue,
            currency,
            lines: [{ description: 'Meter repair', quantity: '1', unitPriceMinor: '10000', taxable: false }],
          },
        },
        actors[0],
      );
    const usd = await issue('USD'),
      cad = await issue('CAD');
    const receive = (invoiceId: string, amountMinor: string) =>
      financialResolvers.Mutation.recordFinancialPayment(
        undefined,
        {
          input: {
            commandId: randomUUID(),
            invoiceId,
            amountMinor,
            receivedOn: dates.today,
            method: 'cash',
          },
        },
        actors[0],
      );
    await receive(usd.id, '900');
    await receive(cad.id, '1300');
    const partial = await page(actors[0], { status: 'partially paid', clientId: client });
    assert.deepEqual(new Set(partial.items.map((x) => x.id)), new Set([usd.id, cad.id]));
    const partialTotals = await totals(actors[0], { status: 'partially paid', clientId: client });
    assert.equal(partialTotals.totalCount, 2);
    assert.deepEqual(partialTotals.overdue, {
      count: 2,
      amounts: [
        { currency: 'CAD', amountMinor: '8700' },
        { currency: 'USD', amountMinor: '9100' },
      ],
    });
    assert.deepEqual(partialTotals.recent, {
      count: 2,
      amounts: [
        { currency: 'CAD', amountMinor: '1300' },
        { currency: 'USD', amountMinor: '900' },
      ],
    });
    assert.equal((await totals(actors[0], { currency: 'CAD', status: 'past due' })).totalCount, 1);
    await admin.query(
      "INSERT INTO invoices(tenant_id,number,client_id,state,currency,subtotal_minor,created_by) VALUES($1,'Undated draft',$2,'draft','USD',1900,$3)",
      [tenant, client, owner],
    );
    assert.equal((await page(actors[0], { status: 'delivery', first: 1 })).items[0]!.number, 'Undated draft');
    assert.equal((await page(actors[0], { search: 'Undated draft' })).items[0]!.state, 'draft');
    assert.equal((await totals(actors[0], { status: 'draft' })).open.count, 0);
    assert.equal((await totals(actors[0], { status: 'draft' })).totalCount, 1);
    assert.equal((await page(actors[0], { status: 'draft' })).items[0]!.number, 'Undated draft');
    const draft = (await page(actors[0], { status: 'delivery', first: 1 })).items[0]!;
    assert.equal((await api.financialInvoiceDetail(undefined, { invoiceId: draft.id }, actors[0]))?.state, 'draft');
    assert.equal(
      (await api.financialInvoiceDetail(undefined, { invoiceId: draft.id, delivery: true }, actors[0]))!
        .number,
      'Undated draft',
    );
    const reminder = randomUUID();
    await admin.query(
      `INSERT INTO billing_reminders(tenant_id,id,job_id,kind,occurrence_key,due_at) VALUES($1,$2,$3,'job_complete',$4,now()-interval '1 minute')`,
      [tenant, reminder, originalJob, 'completion-' + reminder],
    );
    const openReminder = (await choice({ kind: 'reminders', id: reminder })).items[0]!;
    assert.equal(openReminder.id, reminder);
    assert.equal(openReminder.moreVisits, false);
    assert.equal(openReminder.visits.length, 1);
    assert.deepEqual((await choice({ kind: 'visits', id: reminder, first: 1 })).items, openReminder.visits);
    const signedInvoice = await financialResolvers.Mutation.issueFinancialInvoice(undefined,{input:{
      commandId:randomUUID(),clientId:client,issuedOn:dates.today,currency:'USD',discountBps:1000,
      lines:[{description:'Repair',quantity:'1',unitPriceMinor:'10000',taxable:true,taxRateBps:1000,discountBps:2000},
        {description:'Courtesy',quantity:'1',unitPriceMinor:'-300',taxable:false},
        {description:'Allowance',quantity:'1',unitPriceMinor:'-100',taxable:false}]}}, actors[0]);
    assert.equal(signedInvoice.totalMinor,'7520');
    assert.deepEqual((await admin.query(`SELECT d.basis_points, d.applied_minor::text amount FROM invoice_discounts d WHERE d.tenant_id=$1 AND d.invoice_id=$2 ORDER BY d.basis_points`,[tenant,signedInvoice.id])).rows,
      [{basis_points:1000,amount:'800'},{basis_points:2000,amount:'2000'}]);
    const recurringJob = randomUUID(), schedule = randomUUID();
    await admin.query(`INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,title,kind,status,currency,created_by)
      VALUES($1,$2,$3,$4,377,'Manual monthly service','recurring','active','USD',$5)`,[tenant,recurringJob,client,property,owner]);
    await admin.query(`INSERT INTO billing_schedules(tenant_id,id,job_id,mode,fixed_amount_minor,rrule,tzid,anchor_date,next_bill_at,autocollect,authorized_by)
      VALUES($1,$2,$3,'periodic',12750,'FREQ=MONTHLY','UTC',current_date-1,current_date-1,false,$4)`,[tenant,schedule,recurringJob,owner]);
    const manual = (await choice({ kind:'reminders', search:'Manual monthly' })).items[0]!;
    assert.equal(manual.jobId, recurringJob);
    assert.deepEqual(manual.visits, []);
    const prepare = (commandId: string) => financialResolvers.Mutation.prepareInvoiceBatch(undefined,
      {input:{commandId,reminderIds:[manual.id],consolidate:false,issuedOn:dates.today}},actors[0]);
    const commandId = randomUUID();
    const [first, again] = await Promise.all([prepare(commandId),prepare(commandId)]);
    assert.deepEqual(again, first);
    assert.equal(first.invoices[0]!.totalMinor, '12750');
    assert.equal(first.invoices[0]!.state, 'draft');
    await assert.rejects(()=>prepare(randomUUID()),/no longer ready/);
    assert.deepEqual((await choice({ kind:'reminders', search:'Manual monthly' })).items, []);
    const cycle = (await admin.query(`SELECT h.manual,b.next_bill_at>now() AS advanced,
       NOT EXISTS(SELECT FROM recurring_charge_dispatch d WHERE d.tenant_id=h.tenant_id AND d.cycle_id=h.id) uncharged
       FROM recurring_invoice_cycles h JOIN billing_schedules b ON(b.tenant_id,b.id)=(h.tenant_id,h.schedule_id)
       WHERE h.tenant_id=$1 AND h.invoice_id=$2`,[tenant,first.invoices[0]!.id])).rows;
    assert.deepEqual(cycle,[{manual:true,advanced:true,uncharged:true}]);
    // Reconfiguring the anchor to the billed date cannot recreate an already invoiced period.
    await admin.query('UPDATE billing_schedules SET next_bill_at=current_date-1 WHERE tenant_id=$1 AND id=$2',[tenant,schedule]);
    assert.equal((await admin.query('SELECT next_bill_at>now() advanced FROM billing_schedules WHERE tenant_id=$1 AND id=$2',[tenant,schedule])).rows[0].advanced,true);
    assert.deepEqual((await choice({ kind:'reminders', search:'Manual monthly' })).items, []);
    // Two visits on a single day are distinct cycles, with snapshots captured at completion.
    await admin.query('UPDATE billing_schedules SET stopped_at=now() WHERE tenant_id=$1 AND id=$2',[tenant,schedule]);
    await admin.query(`INSERT INTO billing_schedules(tenant_id,id,job_id,mode,tzid,anchor_date,configured_at,autocollect,authorized_by)
      VALUES($1,$2,$3,'per_visit','UTC',current_date-1,now()-interval '1 day',false,$4)`,[tenant,randomUUID(),recurringJob,owner]);
    for(const amount of ['4300','2700']) {
      const visit=randomUUID(), item=randomUUID();
      await admin.query(`INSERT INTO schedule_items(tenant_id,id,kind,title,duration_minutes,tzid,state) VALUES($1,$2,'visit','Complete',30,'UTC','open')`,[tenant,item]);
      await admin.query(`INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,completed_at) VALUES($1,$2,$3,$4,now())`,[tenant,visit,recurringJob,item]);
      await admin.query(`INSERT INTO job_visit_earnings(tenant_id,job_id,visit_id,completed_at,currency,revenue_minor,line_cost_minor)
        VALUES($1,$2,$3,now(),'USD',$4,500)`,[tenant,recurringJob,visit,amount]);
    }
    const visitsToBill=(await choice({kind:'reminders',search:'Manual monthly'})).items;
    assert.equal(visitsToBill.length,2);
    const visitBatch=await financialResolvers.Mutation.prepareInvoiceBatch(undefined,
      {input:{commandId:randomUUID(),reminderIds:visitsToBill.map(r=>r.id),consolidate:false,issuedOn:dates.today}},actors[0]);
    assert.deepEqual(visitBatch.invoices.map(v=>v.totalMinor).sort(),['2700','4300']);
    assert.deepEqual((await choice({kind:'reminders',search:'Manual monthly'})).items,[]);
    await admin.query('UPDATE access_sessions SET revoked_at=now() WHERE tenant_id=$1 AND id=$2', [
      tenant,
      scoped.actor.sessionId,
    ]);
    await assert.rejects(() => home(scoped), /session is no longer active/i);
    await assert.rejects(() => page(scoped, {}), /session is no longer active/i);
  } finally {
    await Promise.all([admin.end(), app.end()]);
  }
});
