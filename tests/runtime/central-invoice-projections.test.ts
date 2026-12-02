import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { postJournal } from '../../packages/domains/src/financial-ledger.ts';

test('Central invoice totals, ordered export and keyset pages agree with the scoped settlement ledger', async () => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const application = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const admin = await fixture.connect(),
    app = await application.connect();
  const hq = uuid(),
    location = uuid(),
    other = uuid(),
    identity = uuid(),
    member = uuid(),
    session = uuid();
  const unit = uuid(),
    denied = uuid(),
    membership = uuid(),
    customer = uuid(),
    invoice = uuid();
  const writtenOff = uuid(),
    reverted = uuid(),
    cad = uuid(),
    voided = uuid();
  const q = (sql: string, args: unknown[]) => admin.query(sql, args);
  try {
    await admin.query('BEGIN');
    for (const tenant of [hq, location, other])
      await q(
        "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Projection fixture','US','USD')",
        [tenant]
      );
    await q(
      "INSERT INTO subscriptions(tenant_id,plan,state,commitment,included_seats,valid_during,regular_monthly_equivalent) VALUES($1,'Connect','paid','month_to_month',5,tstzrange(now()-interval '1 day',NULL),19900)",
      [hq]
    );
    await q('INSERT INTO identities(id,email) VALUES($1,$2)', [identity, identity + '@example.test']);
    await q(
      "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name,activated_at) VALUES($1,$2,$3,'owner','active','Report owner',now())",
      [hq, member, identity]
    );
    await q(
      "INSERT INTO access_sessions(tenant_id,id,member_id,generation,device_ref,authenticated_at,expires_at,access_digest) VALUES($1,$2,$3,1,'test',now(),now()+interval '1 hour',digest($2::uuid::text,'sha256'))",
      [hq, session, member]
    );
    await q(
      "INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during) VALUES($1,'test-central','central',tstzrange(now()-interval '1 day',NULL))",
      [hq]
    );
    for (const [id, tenant] of [
      [unit, location],
      [denied, other],
    ])
      await q(
        "INSERT INTO central_units(tenant_id,id,location_id,inviter_id,consented_by,invite_expires_at,accepted_at,name) VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now(),'Unit')",
        [hq, id, tenant, member, identity]
      );
    await q(
      "INSERT INTO central_memberships(tenant_id,id,member_id,invited_by,state,can_view_finances) VALUES($1,$2,$3,$3,'active',true)",
      [hq, membership, member]
    );
    await q('INSERT INTO central_member_units(tenant_id,membership_id,unit_id) VALUES($1,$2,$3)', [
      hq,
      membership,
      unit,
    ]);
    for (const tenant of [location, other])
      await q(
        "INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at) VALUES($1,$2,'person','Projection customer','client',now())",
        [tenant, customer]
      );

    const createInvoice = (
      tenant: string,
      id: string,
      state: string,
      currency: string,
      issued: string,
      subtotal: number
    ) =>
      q(
        'INSERT INTO invoices(tenant_id,id,number,client_id,state,currency,issued_on,due_on,subtotal_minor) VALUES($1,$2,$2::uuid::text,$3,$4,$5,$6,$6,$7)',
        [tenant, id, customer, state, currency, issued, subtotal]
      );
    await createInvoice(location, invoice, 'issued', 'USD', '2024-01-01', 9000);
    await createInvoice(location, writtenOff, 'written_off', 'USD', '2024-02-01', 4000);
    await createInvoice(location, voided, 'void', 'USD', '2024-03-01', 5000);
    await createInvoice(location, reverted, 'reverted', 'USD', '2024-04-01', 3000);
    await createInvoice(location, cad, 'issued', 'CAD', '2024-12-31', 1300);
    await createInvoice(location, uuid(), 'issued', 'USD', '2025-01-01', 80);
    // Tenant-local primary keys permit the same invoice and customer IDs in a second unit.
    await createInvoice(other, invoice, 'issued', 'USD', '2024-01-01', 7800);

    const journal = (amount: number, reversalOf?: string) =>
      postJournal(admin, {
        tenantId: location,
        key: uuid(),
        document: invoice,
        event: 'test.projection',
        date: '2025-02-01',
        currency: 'USD',
        memo: 'Projection test posting',
        reversalOf,
        lines: [
          { account: 'cash_receipts', amount: BigInt(amount) },
          { account: 'accounts_receivable', amount: -BigInt(amount) },
        ],
      });
    for (const amount of [1750, 3250]) {
      const payment = uuid(),
        allocation = uuid(),
        entry = await journal(amount);
      await q(
        "INSERT INTO payments(tenant_id,id,client_id,currency,principal_minor,method,posted_entry_id,received_at) VALUES($1,$2,$3,'USD',$4,'cash',$5,now())",
        [location, payment, customer, amount, entry]
      );
      await q(
        "INSERT INTO payment_allocations(tenant_id,id,payment_id,invoice_id,client_id,currency,amount_minor,entry_id) VALUES($1,$2,$3,$4,$5,'USD',$6,$7)",
        [location, allocation, payment, invoice, customer, amount, entry]
      );
      if (amount === 1750) {
        for (const [minor, state] of [
          [75, 'settled'],
          [125, 'settled'],
          [300, 'submitted'],
        ] as const)
          await q(
            'INSERT INTO refunds(tenant_id,payment_id,allocation_id,principal_minor,state,entry_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7)',
            [
              location,
              payment,
              allocation,
              minor,
              state,
              state === 'settled' ? await journal(-minor) : null,
              uuid(),
            ]
          );
      }
    }
    for (const amount of [750, 250]) {
      const credit = uuid(),
        entry = await journal(amount);
      await q(
        "INSERT INTO client_credits(tenant_id,id,client_id,kind,currency,original_minor,entry_id) VALUES($1,$2,$3,'account_credit','USD',$4,$5)",
        [location, credit, customer, amount, entry]
      );
      await q(
        "INSERT INTO credit_applications(tenant_id,credit_id,invoice_id,client_id,currency,amount_minor,entry_id) VALUES($1,$2,$3,$4,'USD',$5,$6)",
        [location, credit, invoice, customer, amount, entry]
      );
      if (amount === 250)
        await q('UPDATE credit_applications SET release_entry_id=$3 WHERE tenant_id=$1 AND credit_id=$2', [
          location,
          credit,
          await journal(-amount, entry),
        ]);
    }
    const program = uuid(),
      referred = uuid(),
      property = uuid(),
      job = uuid(),
      reward = uuid();
    await q(
      "INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at) VALUES($1,$2,'person','Referred customer','client',now())",
      [location, referred]
    );
    await q(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'1 Main St','Boston','US')",
      [location, property, referred]
    );
    await q(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,1,'one_off','Referral job','closed','USD')",
      [location, job, referred, property]
    );
    await q(
      "INSERT INTO referral_programs(tenant_id,id,reward_kind,reward_minor,currency,effective_at) VALUES($1,$2,'fixed',100,'USD',now())",
      [location, program]
    );
    await q(
      "INSERT INTO referral_credits(tenant_id,id,program_id,referrer_id,referred_id,qualifying_job_id,earned_at,currency,reward_minor) VALUES($1,$2,$3,$4,$5,$6,now(),'USD',100)",
      [location, reward, program, customer, referred, job]
    );
    const redeem = (entry: string) =>
      q(
        'INSERT INTO referral_redemptions(tenant_id,credit_id,invoice_id,journal_id,amount_minor,applied_at) VALUES($1,$2,$3,$4,100,now())',
        [location, reward, invoice, entry]
      );
    const removedReward = await journal(100);
    await redeem(removedReward);
    await q(
      'UPDATE referral_redemptions SET removed_at=now(),reversal_journal_id=$3 WHERE tenant_id=$1 AND journal_id=$2',
      [location, removedReward, await journal(-100, removedReward)]
    );
    await redeem(await journal(100));
    await admin.query('COMMIT');

    await app.query('BEGIN');
    const scope = (tenant: string) => app.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const group = (tenant: string, ids: string[]) =>
      app.query(
        'SELECT invoice_id,outstanding_minor::text AS balance FROM fsm.invoice_balance_projection($1,NULL,NULL,NULL,NULL,$2) ORDER BY invoice_id',
        [tenant, ids]
      );
    await scope(location);
    assert.deepEqual(
      (await group(location, [invoice, invoice, reverted])).rows,
      [
        { invoice_id: invoice, balance: '3350' },
        { invoice_id: reverted, balance: '0' },
      ].sort((a, b) => a.invoice_id.localeCompare(b.invoice_id))
    );
    assert.equal((await group(other, [invoice])).rowCount, 0);
    assert.equal((await group(location, [])).rowCount, 0);

    await scope(hq);
    const args = [session, unit, 'invoices', '2024-01-01', '2025-01-01'];
    const totals = 'SELECT r FROM fsm.central_document_totals($1,$2,$3,$4,$5) r';
    const rows = 'SELECT r FROM fsm.central_report_rows($1,$2,$3,$4,$5) r';
    const page = 'SELECT r FROM fsm.central_document_page($1,$2,$3,$4,$5,$6,$7) r';
    const summaries = (await app.query(totals, args)).rows.map((x) => x.r);
    assert.deepEqual(summaries, [
      {
        currency: 'CAD',
        count: 1,
        subtotalMinor: '1300',
        discountMinor: '0',
        taxMinor: '0',
        totalMinor: '1300',
        balanceMinor: '1300',
      },
      {
        currency: 'USD',
        count: 3,
        subtotalMinor: '18000',
        discountMinor: '0',
        taxMinor: '0',
        totalMinor: '18000',
        balanceMinor: '3350',
      },
    ]);
    const all = (await app.query(rows, args)).rows.map((x) => x.r);
    assert.deepEqual(
      all.map((x) => [x.id, x.balanceMinor]),
      [
        [cad, '1300'],
        [voided, '0'],
        [writtenOff, '0'],
        [invoice, '3350'],
      ]
    );
    assert.deepEqual(
      all.find((x) => x.id === invoice),
      {
        id: invoice,
        number: invoice,
        client: 'Projection customer',
        status: 'issued',
        assigned: null,
        currency: 'USD',
        issued: '2024-01-01',
        due: '2024-01-01',
        subtotalMinor: '9000',
        discountMinor: '0',
        taxMinor: '0',
        totalMinor: '9000',
        balanceMinor: '3350',
      }
    );
    const first = (await app.query(page, [...args, null, 2])).rows.map((x) => x.r);
    const second = (await app.query(page, [...args, first[1].id, 2])).rows.map((x) => x.r);
    assert.deepEqual(
      [...first, ...second],
      [...all].sort((a, b) => a.id.localeCompare(b.id))
    );
    assert.equal((await app.query(page, [...args, second[1].id, 2])).rowCount, 0);
    const cursorQuery =
      "SELECT u.id AS unit,r FROM unnest($2::uuid[]) WITH ORDINALITY u(id,n) CROSS JOIN LATERAL fsm.central_report_rows($1,u.id,$3,$4,$5) r ORDER BY u.n,r->>'id'";
    await app.query('DECLARE invoice_export NO SCROLL CURSOR FOR ' + cursorQuery, [
      session,
      [denied, unit],
      ...args.slice(2),
    ]);
    const chunk1 = await app.query('FETCH FORWARD 2 FROM invoice_export');
    const chunk2 = await app.query('FETCH FORWARD 2 FROM invoice_export');
    assert.deepEqual(
      [...chunk1.rows, ...chunk2.rows],
      [...first, ...second].map((r) => ({ unit, r }))
    );
    assert.equal((await app.query('FETCH FORWARD 2 FROM invoice_export')).rowCount, 0);
    await app.query('CLOSE invoice_export');
    for (const request of [totals, rows, page]) {
      const options = request === page ? [null, 2] : [];
      assert.equal((await app.query(request, [session, denied, ...args.slice(2), ...options])).rowCount, 0);
      assert.equal(
        (await app.query(request, [session, unit, 'invoices', '2024-01-01', '2024-01-01', ...options]))
          .rowCount,
        0
      );
    }
    await q(
      "UPDATE policy_grant_scopes SET effective_during=tstzrange(lower(effective_during),now(),'[)') WHERE tenant_id=$1 AND capability='central'",
      [hq]
    );
    for (const request of [totals, rows, page]) {
      assert.equal((await app.query(request, [...args, ...(request === page ? [null, 2] : [])])).rowCount, 0);
    }
    await app.query('COMMIT');
  } finally {
    await app.query('ROLLBACK');
    await admin.query('ROLLBACK');
    app.release();
    admin.release();
    await Promise.all([application.end(), fixture.end()]);
  }
});
