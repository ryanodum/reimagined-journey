import { spawnSync } from 'node:child_process';
import { withStaffContext } from '../../services/api/src/staff-context.ts';
import { reserveInstantPayout } from '../../packages/domains/src/payment-payouts.ts';
import { drainInstantPayouts } from '../../services/worker/src/instant-payouts.ts';
import assert from 'node:assert/strict';
import { createHmac, randomUUID as key } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { hashPassword, authenticate } from '../../packages/domains/src/identity.ts';
import { postJournal } from '../../packages/domains/src/financial-ledger.ts';
import {
  reserveInvoiceCharge,
  settleInvoiceCharge,
  updateInvoicePaid,
} from '../../packages/domains/src/financial-payments.ts';
import { drainSimulatedSettlement } from '../../packages/domains/src/processor-settlement.ts';
import { drainServiceNotices } from '../../services/worker/src/service-notices.ts';

test('Recorded external payments settle once without a processor, and configured and manual receipts deliver the original PDF', async () => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    });
  const server = await buildServer({ identityPool: identity, appPool: app });
  const t = key(),
    member = key(),
    person = key(),
    customer = key(),
    contact = key(),
    other = key(),
    property = key(),
    password = key(),
    email = person + '@example.test';
  try {
    await fixture.query(
      "INSERT INTO tenants(id,country,currency,display_name,timezone) VALUES($1,'US','USD','Waterworks','UTC')",
      [t]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL),10000)",
      [t]
    );
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      person,
      email,
      await hashPassword(password),
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$3,'owner','active','Owner')",
      [t, member, person]
    );
    await fixture.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'person','Client',$3)",
      [t, customer, member]
    );
    await fixture.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'10 Main','Portland','US')",
      [t, property, customer]
    );
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access,billing_contact) VALUES($1,$2,$3,'Billing',true,true),($1,$4,$3,'Field',true,false)",
      [t, contact, customer, other]
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email','billing@example.test',true),($1,$3,'email','field@example.test',true)",
      [t, contact, other]
    );
    const login = await server.inject({
      method: 'POST',
      url: '/v1/session/login',
      payload: { email, password, tenantId: t },
    });
    assert.equal(login.statusCode, 200, login.body);
    const token = login.json().accessToken;
    async function gql(query: string, variables: object = {}) {
      const res = await server.inject({
        method: 'POST',
        url: GRAPHQL_PATH,
        headers: { authorization: 'Bearer ' + token },
        payload: { query, variables },
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    }
    async function run(query: string, variables: object = {}) {
      const r = await gql(query, variables);
      assert(!r.errors, JSON.stringify(r.errors));
      return r.data;
    }
    const issue = await run('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}', {
      i: {
        commandId: key(),
        clientId: customer,
        propertyId: property,
        issuedOn: '2026-12-01',
        dueOn: '2026-12-10',
        currency: 'USD',
        lines: [{ description: 'Service', quantity: '1', unitPriceMinor: '8000', taxable: false }],
      },
    });
    const invoice = issue.issueFinancialInvoice.id;
    const record = 'mutation($i:FinancialRecordPayment!){recordExternalPayment(input:$i)}',
      list = 'query($id:ID!){invoiceReceipts(invoiceId:$id){id label totalMinor recipients{id}}}',
      send = 'mutation($i:ReceiptDeliveryInput!){deliverPaymentReceipt(input:$i){id}}';
    let i = 0;
    for (const method of [
      'cash',
      'check',
      'bank_transfer',
      'external_card',
      'venmo',
      'zelle',
      'paypal',
      'other',
    ]) {
      if (i === 7)
        await fixture.query(
          "INSERT INTO contact_notice_preferences(tenant_id,contact_id,purpose,allowed,changed_by) VALUES($1,$2,'receipt',true,$3)",
          [t, contact, member]
        );
      const input = {
        commandId: key(),
        invoiceId: invoice,
        method,
        receivedOn: '2026-12-02',
        amountMinor: '1000',
        reference: 'external-' + method,
      };
      const a = (await run(record, { i: input })).recordExternalPayment;
      const b = (await run(record, { i: input })).recordExternalPayment;
      assert.equal(a.paymentId, b.paymentId);
      assert.equal(a.invoice.outstandingMinor, String(7000 - i * 1000));
      i++;
    }
    const counts = await fixture.query(
      'SELECT (SELECT count(*) FROM payments WHERE tenant_id=$1)::int payments,(SELECT count(*) FROM payment_attempts WHERE tenant_id=$1)::int attempts,(SELECT count(*) FROM financial_receipt_files WHERE tenant_id=$1)::int receipts',
      [t]
    );
    assert.deepEqual(counts.rows[0], { payments: 8, attempts: 0, receipts: 8 });
    const venmo = (
      await fixture.query(
        "SELECT pdf FROM financial_receipt_files WHERE tenant_id=$1 AND customer_copy->>'method'='venmo'",
        [t]
      )
    ).rows[0].pdf;
    const extracted = spawnSync('pdftotext', ['-', '-'], { input: venmo, encoding: 'utf8' });
    assert.equal(extracted.status, 0, extracted.stderr);
    assert.match(extracted.stdout, /Payment method\s+Venmo/);
    const rows = (await run(list, { id: invoice })).invoiceReceipts;
    assert.equal(rows.length, 8);
    assert.deepEqual(rows[0].recipients, [{ id: contact }]);
    await drainServiceNotices(worker, t);
    const mailbox = () =>
      fixture.query(
        'SELECT id,attachments FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND contact_id=$2 ORDER BY delivered_at,id',
        [t, contact]
      );
    assert.equal((await mailbox()).rowCount, 1);
    const r = rows[0],
      bad = await gql(send, { i: { commandId: key(), contactId: other, receiptId: r.id } });
    assert.equal(bad.errors[0].extensions.code, 'FORBIDDEN');
    const delivery = { commandId: key(), contactId: contact, receiptId: r.id };
    assert.equal((await run(send, { i: delivery })).deliverPaymentReceipt.id, delivery.commandId);
    await run(send, { i: delivery });
    await drainServiceNotices(worker, t);
    await drainServiceNotices(worker, t);
    const messages = await mailbox();
    assert.equal(messages.rowCount, 2);
    const pdf = (
      await fixture.query('SELECT pdf FROM financial_receipt_files WHERE tenant_id=$1 AND receipt_id=$2', [
        t,
        r.id,
      ])
    ).rows[0].pdf;
    assert.deepEqual(
      Buffer.from(messages.rows.find((x) => x.id === delivery.commandId).attachments[0].content, 'base64'),
      pdf
    );
    const cancelled = { ...delivery, commandId: key() };
    await run(send, { i: cancelled });
    await fixture.query(
      "UPDATE contact_notice_preferences SET allowed=false WHERE tenant_id=$1 AND contact_id=$2 AND purpose='receipt'",
      [t, contact]
    );
    await drainServiceNotices(worker, t);
    assert.equal((await mailbox()).rowCount, 2);
    assert.equal(
      (
        await fixture.query('SELECT state FROM service_receipt_mail WHERE tenant_id=$1 AND id=$2', [
          t,
          cancelled.commandId,
        ])
      ).rows[0].state,
      'suppressed'
    );
    const g = key(),
      origin = await server.listen({ host: '127.0.0.1', port: 0 });
    await fixture.query(
      "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled,ach_transaction_limit_minor,ach_day_limit_minor,ach_30_day_limit_minor) VALUES($1,$2,'stripe_connect','US','simulator:payout','acct_testpayout',true,999999,1999999,9999999)",
      [t, g]
    );
    async function capture(channel: 'card' | 'ach', amountMinor: string, receivedAt: string) {
      const invoiceId = (
        await run('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}', {
          i: {
            commandId: key(),
            clientId: customer,
            propertyId: property,
            issuedOn: '2026-12-01',
            dueOn: '2026-12-10',
            currency: 'USD',
            allowAch: true,
            allowCard: true,
            lines: [{ description: 'Service', quantity: '1', unitPriceMinor: amountMinor, taxable: false }],
          },
        })
      ).issueFinancialInvoice.id;
      const db = await app.connect();
      try {
        await db.query('BEGIN');
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
        const a = await reserveInvoiceCharge(db, {
          tenantId: t,
          invoiceId,
          clientId: customer,
          gatewayId: g,
          commandId: key(),
          amountMinor,
          channel,
          initiator: 'customer',
        });
        const pay = await settleInvoiceCharge(db, {
          tenantId: t,
          attemptId: a.attemptId,
          gatewayId: g,
          providerRef: 'pi_' + key(),
          actualAmountMinor: amountMinor,
          currency: 'USD',
          receivedAt,
        });
        await db.query('COMMIT');
        return { invoiceId, paymentId: pay.paymentId };
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      } finally {
        db.release();
      }
    }
    const workspace = async () => (await run('{payoutWorkspace}')).payoutWorkspace;
    const first = await capture('card', '22000', '2026-12-01T15:00:00Z'),
      view = await workspace();
    assert.equal(
      view.pending.find((p: { paymentId: string }) => p.paymentId === first.paymentId).estimatedOn,
      '2026-12-08'
    );
    await fixture.query(
      "UPDATE payment_gateways SET risk_parameters=jsonb_set(risk_parameters,'{initial_card_payout_business_days}','4') WHERE tenant_id=$1 AND id=$2",
      [t, g]
    );
    assert.equal(
      (await workspace()).pending.find((p: { paymentId: string }) => p.paymentId === first.paymentId)
        .estimatedOn,
      '2026-12-07'
    );
    await fixture.query(
      "UPDATE payment_gateways SET risk_parameters=risk_parameters-'initial_card_payout_business_days' WHERE tenant_id=$1 AND id=$2",
      [t, g]
    );
    const payout = 'mutation($i:InstantPayoutInput!){requestInstantPayout(input:$i)}';
    const request = {
      commandId: key(),
      destination: view.cards[0].destination,
      amountMinor: '10000',
      currency: 'USD',
    };
    const pa = await run(payout, { i: request });
    assert.equal(pa.requestInstantPayout.feeMinor, '100');
    // A not-yet-settled outbound payout and a refund compete for the same gateway funds.
    const selected = (
      await fixture.query('SELECT id FROM payment_allocations WHERE tenant_id=$1 AND payment_id=$2', [
        t,
        first.paymentId,
      ])
    ).rows[0].id;
    await fixture.query('UPDATE payment_gateways SET refund_floor_minor=0 WHERE tenant_id=$1 AND id=$2', [
      t,
      g,
    ]);
    const heldRefund = (
      await run('mutation($i:RefundRequestInput!){refundInvoiceAllocation(input:$i)}', {
        i: {
          commandId: key(),
          paymentId: first.paymentId,
          allocationId: selected,
          principalMinor: '12000',
          tipMinor: '0',
        },
      })
    ).refundInvoiceAllocation;
    assert.equal(heldRefund.reason, 'negative_balance');
    await fixture.query(
      'UPDATE payment_gateways SET refund_floor_minor=-100000 WHERE tenant_id=$1 AND id=$2',
      [t, g]
    );
    assert.equal(
      (await run(payout, { i: request })).requestInstantPayout.reference,
      pa.requestInstantPayout.reference
    );
    assert((await gql(payout, { i: { ...request, commandId: key(), amountMinor: '13000' } })).errors?.length);
    assert.equal(await drainSimulatedSettlement(worker, t, origin), true);
    assert.equal(await drainSimulatedSettlement(worker, t, origin), false);
    const paid = (await workspace()).orders[0];
    assert.equal(paid.state, 'paid');
    assert.equal(paid.actualFeeMinor, '100');
    const ev = (
      await fixture.query(
        'SELECT ss.id,s.provider_ref,g.merchant_ref,g.settlement_callback_key FROM instant_payout_orders s JOIN processor_sim_settlements ss ON(ss.tenant_id,ss.gateway_id,ss.provider_ref)=(s.tenant_id,s.gateway_id,s.provider_ref) JOIN payment_gateways g ON(g.tenant_id,g.id)=(s.tenant_id,s.gateway_id) WHERE s.tenant_id=$1 AND s.id=$2',
        [t, request.commandId]
      )
    ).rows[0];
    const raw = JSON.stringify({
        id: ev.id,
        type: 'simulator.payout',
        account: ev.merchant_ref,
        data: { object: { id: ev.provider_ref } },
      }),
      stamp = Math.floor(Date.now() / 1000),
      sig = createHmac('sha256', ev.settlement_callback_key)
        .update(stamp + '.' + raw)
        .digest('hex');
    const duplicate = await server.inject({
      method: 'POST',
      url: '/v1/settlements/' + t + '/' + g + '/webhook',
      headers: {
        'content-type': 'application/json',
        'x-fsm-settlement-signature': 't=' + stamp + ',v1=' + sig,
      },
      payload: raw,
    });
    assert.equal(duplicate.statusCode, 200, duplicate.body);
    const queued = { ...request, commandId: key(), amountMinor: '1000' };
    await withStaffContext(
      { actor: await authenticate(identity, token), appPool: app, transport: 'authenticated_service' },
      true,
      (db, p) => reserveInstantPayout(db, p, queued)
    );
    assert.equal(
      (
        await fixture.query('SELECT state FROM instant_payout_orders WHERE tenant_id=$1 AND id=$2', [
          t,
          queued.commandId,
        ])
      ).rows[0].state,
      'queued'
    );
    await drainInstantPayouts(worker, t);
    await drainInstantPayouts(worker, t);
    await drainSimulatedSettlement(worker, t, origin);
    assert.equal(
      (
        await fixture.query('SELECT state FROM instant_payout_orders WHERE tenant_id=$1 AND id=$2', [
          t,
          queued.commandId,
        ])
      ).rows[0].state,
      'paid'
    );
    const registers = await fixture.query(
      'SELECT speed,net_minor::text,instant_fee_minor::text FROM payouts WHERE tenant_id=$1 AND provider_ref=$2',
      [t, pa.requestInstantPayout.reference]
    );
    assert.deepEqual(registers.rows, [{ speed: 'instant', net_minor: '10000', instant_fee_minor: '100' }]);
    // The normal accounting simulator delivers a signed bank-payout callback with the original ACH component.
    await fixture.query(
      "UPDATE contact_notice_preferences SET allowed=true WHERE tenant_id=$1 AND contact_id=$2 AND purpose='receipt'",
      [t, contact]
    );
    const bank = await capture('ach', '12000', '2026-12-09T15:00:00Z');
    const normalized = await fixture.query(
      'SELECT id FROM payment_allocations WHERE tenant_id=$1 AND payment_id=$2',
      [t, bank.paymentId]
    );
    const ref = {
      commandId: key(),
      allocationId: normalized.rows[0].id,
      paymentId: bank.paymentId,
      principalMinor: '4000',
      tipMinor: '0',
    };
    const refund = 'mutation($i:RefundRequestInput!){refundInvoiceAllocation(input:$i)}';
    assert.equal((await run(refund, { i: ref })).refundInvoiceAllocation.state, 'paused');
    await run('mutation($i:SimSettlementInput!){simulateProcessorSettlement(input:$i)}', {
      i: { commandId: key(), kind: 'payout', day: '2026-12-10', paymentIds: [bank.paymentId] },
    });
    assert.equal(await drainSimulatedSettlement(worker, t, origin), true);
    assert.equal((await run(refund, { i: ref })).refundInvoiceAllocation.state, 'submitted');
    assert.equal(await drainSimulatedSettlement(worker, t, origin), true);
    const later = await capture('card', '1000', '2027-04-12T15:00:00Z');
    assert.equal(
      (await workspace()).pending.find((p: { paymentId: string }) => p.paymentId === later.paymentId)
        .estimatedOn,
      '2027-04-14'
    );
    const holidayCard = await capture('card', '100', '2026-12-24T15:00:00Z');
    assert.equal(
      (await workspace()).pending.find((p: { paymentId: string }) => p.paymentId === holidayCard.paymentId)
        .estimatedOn,
      '2026-12-29'
    );
    const refundRow = (
      await fixture.query(
        'SELECT receipt_id FROM financial_receipt_files WHERE tenant_id=$1 AND refund_id=$2',
        [t, ref.commandId]
      )
    ).rows[0];
    assert.equal(
      (
        await fixture.query(
          'SELECT count(*)::int n FROM service_receipt_mail WHERE tenant_id=$1 AND receipt_id=$2',
          [t, refundRow.receipt_id]
        )
      ).rows[0].n,
      0
    );
    await fixture.query(
      "UPDATE contact_notice_preferences SET allowed=true WHERE tenant_id=$1 AND contact_id=$2 AND purpose='receipt'",
      [t, contact]
    );
    const refundMail = { commandId: key(), receiptId: refundRow.receipt_id, contactId: contact };
    await run(send, { i: refundMail });
    await drainServiceNotices(worker, t);
    assert.equal(
      (
        await fixture.query(
          "SELECT count(*)::int n FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND id=$2 AND subject LIKE '%Refund receipt'",
          [t, refundMail.commandId]
        )
      ).rows[0].n,
      1
    );
    // Import a historical, already-settled multi-invoice card receipt. All normalized
    // components are inserted once; subsequent staff refund operations use ordinary endpoints.
    async function historicalInvoice(value: string) {
      return (
        await run('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}', {
          i: {
            commandId: key(),
            clientId: customer,
            propertyId: property,
            issuedOn: '2027-04-01',
            dueOn: '2027-05-01',
            currency: 'USD',
            lines: [
              { description: 'Completed service', quantity: '1', unitPriceMinor: value, taxable: false },
            ],
          },
        })
      ).issueFinancialInvoice.id;
    }
    const combined = { paymentId: key(), invoiceId: await historicalInvoice('140000') },
      sibling = await historicalInvoice('60000'),
      original = { id: key() },
      otherAllocation = key();
    const historical = await app.connect();
    try {
      await historical.query('BEGIN');
      await historical.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
      const attempt = key(),
        providerRef = 'pi_' + key();
      await historical.query(
        "INSERT INTO payment_attempts(tenant_id,id,client_id,gateway_id,currency,principal_minor,channel,state,idempotency_key,gateway_intent_ref) VALUES($1,$2,$3,$4,'USD',200000,'card','succeeded',$5,$6)",
        [t, attempt, customer, g, key(), providerRef]
      );
      const journal = await postJournal(historical, {
        tenantId: t,
        key: 'historical/' + attempt,
        document: 'payment/' + combined.paymentId,
        event: 'payment.settled',
        date: '2027-04-09',
        currency: 'USD',
        memo: 'Legacy combined receipt',
        lines: [
          { account: 'processor_clearing', amount: 200000n, clientId: customer },
          { account: 'accounts_receivable', amount: -200000n, clientId: customer },
        ],
      });
      await historical.query(
        "INSERT INTO payments(tenant_id,id,client_id,attempt_id,currency,principal_minor,method,external_ref,posted_entry_id,received_at) VALUES($1,$2,$3,$4,'USD',200000,'card',$5,$6,'2027-04-09T12:00:00Z')",
        [t, combined.paymentId, customer, attempt, providerRef, journal]
      );
      await historical.query(
        "INSERT INTO payment_allocations(tenant_id,id,payment_id,invoice_id,client_id,currency,amount_minor,entry_id) VALUES($1,$2,$4,$5,$7,'USD',140000,$8),($1,$3,$4,$6,$7,'USD',60000,$8)",
        [t, original.id, otherAllocation, combined.paymentId, combined.invoiceId, sibling, customer, journal]
      );
      await updateInvoicePaid(historical, t, combined.invoiceId, journal, member);
      await updateInvoicePaid(historical, t, sibling, journal, member);
      await historical.query('COMMIT');
    } catch (e) {
      await historical.query('ROLLBACK');
      throw e;
    } finally {
      historical.release();
    }
    await run('mutation($i:SimSettlementInput!){simulateProcessorSettlement(input:$i)}', {
      i: { commandId: key(), kind: 'payout', day: '2027-04-12', paymentIds: [combined.paymentId] },
    });
    await drainSimulatedSettlement(worker, t, origin);
    const blocked = {
      commandId: key(),
      paymentId: combined.paymentId,
      allocationId: original.id,
      principalMinor: '140000',
      tipMinor: '0',
    };
    assert.equal((await run(refund, { i: blocked })).refundInvoiceAllocation.state, 'paused');
    assert(!(await drainSimulatedSettlement(worker, t, origin)));
    const individual = {
      commandId: key(),
      paymentId: combined.paymentId,
      allocationId: otherAllocation,
      principalMinor: '5000',
      tipMinor: '0',
    };
    assert.equal((await run(refund, { i: individual })).refundInvoiceAllocation.state, 'submitted');
    await drainSimulatedSettlement(worker, t, origin);
    assert.equal(
      (
        await fixture.query(
          'SELECT invoice_unallocated($1,$2)::text AS first,invoice_unallocated($1,$3)::text AS second',
          [t, combined.invoiceId, sibling]
        )
      ).rows[0].first,
      '0'
    );
    assert.equal(
      (await fixture.query('SELECT invoice_unallocated($1,$2)::text due', [t, sibling])).rows[0].due,
      '5000'
    );
    assert.equal(
      (
        await fixture.query(
          "SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1 AND event_type='payout.paid' AND document_key=$2",
          [t, 'payout/' + request.commandId]
        )
      ).rows[0].n,
      1
    );
    const splitReceipt = (
      await fixture.query(
        "SELECT customer_copy->'invoices' lines FROM financial_receipt_files WHERE tenant_id=$1 AND refund_id=$2",
        [t, individual.commandId]
      )
    ).rows[0].lines;
    assert.deepEqual(splitReceipt, [
      {
        number: (
          await fixture.query('SELECT number FROM invoices WHERE tenant_id=$1 AND id=$2', [t, sibling])
        ).rows[0].number,
        amountMinor: '5000',
      },
    ]);
    const fresh = await capture('card', '100000', '2027-04-15T15:00:00Z'),
      beforeLimit = BigInt((await workspace()).cards[0].limitMinor);
    const freshAllocation = (
      await fixture.query('SELECT id FROM payment_allocations WHERE tenant_id=$1 AND payment_id=$2', [
        t,
        fresh.paymentId,
      ])
    ).rows[0].id;
    const beforeRefund = (
      await fixture.query('SELECT revision FROM invoices WHERE tenant_id=$1 AND id=$2', [t, fresh.invoiceId])
    ).rows[0].revision;
    const partial = () => ({
      commandId: key(),
      paymentId: fresh.paymentId,
      allocationId: freshAllocation,
      principalMinor: '5000',
      tipMinor: '0',
    });
    const firstRefund = partial(),
      secondRefund = partial();
    for (const request of [firstRefund, secondRefund]) {
      assert.equal((await run(refund, { i: request })).refundInvoiceAllocation.state, 'submitted');
      if (request === firstRefund)
        assert.equal(BigInt((await workspace()).cards[0].limitMinor), beforeLimit - 5000n);
      assert.equal(await drainSimulatedSettlement(worker, t, origin), true);
      assert.equal((await run(refund, { i: request })).refundInvoiceAllocation.state, 'settled');
    }
    const afterRefund = (
      await fixture.query(
        'SELECT state,revision,invoice_unallocated(tenant_id,id)::text AS due FROM invoices WHERE tenant_id=$1 AND id=$2',
        [t, fresh.invoiceId],
      )
    ).rows[0];
    assert.deepEqual(afterRefund, { state: 'issued', revision: beforeRefund + 1, due: '10000' });
    const reopened = (
      await fixture.query(
        `SELECT h.entry_id=r.entry_id AS linked FROM invoice_changes h JOIN refunds r ON (r.tenant_id,r.id)=(h.tenant_id,$3)
     WHERE h.tenant_id=$1 AND h.invoice_id=$2 AND h.previous_state='paid' AND h.new_state='issued' AND h.revision=$4`,
        [t, fresh.invoiceId, firstRefund.commandId, afterRefund.revision],
      )
    ).rows;
    assert.deepEqual(reopened, [{ linked: true }]);
    const events = (
      await fixture.query(
        `SELECT aggregate_version::int AS version,payload->>'refundId' AS id FROM outbox_events
     WHERE tenant_id=$1 AND topic='payment.refunded' AND aggregate_id=$2 ORDER BY aggregate_version`,
        [t, fresh.paymentId],
      )
    ).rows;
    assert.deepEqual(events, [
      { version: 1, id: firstRefund.commandId },
      { version: 2, id: secondRefund.commandId },
    ]);
    // Confirmed principal refunds retain a written-off invoice’s collectibility and AR.
    const writeoff = (await run('mutation($i:InvoiceStatusInput!){changeInvoiceStatus(input:$i)}',{i:{
      commandId:key(),invoiceId:fresh.invoiceId,expectedRevision:afterRefund.revision,
      action:'write_off',effectiveOn:'2027-04-15',reason:'Uncollectible remainder',
    }})).changeInvoiceStatus;
    assert.equal(writeoff.state,'written_off');
    const ar = async () => (await fixture.query(
      `SELECT coalesce(sum(l.debit_minor-l.credit_minor),0)::text total FROM journal_lines l
       JOIN chart_accounts a ON (a.tenant_id,a.id)=(l.tenant_id,l.account_id)
       WHERE l.tenant_id=$1 AND a.control_role='accounts_receivable'`,[t],
    )).rows[0].total;
    const beforeAccount=BigInt(await ar());
    const additional=partial();
    await run(refund,{i:additional});
    assert.equal(await drainSimulatedSettlement(worker,t,origin),true);
    const observed=(await fixture.query(
      `SELECT i.state,i.revision,invoice_unallocated(i.tenant_id,i.id)::text component_due,
        CASE WHEN i.state IN('void','written_off','reverted') THEN 0 ELSE invoice_unallocated(i.tenant_id,i.id) END::text shown_due
       FROM invoices i WHERE i.tenant_id=$1 AND i.id=$2`,[t,fresh.invoiceId],
    )).rows[0];
    assert.equal(observed.state,'written_off');
    assert.equal(observed.shown_due,'0');
    assert.equal(BigInt(await ar()),beforeAccount);
    assert.equal(BigInt(observed.component_due),15000n);
    const reopenedWriteoff = (await run('mutation($i:InvoiceStatusInput!){changeInvoiceStatus(input:$i)}',{i:{
      commandId:key(),invoiceId:fresh.invoiceId,expectedRevision:observed.revision,action:'reopen',
      effectiveOn:'2027-04-16',reason:'Approved collection of the complete updated balance',
    }})).changeInvoiceStatus;
    assert.equal(reopenedWriteoff.outstandingMinor,observed.component_due);
    assert.equal(BigInt(await ar())-beforeAccount,15000n);
  } finally {
    await server.close();
    await Promise.all([app.end(), fixture.end(), identity.end(), worker.end()]);
  }
});
