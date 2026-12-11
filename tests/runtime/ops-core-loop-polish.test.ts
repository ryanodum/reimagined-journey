import assert from 'node:assert/strict';
import { randomBytes, randomUUID as id } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { priceInvoice } from '../../packages/domains/src/financial-invoices.ts';
import { createJob, getJob, setJobStatus, type CreateInput } from '../../packages/domains/src/jobs.ts';
import type { JobContext } from '../../packages/domains/src/jobs-access.ts';
import { addOneOffVisit } from '../../packages/domains/src/jobs-visits.ts';
import { priceQuote } from '../../packages/domains/src/quote-pricing.ts';
import { reportDatasets } from '../../packages/domains/src/report-datasets.ts';
import { runReport } from '../../packages/domains/src/reporting.ts';
import { createTaxRate } from '../../packages/domains/src/tax-settings.ts';
import { approveExpense, expenseCategory, logExpense } from '../../packages/domains/src/workforce-costs.ts';
import type { IdentityPrincipal } from '../../packages/domains/src/identity.ts';
import { withStaffContext } from '../../services/api/src/staff-context.ts';

describe('Ops core loop under runtime grants', () => {
  const tenant = id(),
    client = id(),
    property = id();
  let admin: Pool, pool: Pool, owner: IdentityPrincipal, field: IdentityPrincipal;
  async function person(roleKey: IdentityPrincipal['roleKey']) {
    const actor = { tenantId: tenant, identityId: id(), sessionId: id(), memberId: id(), roleKey };
    await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      actor.identityId,
      id() + '@example.test',
    ]);
    await admin.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,$4,$4,'active')",
      [tenant, actor.memberId, actor.identityId, roleKey],
    );
    await admin.query(
      `INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at)
      VALUES($1,$2,$3,$4,'test',1,now(),now()+interval '2 hours')`,
      [tenant, actor.sessionId, actor.memberId, randomBytes(32)],
    );
    return actor;
  }
  function act<T>(actor: IdentityPrincipal, work: (db: PoolClient, ctx: JobContext) => Promise<T>) {
    return withStaffContext({ appPool: pool, transport: 'tls', actor }, true, (db, policy) =>
      work(db, { actor, policy: { ...policy, transaction: db } }),
    );
  }
  const job = (input: Partial<CreateInput> = {}) =>
    act(owner, (db, c) =>
      createJob(db, c, {
        requestId: id(),
        clientId: client,
        propertyId: property,
        kind: 'one_off',
        title: 'Scheduled service',
        ...input,
      }),
    );
  before(async () => {
    assert.ok(process.env.FSM_TEST_DATABASE_URL && process.env.FSM_DATABASE_URL);
    admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    pool = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Core loop','US','USD','America/New_York')",
      [tenant],
    );
    await admin.query(
      `INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent)
      VALUES($1,'Plus','paid','month_to_month',tstzrange(now()-interval '1 day',null),15,9900)`,
      [tenant],
    );
    owner = await person('owner');
    field = await person('field_crew');
    await admin.query(
      "INSERT INTO clients(tenant_id,id,created_by,display_name,kind) VALUES($1,$2,$3,'Client','person')",
      [tenant, client, owner.memberId],
    );
    await admin.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'1 Main','Boston','US')",
      [tenant, property, client],
    );
  });
  after(async () => {
    await Promise.all([admin?.end(), pool?.end()]);
  });

  it('defaults new profiles and mixed-tax quotes and invoices to proportional allocation', async () => {
    const qlines = [1000, 0].map((taxBps) => ({ id: id(), quantity: '1', unitPriceMinor: '1000', taxBps }));
    assert.equal(priceQuote(qlines, { globalDiscountFixedMinor: '500' }).taxMinor, '75');
    assert.equal(
      priceQuote(qlines, { globalDiscountFixedMinor: '500', discountOrder: 'exempt_first' }).taxMinor,
      '100',
    );
    const quote = id();
    await admin.query(
      "INSERT INTO quotes(tenant_id,id,client_id,property_id,quote_number,currency,status) VALUES($1,$2,$3,$4,'Q1','USD','draft')",
      [tenant, quote, client, property],
    );
    assert.equal(
      (
        await admin.query(
          'SELECT discount_order FROM document_tax_overrides WHERE tenant_id=$1 AND quote_id=$2',
          [tenant, quote],
        )
      ).rows[0].discount_order,
      'proportional',
    );
    const input = {
      tenantId: tenant,
      clientId: client,
      sourceKey: id(),
      issuedOn: '2030-03-01',
      dueOn: '2030-03-01',
      currency: 'USD',
      discountMinor: '500',
      lines: qlines.map((l) => ({
        description: 'Service',
        quantity: l.quantity,
        unitPriceMinor: l.unitPriceMinor,
        taxable: l.taxBps > 0,
        taxRateBps: l.taxBps,
      })),
    };
    const result = await act(owner, (db) => priceInvoice(db, input));
    assert.deepEqual([result.order, result.tax], ['proportional', 75n]);
    const explicit = await act(owner, (db) =>
      priceInvoice(db, { ...input, taxSnapshot: { id: null, rates: [], discount_order: 'exempt_first' } }),
    );
    assert.deepEqual([explicit.order, explicit.tax], ['exempt_first', 100n]);
    const rate = await act(owner, (db, c) =>
      createTaxRate(db, c, {
        commandId: id(),
        name: 'Sales tax',
        jurisdiction: 'State',
        percent: '10',
        effectiveOn: '2030-01-01',
      }),
    );
    assert.equal(
      (
        await admin.query('SELECT discount_order FROM tax_profiles WHERE tenant_id=$1 AND id=$2', [
          tenant,
          rate.profileId,
        ])
      ).rows[0].discount_order,
      'proportional',
    );
  });

  it('keeps every recurring occurrence, drops the entire conflicting team and preserves manual exclusion', async () => {
    const booking = {
      day: '2030-03-02',
      localTime: '08:00',
      durationMinutes: 30,
      memberIds: [field.memberId],
    };
    const blocker = await job({ visits: [booking] });
    const recurring = await job({
      kind: 'recurring',
      memberIds: [owner.memberId, field.memberId],
      pattern: {
        startsOn: '2030-03-01',
        through: '2030-03-04',
        endsOn: '2030-03-04',
        frequency: 'DAILY',
        localTime: '08:00',
        durationMinutes: 30,
      },
    });
    const series = await act(owner, (db, c) => getJob(db, c, recurring.id));
    const team = [owner.memberId, field.memberId].sort();
    assert.deepEqual(
      series.visits.map((v: { day: string; conflictException: boolean; memberIds: string[] }) => [
        v.day,
        v.conflictException,
        v.memberIds.sort(),
      ]),
      [
        ['2030-03-01', false, team],
        ['2030-03-02', true, []],
        ['2030-03-03', false, team],
        ['2030-03-04', false, team],
      ],
    );
    assert.match(series.visits[1].conflictNote, /dispatcher/);
    await assert.rejects(
      act(owner, (db, c) =>
        addOneOffVisit(db, c, { requestId: id(), jobId: blocker.id, expectedVersion: 1, visit: booking }),
      ),
      { code: '23P01' },
    );
    await act(owner, (db) =>
      db.query('INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)', [
        tenant,
        series.visits[1].scheduleItemId,
        owner.memberId,
      ]),
    );
    const resolved = await act(owner, (db, c) => getJob(db, c, recurring.id));
    assert.deepEqual([resolved.visits[1].conflictException, resolved.visits[1].conflictNote], [false, null]);
  });

  it('holds field expenses through review, posts one balanced journal on approval and none on rejection', async () => {
    const work = await job({
      memberIds: [field.memberId],
      lines: [{ description: 'Service', unitPriceMinor: '1000' }],
    });
    const cat = await act(owner, (db, c) =>
      expenseCategory(db, c, { commandId: id(), name: 'Parts', code: 'parts' }),
    );
    const input = {
      commandId: id(),
      workerId: field.memberId,
      jobId: work.id,
      categoryId: cat.id,
      amountMinor: '250',
      expenseOn: '2030-03-01',
      reimbursable: true,
      title: 'Filter',
    };
    const cost = async () =>
      (
        await admin.query('SELECT expenses FROM fsm.one_off_profit($1,$2,$3)', [
          tenant,
          work.id,
          input.expenseOn,
        ])
      ).rows[0].expenses;
    const journals = async (expense: string) =>
      (
        await admin.query(
          `SELECT e.posted,sum(l.debit_minor)::text debit,sum(l.credit_minor)::text credit,count(*)::int lines
       FROM journal_entries e LEFT JOIN journal_lines l ON(l.tenant_id,l.entry_id)=(e.tenant_id,e.id)
       WHERE e.tenant_id=$1 AND e.document_key=$2 GROUP BY e.id,e.posted`,
          [tenant, 'expense:' + expense],
        )
      ).rows;
    const held = await act(field, (db, c) => logExpense(db, c, input));
    assert.deepEqual(
      [held.approvalState, held.entryId, await cost(), await journals(held.id)],
      ['pending', null, '0', []],
    );
    const approve = { commandId: id(), expenseId: held.id };
    await assert.rejects(
      act(field, (db, c) => approveExpense(db, c, approve)),
      { code: 'FORBIDDEN' },
    );
    await Promise.all(
      [approve, { ...approve, commandId: id() }].map((i) => act(owner, (db, c) => approveExpense(db, c, i))),
    );
    assert.deepEqual(await act(owner, (db, c) => approveExpense(db, c, approve)), {
      id: held.id,
      approved: true,
    });
    assert.deepEqual(await act(field, (db, c) => logExpense(db, c, input)), held);
    assert.deepEqual(await journals(held.id), [{ posted: true, debit: '250', credit: '250', lines: 2 }]);
    assert.equal(await cost(), '250');
    assert.equal(
      (await admin.query('SELECT FROM payroll_extras WHERE tenant_id=$1 AND source_id=$2', [tenant, held.id]))
        .rowCount,
      1,
    );
    const rejected = await act(field, (db, c) => logExpense(db, c, { ...input, commandId: id() }));
    await act(owner, (db, c) =>
      approveExpense(db, c, { expenseId: rejected.id, commandId: id(), decision: 'rejected' }),
    );
    await assert.rejects(
      act(owner, (db, c) => approveExpense(db, c, { expenseId: rejected.id, commandId: id() })),
      { code: 'CONFLICT' },
    );
    assert.equal(
      (
        await admin.query(
          'SELECT expense_review_state FROM workforce_commands WHERE tenant_id=$1 AND id=$2',
          [tenant, rejected.id],
        )
      ).rows[0].expense_review_state,
      'rejected',
    );
    assert.deepEqual([await journals(rejected.id), await cost()], [[], '250']);
    const direct = await act(owner, (db, c) =>
      logExpense(db, c, { ...input, commandId: id(), reimbursable: false }),
    );
    assert.deepEqual(
      [direct.approvalState, await cost(), await journals(direct.id)],
      ['approved', '500', [{ posted: true, debit: '250', credit: '250', lines: 2 }]],
    );
    const flagged = await act(owner, (db, c) =>
      logExpense(db, c, { ...input, commandId: id(), requiresReview: true }),
    );
    assert.deepEqual(
      [flagged.approvalState, await journals(flagged.id), await cost()],
      ['pending', [], '500'],
    );
  });

  it('reports the tenant-local close date for each job kind and clears it on reopen', async () => {
    for (const kind of ['one_off', 'recurring'] as const) {
      const work = await job({ kind });
      const change = (status: string, expectedVersion: number) =>
        act(owner, (db, c) =>
          setJobStatus(db, c, { jobId: work.id, requestId: id(), expectedVersion, status }),
        );
      await change('closed', 1);
      const row = (
        await admin.query(
          `SELECT (closed_at AT TIME ZONE 'America/New_York')::date::text AS day FROM jobs WHERE tenant_id=$1 AND id=$2`,
          [tenant, work.id],
        )
      ).rows[0];
      assert.ok(row.day);
      const dataset = kind === 'one_off' ? 'one-off-jobs' : 'recurring-jobs';
      assert.doesNotMatch(reportDatasets.find((d) => d.key === dataset)!.sql, /outbox_events/);
      await act(owner, async (db, c) => {
        const report = await runReport(db, c.policy, {
          dataset,
          dateBasis: 'closed',
          from: row.day,
          to: row.day,
          columns: ['id', 'date'],
        });
        assert.ok(
          report.rows.some((r: { id: string; date: string }) => r.id === work.id && r.date === row.day),
        );
        assert.equal((await db.query('SHOW statement_timeout')).rows[0].statement_timeout, '15s');
      });
      await change('active', 2);
      assert.equal(
        (await admin.query('SELECT closed_at FROM jobs WHERE tenant_id=$1 AND id=$2', [tenant, work.id]))
          .rows[0].closed_at,
        null,
      );
    }
  });
});
