import assert from 'node:assert/strict';
import { randomUUID as id, randomBytes } from 'node:crypto';
import test from 'node:test';
import { salesFixture } from './fixtures/sales-lifecycle.ts';
import { recurringTransaction as tx } from '../../packages/domains/src/recurring-transaction.ts';
import { providerSession, sessionTransaction } from '../../packages/domains/src/provider-session.ts';
import { processMemberships } from '../../services/worker/src/memberships.ts';
import { deliverHubMail, enqueueEncryptedMail } from '../../packages/domains/src/client-hub-mail.ts';
import { splitClientRows } from '../../packages/domains/src/crm-files.ts';
import { decodeSource, parseImport } from '../../packages/domains/src/crm-file-formats.ts';
import { confirmsVisitChange } from '../../packages/domains/src/receptionist-changes.ts';
import { formatMinor } from '../../apps/central/components/money.ts';
import { draftScheduledReplenishment } from '../../packages/domains/src/replenishment.ts';
import { drainAccounting } from '../../packages/domains/src/accounting-sync.ts';
import { postJournal } from '../../packages/domains/src/financial-ledger.ts';
import { batchReady } from '../../services/worker/src/readiness.ts';

test('Central formats integer minor units at the currency exponent', () => {
  assert.match(formatMinor('12345', 'JPY'), /12,345$/);
  assert.match(formatMinor('-12345', 'KWD'), /12\.345$/);
  assert.match(formatMinor('9007199254740993123', 'USD'), /90,071,992,547,409,931\.23$/);
});
test('caller must affirm the specific appointment change', () => {
  assert.equal(confirmsVisitChange('Can you confirm what time my visit is?', 'cancel'), false);
  assert.equal(confirmsVisitChange('Yes, but do not cancel.', 'cancel'), false);
  assert.equal(confirmsVisitChange('Please cancel my appointment.', 'reschedule'), false);
  assert.equal(confirmsVisitChange('Yes, please reschedule my visit.', 'reschedule'), true);
});
test('CRM chunks fit the byte-limited importer and edited vCards retain extended metadata', () => {
  const rows = Array.from({ length: 6 }, () => ({
    clientId: id(),
    displayName: 'Original',
    customFields: JSON.stringify([{ name: 'Notes', value: '東'.repeat(170000) }]),
    tags: '[]',
    properties: '[]',
    contacts: '[]',
  }));
  for (const format of ['csv', 'vcard'] as const) {
    const parts = [...splitClientRows(rows, format)];
    assert.ok(parts.length > 1);
    assert.deepEqual(
      parts.flatMap((p) => p.ids),
      rows.map((r) => r.clientId),
    );
    for (const p of parts) {
      const bytes = decodeSource(p.content.toString('base64'));
      if (format === 'vcard') {
        const parsed = parseImport(
          Buffer.from(bytes.toString().replace('FN:Original', 'FN:Renamed')),
          format,
        );
        assert.equal(parsed[0].displayName, 'Renamed');
        assert.equal(parsed[0].customFields, rows[0].customFields);
      }
    }
  }
});

test('worker and ledger recovery at tenant scope', async (suite) => {
  const { admin, worker, t, owner, client, property, today, command, graph, wallet } =
    await salesFixture(suite);
  const q = (sql: string, ...args: unknown[]) => admin.query(sql, [t, ...args]);
  const one = async (sql: string, ...args: unknown[]) => (await q(sql, ...args)).rows[0];
  const card = await wallet('visa');
  const offer = (
    await command(
      'createMembershipOffer',
      'MembershipOfferInput',
      {
        requestId: id(),
        code: 'MONTH',
        name: 'Monthly',
        renewalPeriod: '1 month',
        currency: 'USD',
        feeMinor: '1500',
      },
      'id',
    )
  ).id;
  const enroll = async (startsOn: string) =>
    (
      await command(
        'enrollClientMembership',
        'EnrollMembershipInput',
        {
          requestId: id(),
          clientId: client,
          offerId: offer,
          startsOn,
          billInitialTerm: true,
          autoRenew: true,
          autoCharge: true,
          paymentMethodId: card,
        },
        'id',
      )
    ).id;
  const journal = (event: string, day = today, reversalOf?: string, amount = 1000n) =>
    tx(admin, t, (db) =>
      postJournal(db, {
        tenantId: t,
        key: id(),
        document: 'track4/' + t,
        event,
        date: day,
        currency: 'USD',
        memo: 'Test posting',
        reversalOf,
        lines: [
          { account: 'cash_receipts', amount: reversalOf ? -amount : amount },
          { account: 'accounts_receivable', amount: reversalOf ? amount : -amount },
        ],
      }),
    );
  async function invoice(subtotal: number, source: string = id(), issued = today, jobId?: string) {
    const entry = await journal('invoice.issued', issued);
    const row = await one(
      `INSERT INTO invoices(tenant_id,number,client_id,state,currency,issued_on,due_on,subtotal_minor,financial_source_key)
     VALUES($1,$2,$3,'draft','USD',$4,$4,$5,$6) RETURNING id`,
      id(),
      client,
      issued,
      subtotal,
      source,
    );
    if (jobId)
      await q(
        "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'test')",
        row.id,
        jobId,
      );
    await q(
      "UPDATE invoices SET state='issued',issue_entry_id=$3 WHERE tenant_id=$1 AND id=$2",
      row.id,
      entry,
    );
    return { id: row.id, entry };
  }

  await suite.test(
    'provider lease releases the financial lock and restores tenant scope after failures',
    async () => {
      const lease = id();
      await tx(worker, t, async (caller) => {
        await caller.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [t]);
        await assert.rejects(
          providerSession(
            caller,
            t,
            lease,
            async (session) => {
              assert.equal((await session.query('SELECT fsm.tenant_id() AS id')).rows[0].id, t);
              await tx(admin, t, async (finance) => {
                await finance.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE NOWAIT', [t]);
                assert.equal(
                  (
                    await finance.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired', [
                      lease,
                    ])
                  ).rows[0].acquired,
                  false,
                );
              });
              await sessionTransaction(session, async () => {
                throw new Error('provider failure');
              });
            },
            worker,
          ),
          /provider failure/,
        );
        assert.equal((await caller.query('SELECT fsm.tenant_id() AS id')).rows[0].id, t);
        assert.equal(
          (await caller.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired', [lease]))
            .rows[0].acquired,
          true,
        );
      });
    },
  );
  await suite.test(
    'backdated enrollment advances without retroactive invoices or card reservations',
    async () => {
      const { start } = await one(
        "SELECT ($2::date-interval '20 months 2 days')::date::text start FROM tenants WHERE id=$1",
        today,
      );
      const membership = await enroll(start);
      await tx(worker, t, (db) => db.query('SELECT fsm.process_membership_renewals()'));
      assert.ok(
        (
          await one(
            'SELECT renews_on::text due FROM service_memberships WHERE tenant_id=$1 AND id=$2',
            membership,
          )
        ).due >= today,
      );
      assert.equal(
        (
          await q(
            'SELECT FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2 AND (attempt_id IS NOT NULL OR invoice_id IS NOT NULL)',
            membership,
          )
        ).rowCount,
        0,
      );
      assert.equal(
        (
          await q(
            'SELECT FROM membership_renewal_events WHERE tenant_id=$1 AND membership_id=$2 AND billable AND renewal_date<$3',
            membership,
            today,
          )
        ).rowCount,
        0,
      );
    },
  );
  await suite.test('future enrollment honors explicitly requested initial-term billing', async () => {
    const { starts } = await one('SELECT ($2::date+10)::text starts FROM tenants WHERE id=$1', today);
    const result = await command(
      'enrollClientMembership',
      'EnrollMembershipInput',
      {
        requestId: id(),
        clientId: client,
        offerId: offer,
        startsOn: starts,
        billInitialTerm: true,
        autoCharge: false,
      },
      'id',
    );
    const cycle = await one(
      'SELECT b.invoice_id,i.issued_on::text AS day FROM membership_billing_cycles b JOIN invoices i ON (i.tenant_id,i.id)=(b.tenant_id,b.invoice_id) WHERE b.tenant_id=$1 AND b.membership_id=$2',
      result.id,
    );
    assert.ok(cycle.invoice_id);
    assert.equal(cycle.day, starts);
  });
  await suite.test('closed renewal goes to review while collection and notices commit', async () => {
    const membership = await enroll(today);
    await q(
      "INSERT INTO book_periods(tenant_id,starts_on,ends_on,state,closed_by,closed_at) VALUES($1,'2020-01-01','2020-01-31','closed',$2,now())",
      owner,
    );
    // A pre-existing billable event may have been queued before the office closed the month.
    const legacy = await one(
      `INSERT INTO service_memberships(tenant_id,client_id,offer_id,starts_on,renews_on,state,auto_renew)
      VALUES($1,$2,$3,'2019-01-01','2020-02-01','active',true) RETURNING id`,
      client,
      offer,
    );
    await q(
      "INSERT INTO membership_renewal_events(tenant_id,membership_id,renewal_date,next_renewal_date) VALUES($1,$2,'2020-01-01','2020-02-01')",
      legacy.id,
    );
    await processMemberships(worker, t);
    const flagged = await one(
      'SELECT status,failure_reason,invoice_id FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2',
      legacy.id,
    );
    assert.equal(flagged.status, 'needs_review');
    assert.match(flagged.failure_reason, /closed/i);
    assert.equal(flagged.invoice_id, null);
    assert.equal(
      (
        await one(
          'SELECT status FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2',
          membership,
        )
      ).status,
      'paid',
    );
    assert.equal(
      (
        await one(
          "SELECT status FROM membership_notice_queue WHERE tenant_id=$1 AND membership_id=$2 AND topic='membership.enrolled'",
          membership,
        )
      ).status,
      'sent',
    );
    await q(
      "UPDATE invoices SET state='issued' WHERE tenant_id=$1 AND id=(SELECT invoice_id FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2)",
      membership,
    );
    assert.equal(
      (
        await one(
          'SELECT status FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2',
          membership,
        )
      ).status,
      'past_due',
    );
  });
  await suite.test('22-hour unsubmitted autopay reservation is released', async () => {
    const membership = await enroll(today);
    const cycle = await one(
      'SELECT attempt_id,id FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2',
      membership,
    );
    await q(
      "UPDATE payment_attempts SET created_at=now()-interval '23 hours' WHERE tenant_id=$1 AND id=$2",
      cycle.attempt_id,
    );
    await processMemberships(worker, t);
    assert.deepEqual(
      await one(
        'SELECT b.status,a.state,a.gateway_intent_ref FROM membership_billing_cycles b JOIN payment_attempts a ON(a.tenant_id,a.id)=(b.tenant_id,b.attempt_id) WHERE b.tenant_id=$1 AND b.id=$2',
        cycle.id,
      ),
      { status: 'past_due', state: 'failed', gateway_intent_ref: null },
    );
  });
  await suite.test('undecodable mail is quarantined and previous-key envelopes still send', async (ctx) => {
    const keys = ['FSM_HUB_MAIL_KEY', 'FSM_HUB_MAIL_PREVIOUS_KEYS', 'FSM_HUB_FROM_EMAIL', 'RESEND_API_KEY'];
    const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    ctx.after(() => {
      for (const k of keys)
        if (before[k] === undefined) delete process.env[k];
        else process.env[k] = before[k];
    });
    process.env.FSM_HUB_FROM_EMAIL = 'sender@example.test';
    process.env.RESEND_API_KEY = 'test';
    const old = randomBytes(32).toString('hex'),
      bad = id(),
      good = id();
    process.env.FSM_HUB_MAIL_KEY = old;
    await q(
      "INSERT INTO fsm_hub_mail.deliveries(tenant_id,id,encrypted_envelope,due_at) VALUES($1,$2,'broken',now()-interval '1 hour')",
      bad,
    );
    await tx(admin, t, (db) =>
      enqueueEncryptedMail(
        db,
        t,
        { recipient: 'member@example.test', subject: 'Rotation', body: 'Message' },
        good,
      ),
    );
    process.env.FSM_HUB_MAIL_KEY = randomBytes(32).toString('hex');
    process.env.FSM_HUB_MAIL_PREVIOUS_KEYS = old;
    const sender = ctx.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }));
    assert.equal(await deliverHubMail(admin, t), true);
    assert.equal(sender.mock.callCount(), 0);
    assert.ok(
      (await one('SELECT dead_at FROM fsm_hub_mail.deliveries WHERE tenant_id=$1 AND id=$2', bad)).dead_at,
    );
    assert.equal(await deliverHubMail(admin, t), true);
    assert.equal(sender.mock.callCount(), 1);
    assert.ok(
      (await one('SELECT acknowledged_at FROM fsm_hub_mail.deliveries WHERE tenant_id=$1 AND id=$2', good))
        .acknowledged_at,
    );
    sender.mock.restore();
  });

  const job = id();
  await q(
    "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,9,'one_off','Service','active','USD')",
    job,
    client,
    property,
  );
  await suite.test('tip refunds before allocation, after allocation and after payout reconcile', async () => {
    const inv = await invoice(1000, id(), today, job),
      pay = id(),
      allocation = id(),
      posted = await journal('payment.received');
    await q('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)', job, owner);
    await q(
      "INSERT INTO payments(tenant_id,id,client_id,currency,principal_minor,tip_minor,method,posted_entry_id,received_at) VALUES($1,$2,$3,'USD',1000,200,'cash',$4,now())",
      pay,
      client,
      posted,
    );
    await q(
      "INSERT INTO payment_allocations(tenant_id,id,payment_id,invoice_id,client_id,currency,amount_minor,entry_id) VALUES($1,$2,$3,$4,$5,'USD',1000,$6)",
      allocation,
      pay,
      inv.id,
      client,
      posted,
    );
    async function refund(tip: number) {
      const entry = await journal('payment.refunded');
      await tx(admin, t, (db) =>
        db.query(
          "INSERT INTO refunds(tenant_id,payment_id,allocation_id,principal_minor,tip_minor,state,entry_id,idempotency_key) VALUES($1,$2,$3,0,$4,'settled',$5,$6)",
          [t, pay, allocation, tip, entry, id()],
        ),
      );
    }
    await refund(25);
    const allocated = await graph('mutation($i:WorkTipInput!){allocateWorkTip(input:$i)}', {
      i: { commandId: id(), paymentId: pay, jobId: job, memberIds: [owner], earnedOn: today },
    });
    assert.equal(allocated.allocateWorkTip.totalMinor, '175');
    await refund(50);
    assert.equal(
      (await one('SELECT amount_minor FROM payroll_extras WHERE tenant_id=$1 AND source_id=$2', pay))
        .amount_minor,
      '125',
    );
    const period = await one(
      "INSERT INTO pay_periods(tenant_id,starts_on,ends_on,cadence,status,paid_by,paid_at) VALUES($1,$2,$2,'custom','paid',$3,now()) RETURNING id",
      today,
      owner,
    );
    await q(
      'UPDATE payroll_extras SET paid_at=now(),pay_period_id=$3 WHERE tenant_id=$1 AND source_id=$2',
      pay,
      period.id,
    );
    await refund(30);
    assert.deepEqual(
      (
        await q(
          'SELECT kind,amount_minor FROM payroll_extras WHERE tenant_id=$1 AND (source_id=$2 OR tip_payment_id=$2) ORDER BY kind',
          pay,
        )
      ).rows,
      [
        { kind: 'invoice_tip', amount_minor: '125' },
        { kind: 'tip_adjustment', amount_minor: '-30' },
      ],
    );
  });
  await suite.test('scheduled replenishment splits a truck need across stocked warehouses', async () => {
    const locations = [id(), id(), id()].sort(),
      truck = id(),
      item = id();
    for (const [i, loc] of locations.entries())
      await q(
        "INSERT INTO inventory_locations(tenant_id,id,name,kind) VALUES($1,$2,$3,'warehouse')",
        loc,
        'Warehouse ' + i,
      );
    await q("INSERT INTO inventory_locations(tenant_id,id,name,kind) VALUES($1,$2,'Truck','truck')", truck);
    await q(
      "INSERT INTO catalog_items(tenant_id,id,name,kind,currency,unit_cost_minor,unit_price_minor) VALUES($1,$2,'Filter','material','USD',200,500)",
      item,
    );
    await q(
      'INSERT INTO inventory_stock_levels(tenant_id,catalog_item_id,location_id,quantity_on_hand,reorder_point) VALUES($1,$2,$3,0,6),($1,$2,$4,2,0),($1,$2,$5,4,0)',
      item,
      truck,
      locations[1],
      locations[2],
    );
    await tx(worker, t, (db) => draftScheduledReplenishment(db, t));
    assert.deepEqual(
      (
        await q(
          `SELECT r.warehouse_location_id warehouse,b.action_kind,b.approved_quantity::text qty FROM replenishment_lines b JOIN replenishment_runs r ON (r.tenant_id,r.id)=(b.tenant_id,b.run_id)
      WHERE b.tenant_id=$1 AND b.catalog_item_id=$2 ORDER BY warehouse`,
          item,
        )
      ).rows,
      [
        { warehouse: locations[1], action_kind: 'warehouse_transfer', qty: '2' },
        { warehouse: locations[2], action_kind: 'warehouse_transfer', qty: '4' },
      ],
    );
  });
  await suite.test('a zero-retainage SOV snapshot prevents generic invoice void', async () => {
    const project = await one(
      "INSERT INTO commercial_projects(tenant_id,project_number,client_id,name,currency,contract_value_minor) VALUES($1,'SOV',$2,'Draw','USD',1000) RETURNING id",
      client,
    );
    const draw = await invoice(1000, 'project/' + project.id + '/draw');
    await q(
      "INSERT INTO project_billing_documents(tenant_id,project_id,invoice_id,sov_snapshot) VALUES($1,$2,$3,'[]')",
      project.id,
      draw.id,
    );
    await assert.rejects(
      q("UPDATE invoices SET state='void' WHERE tenant_id=$1 AND id=$2", draw.id),
      /Project invoices/,
    );
  });
  const connections = [id(), id()];
  await suite.test('generic accounting leaves payroll time exclusively to QBO payroll', async () => {
    for (const [i, provider] of ['qbo', 'xero'].entries())
      await q(
        "INSERT INTO accounting_connections(tenant_id,id,provider,account_ref,credential_ref,country,profile,sync_on,authorized_by) VALUES($1,$2,$3,$2::uuid::text,'simulator:books','US','current','creation',$4)",
        connections[i],
        provider,
        owner,
      );
    const item = await one(
      "INSERT INTO accounting_sync_items(tenant_id,connection_id,entity_type,local_id,local_version,direction,state) VALUES($1,$2,'payroll_time',$3,'1','outbound','queued') RETURNING id",
      connections[0],
      id(),
    );
    await drainAccounting(worker, t);
    assert.equal(
      (await one('SELECT state FROM accounting_sync_items WHERE tenant_id=$1 AND id=$2', item.id)).state,
      'queued',
    );
  });
  await suite.test(
    'financial basis dates deposit receipts, offsets reversals and counts referral settlements',
    async () => {
      const hq = id(),
        unit = id(),
        sid = id(),
        member = id(),
        identity = id(),
        membership = id();
      await admin.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'HQ','US','USD')", [
        hq,
      ]);
      const h = (sql: string, ...args: unknown[]) => admin.query(sql, [hq, ...args]);
      await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
        identity,
        identity + '@example.test',
      ]);
      await h(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Director','owner','active')",
        member,
        identity,
      );
      await h(
        "INSERT INTO access_sessions(tenant_id,id,member_id,generation,device_ref,authenticated_at,expires_at,access_digest) VALUES($1,$2,$3,1,'test',now(),now()+interval '1 hour',digest($2::uuid::text,'sha256'))",
        sid,
        member,
      );
      await h(
        "INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during) VALUES($1,'central-test','central',tstzrange(now(),NULL))",
      );
      await h(
        "INSERT INTO central_units(tenant_id,id,location_id,inviter_id,consented_by,invite_expires_at,accepted_at,name) VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now(),'Shop')",
        unit,
        t,
        member,
        identity,
      );
      await h(
        "INSERT INTO central_memberships(tenant_id,id,member_id,invited_by,state,can_view_finances) VALUES($1,$2,$3,$3,'active',true)",
        membership,
        member,
      );
      await h(
        'INSERT INTO central_member_units(tenant_id,membership_id,unit_id) VALUES($1,$2,$3)',
        membership,
        unit,
      );
      const basis = async () =>
        (
          await tx(admin, hq, (db) =>
            db.query(
              'SELECT source_key,basis,business_date::text AS day,pretax_minor,tax_minor FROM fsm.central_financial_basis($1,$2)',
              [sid, unit],
            ),
          )
        ).rows;
      const imp = await invoice(3200);
      for (const conn of connections)
        await q(
          "INSERT INTO accounting_mappings(tenant_id,connection_id,entity_type,local_id,external_id) VALUES($1,$2,'invoice',$3,$3::uuid::text)",
          conn,
          imp.id,
        );
      const undo = await journal('invoice_import_reverted', today, imp.entry);
      await q(
        "UPDATE invoices SET state='reverted',revision=revision+1 WHERE tenant_id=$1 AND id=$2",
        imp.id,
      );
      assert.equal(
        (
          await q(
            "SELECT FROM accounting_sync_items WHERE tenant_id=$1 AND local_id=$2 AND local_version LIKE 'void/%'",
            imp.id,
          )
        ).rowCount,
        2,
      );
      const amounts = (await basis())
        .filter((row) => ['issued/' + imp.id, 'void/' + undo].includes(row.source_key))
        .map((row) => Number(row.pretax_minor))
        .sort((a, b) => a - b);
      assert.deepEqual(amounts, [-3200, 3200]);
      const quote = id(),
        note = id(),
        pay = id(),
        credit = id(),
        line = id();
      await q(
        "INSERT INTO quotes(tenant_id,id,client_id,quote_number,currency,status) VALUES($1,$2,$3,'Q-deposit','USD','approved')",
        quote,
        client,
      );
      await q(
        "INSERT INTO field_notes(tenant_id,id,author_id,body) VALUES($1,$2,$3,'Approval')",
        note,
        owner,
      );
      await q(
        "INSERT INTO quote_revisions(tenant_id,quote_id,revision,render_input,grand_total_minor,currency) VALUES($1,$2,1,$3,1200,'USD')",
        quote,
        JSON.stringify({ lines: [{ id: line, quantity: '1', unitPriceMinor: '1000', selected: true }] }),
      );
      await q(
        "INSERT INTO quote_acceptances(tenant_id,quote_id,revision,staff_member_id,channel,selected_optional_ids,total_minor,deposit_minor,payload,digest,signed_pdf,note_id,accepted_at) VALUES($1,$2,1,$3,'staff_manual','{}',1200,600,$4,digest('approved','sha256'),'pdf',$5,now())",
        quote,
        owner,
        { selectedLineIds: [line] },
        note,
      );
      const posted = await journal('payment.received', '2024-06-30');
      await q(
        "INSERT INTO payments(tenant_id,id,client_id,currency,principal_minor,method,posted_entry_id,received_at) VALUES($1,$2,$3,'USD',600,'cash',$4,'2024-06-30')",
        pay,
        client,
        posted,
      );
      await q(
        "INSERT INTO client_credits(tenant_id,id,client_id,payment_id,quote_id,kind,currency,original_minor,entry_id) VALUES($1,$2,$3,$4,$5,'deposit','USD',600,$6)",
        credit,
        client,
        pay,
        quote,
        posted,
      );
      // A draft deposit uses the recommended tier and taxes the discounted amount.
      // Changing prices afterwards must not change the already-received cash split.
      const draft = id(),
        recommended = id(),
        alternate = id(),
        draftPay = id(),
        draftCredit = id();
      await q(
        "INSERT INTO quotes(tenant_id,id,client_id,quote_number,currency,status,discount_fixed_minor) VALUES($1,$2,$3,'Q-draft','USD','draft',200)",
        draft,
        client,
      );
      for (const [position, option] of [alternate, recommended].entries()) {
        await q(
          'INSERT INTO quote_options(tenant_id,quote_id,id,position,name,is_recommended) VALUES($1,$2,$3,$4,$5,$6)',
          draft,
          option,
          position + 1,
          'Tier ' + position,
          option === recommended,
        );
        await q(
          "INSERT INTO quote_lines(tenant_id,quote_id,option_id,position,name,quantity,unit_price_minor,unit_cost_minor,tax_bps,uses_document_tax) VALUES($1,$2,$3,$4,'Service',1,1000,0,$5,false)",
          draft,
          option,
          position + 1,
          option === recommended ? 2500 : 0,
        );
      }
      const draftEntry = await journal('deposit.collected', today);
      await q(
        "INSERT INTO payments(tenant_id,id,client_id,currency,principal_minor,method,posted_entry_id,received_at) VALUES($1,$2,$3,'USD',500,'cash',$4,now())",
        draftPay,
        client,
        draftEntry,
      );
      await q(
        "INSERT INTO client_credits(tenant_id,id,client_id,payment_id,quote_id,kind,currency,original_minor,entry_id) VALUES($1,$2,$3,$4,$5,'deposit','USD',500,$6)",
        draftCredit,
        client,
        draftPay,
        draft,
        draftEntry,
      );
      await q('UPDATE quote_lines SET tax_bps=0 WHERE tenant_id=$1 AND quote_id=$2', draft);
      assert.deepEqual(
        (await basis()).find((row) => row.source_key === 'deposit/' + draftCredit),
        {
          source_key: 'deposit/' + draftCredit,
          basis: 'payments',
          day: today,
          pretax_minor: '400',
          tax_minor: '100',
        },
      );
      const inv = await invoice(700),
        ref = id(),
        referred = id(),
        program = id();
      await q(
        "INSERT INTO credit_applications(tenant_id,credit_id,invoice_id,client_id,currency,amount_minor,entry_id) VALUES($1,$2,$3,$4,'USD',600,$5)",
        credit,
        inv.id,
        client,
        await journal('credit.applied'),
      );
      await q(
        "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Referred')",
        referred,
      );
      await q(
        "INSERT INTO referral_programs(tenant_id,id,reward_kind,reward_minor,currency,effective_at) VALUES($1,$2,'fixed',100,'USD',now())",
        program,
      );
      await q(
        "INSERT INTO referral_credits(tenant_id,id,program_id,referrer_id,referred_id,qualifying_job_id,earned_at,currency,reward_minor) VALUES($1,$2,$3,$4,$5,$6,now(),'USD',100)",
        ref,
        program,
        client,
        referred,
        job,
      );
      const rewardEntry = await journal('reward.applied', today, undefined, 100n);
      const red = await one(
        'INSERT INTO referral_redemptions(tenant_id,credit_id,invoice_id,journal_id,amount_minor,applied_at) VALUES($1,$2,$3,$4,100,now()) RETURNING id',
        ref,
        inv.id,
        rewardEntry,
      );
      const rows = await basis();
      assert.deepEqual(
        rows.find((row) => row.source_key === 'deposit/' + credit),
        {
          source_key: 'deposit/' + credit,
          basis: 'payments',
          day: '2024-06-30',
          pretax_minor: '500',
          tax_minor: '100',
        },
      );
      assert.equal(rows.find((row) => row.source_key === 'paid/' + inv.id)?.pretax_minor, '700');
      const application = await one(
        'SELECT id FROM credit_applications WHERE tenant_id=$1 AND credit_id=$2',
        credit,
      );
      assert.ok(
        !rows.some((row) => row.source_key === 'credit/' + application.id && row.basis === 'payments'),
      );
      const reversal = await journal('reward.reversed', today, rewardEntry, 100n);
      await q(
        'UPDATE referral_redemptions SET reversal_journal_id=$3,removed_at=now() WHERE tenant_id=$1 AND id=$2',
        red.id,
        reversal,
      );
      assert.equal(
        (await basis()).find((row) => row.source_key === 'paid-edge/referral/' + reversal)?.pretax_minor,
        '-700',
      );
    },
  );
  await suite.test('a standalone mention ticket wakes an otherwise idle finance batch', async () => {
    const isolated = id(),
      device = id(),
      mention = id();
    // Use an independent tenant so unrelated queues cannot satisfy readiness.
    await admin.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Push','US','USD')", [
      isolated,
    ]);
    const insert = (sql: string, args: unknown[] = []) => admin.query(sql, [isolated, ...args]);
    const identity = id(),
      member = id(),
      session = id(),
      note = id();
    await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      identity,
      identity + '@example.test',
    ]);
    await insert(
      "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$3,'owner','active','Member')",
      [member, identity],
    );
    await insert(
      "INSERT INTO access_sessions(tenant_id,id,member_id,generation,device_ref,authenticated_at,expires_at,access_digest) VALUES($1,$2,$3,1,'test',now(),now()+interval '1 day',digest($2::uuid::text,'sha256'))",
      [session, member],
    );
    await insert(
      "INSERT INTO field_devices(tenant_id,id,install_key,member_id,platform) VALUES($1,$2,$2,$3,'ios')",
      [device, member],
    );
    await insert(
      "INSERT INTO field_push_subscriptions(tenant_id,device_id,member_id,session_id,mode,token,enabled) VALUES($1,$2,$3,$4,'simulator','push-test',true)",
      [device, member, session],
    );
    await insert("INSERT INTO field_notes(tenant_id,id,author_id,body) VALUES($1,$2,$3,'Mention')", [
      note,
      member,
    ]);
    await insert('INSERT INTO note_mentions(tenant_id,id,note_id,member_id) VALUES($1,$2,$3,$4)', [
      mention,
      note,
      member,
    ]);
    await insert(
      "INSERT INTO field_mention_pushes(tenant_id,device_id,mention_id,subscription_revision,state,next_attempt) VALUES($1,$2,$3,1,'ticket',now()+interval '1 day') ON CONFLICT(tenant_id,mention_id,device_id) DO UPDATE SET state='ticket',next_attempt=excluded.next_attempt",
      [device, mention],
    );
    assert.equal(await batchReady(worker, isolated, 'finance'), false);
    await insert('UPDATE field_mention_pushes SET next_attempt=now() WHERE tenant_id=$1');
    assert.equal(await batchReady(worker, isolated, 'finance'), true);
  });
});
