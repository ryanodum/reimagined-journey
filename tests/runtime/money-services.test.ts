import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import {
  signMoneyCallback,
  type Product,
  type MoneyEvent,
} from '../../packages/connectors/src/money-services.ts';
import { drainMoneyServiceQueue } from '../../services/worker/src/money-services.ts';
test('Money services | approved consumer completion and funding, Capital obligations, linked beta treasury, spend controls and isolated disclosures', async () => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    });
  const server = await buildServer({ appPool: app, identityPool: identity }),
    origin = await server.listen({ host: '127.0.0.1', port: 0 });
  const env = [process.env.FSM_MONEY_SIM_SECRET, process.env.FSM_API_ORIGIN];
  process.env.FSM_MONEY_SIM_SECRET = uuid() + uuid();
  process.env.FSM_API_ORIGIN = origin;
  try {
    const t = uuid(),
      who = uuid(),
      member = uuid(),
      client = uuid(),
      property = uuid(),
      job = uuid(),
      acct = uuid(),
      chart = uuid(),
      card = uuid(),
      dest = uuid(),
      gateway = uuid(),
      alternative = uuid(),
      pass = uuid() + uuid(),
      mail = who + '@fsm.test',
      date = new Date().toISOString().slice(0, 10);
    const q = (sql: string, args: unknown[]) => admin.query(sql, args);
    await q(
      "INSERT INTO tenants(id,display_name,country,currency,timezone,created_at) VALUES($1,'Silver Pine Service','US','USD','UTC',now()-interval '4 months')",
      [t]
    );
    await q('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      who,
      mail,
      await hashPassword(pass),
    ]);
    await q(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Owner','owner','active',now())",
      [t, member, who]
    );
    await q(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '4 months',null,'[)'),6900)",
      [t]
    );
    await q(
      "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:wallet','merchant-primary',true),($1,$3,'square','US','simulator:alternative','merchant-alternative',false)",
      [t, gateway, alternative]
    );
    for (const p of ['wisetack', 'capital', 'treasury', 'fundbox', 'alternative'])
      await q(
        "INSERT INTO financial_service_agreements(tenant_id,product,mode,partner,external_account,credential_ref,agreement_ref,effective_at,processor_active_since) VALUES($1,$2,'simulator','local',$3,'simulator','signed-agreement',now()-interval '1 day',now()-interval '4 months')",
        [t, p, p === 'alternative' ? 'merchant-alternative' : 'business-' + p]
      );
    await q(
      "INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at,created_by) VALUES($1,$2,'person','J Lee','client',now(),$3)",
      [t, client, member]
    );
    await q(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'91 Lake St','Boston','US')",
      [t, property, client]
    );
    await q(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,created_by) VALUES($1,$2,$3,$4,1,'one_off','Install well pump','closed','USD',$5)",
      [t, job, client, property, member]
    );
    await q(
      "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,0,'Pump replacement',1,100000,47000)",
      [t, job]
    );
    await q(
      "INSERT INTO chart_accounts(tenant_id,id,code,name,kind) VALUES($1,$2,'BANKBETA','Participant cash','asset')",
      [t, chart]
    );
    await q(
      "INSERT INTO treasury_accounts(tenant_id,id,provider_ref,participant_ref,ledger_account_id,country,currency,status) VALUES($1,$2,'fa_local','existing-beta',$3,'US','USD','active')",
      [t, acct, chart]
    );
    await q(
      "INSERT INTO treasury_destinations(tenant_id,id,treasury_id,provider_ref,display_name,verified_at) VALUES($1,$2,$3,'pm_local','Checking account ending 1234',now())",
      [t, dest, acct]
    );
    await q(
      "INSERT INTO spend_cards(tenant_id,id,treasury_id,holder_id,provider_ref,last_four,daily_limit_minor,monthly_limit_minor,atm_limit_minor) VALUES($1,$2,$3,$4,'ic_local','1234',1000000,5000000,30000)",
      [t, card, acct, member]
    );
    const http = (path: string, body: unknown, auth?: string) =>
        fetch(origin + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + auth } : {}) },
          body: JSON.stringify(body),
        }),
      login = await (await http('/v1/session/login', { tenantId: t, email: mail, password: pass })).json();
    assert(login.accessToken, JSON.stringify(login.error ?? {}));
    const graph = async (operation: string, variables: object = {}, error = false) => {
      const res = await (
        await http('/api/graphql/2026-11-01', { query: operation, variables }, login.accessToken)
      ).json();
      if (error) {
        assert(res.errors, JSON.stringify(res));
        return;
      }
      assert.equal(res.errors, undefined, JSON.stringify(res.errors));
      return Object.values(res.data)[0] as any;
    };
    const mutation = (name: string, type: string, input: object, error = false) =>
      graph(
        'mutation($i:' + type + '!){' + name + '(input:$i)}',
        { i: { commandId: uuid(), ...input } },
        error
      );
    const callback = async (
      product: Product,
      event: Partial<MoneyEvent> & { type: MoneyEvent['type']; ref: string },
      expected = 200,
      sign = true
    ) => {
      const tick = Math.floor(Date.now() / 1000).toString(),
        body = JSON.stringify({ eventId: uuid(), at: new Date().toISOString(), currency: 'USD', ...event });
      const res = await fetch(origin + '/webhooks/money-services/' + t + '/' + product, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-money-signature':
            't=' +
            tick +
            ',v1=' +
            signMoneyCallback(sign ? process.env.FSM_MONEY_SIM_SECRET! : 'wrong', tick, body),
        },
        body,
      });
      const msg = await res.text();
      assert.equal(res.status, expected, msg);
      return msg ? JSON.parse(msg) : null;
    };
    const home = () => graph('{moneyServicesWorkspace}');
    assert.equal((await home()).treasury.length, 1);
    await q("INSERT INTO portal_settings(tenant_id,public_business_name) VALUES($1,'Silver Pine Service')", [
      t,
    ]);
    const contact = uuid(),
      contactMail = contact + '@example.test';
    await q(
      'INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access,billing_contact) VALUES($1,$2,$3,$4,true,true)',
      [t, contact, client, 'J Lee']
    );
    await q(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary,verified_at) VALUES($1,$2,'email',$3,true,now())",
      [t, contact, contactMail]
    );
    assert.equal((await http('/hub/access/request', { tenantId: t, email: contactMail })).status, 202);
    const inbox = (
      await q(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
        [t, contactMail]
      )
    ).rows[0];
    const link = /#verify=([^\s]+)/.exec(inbox.body_text)![1];
    const hub = (await (await http('/hub/access/exchange', { token: link })).json()).sessionToken;
    assert(hub);
    const loan = await mutation('requestConsumerFinancing', 'MoneyRequest', {
      jobId: job,
      completionOn: date,
      residential: true,
    });
    assert.equal(loan.amountMinor, '100000');
    await callback('wisetack', { type: 'funded', ref: loan.ref, amountMinor: '100000' }, 409);
    await callback('wisetack', { type: 'approved', ref: loan.ref, amountMinor: '100000' }, 403, false);
    const applyPath = '/hub/financing/' + loan.id + '/application';
    let submit = await http(applyPath, { consent: true, decision: 'approve', commandId: uuid() }, hub);
    assert.equal(submit.status, 200, await submit.text());
    await q('UPDATE financial_service_sim_queue SET due_at=now() WHERE tenant_id=$1', [t]);
    assert.equal(await drainMoneyServiceQueue(worker, t), true);
    const confirmResponse = await http('/hub/financing/' + loan.id + '/confirm', { consent: true }, hub);
    assert.equal(
      confirmResponse.status,
      200,
      confirmResponse.status === 200 ? '' : await confirmResponse.text()
    );
    const verified = await confirmResponse.json();
    assert(verified.invoiceId);
    const fund = {
      type: 'funded' as const,
      eventId: uuid(),
      ref: loan.ref,
      amountMinor: '100000',
      feeMinor: '3900',
      at: new Date().toISOString(),
    };
    const funded = await callback('wisetack', fund);
    assert.equal((await callback('wisetack', fund)).paymentId, funded.paymentId);
    await callback('wisetack', { type: 'funded', ref: loan.ref, amountMinor: '100001', feeMinor: '3900' }, 409);
    assert.equal(
      (await q('SELECT state FROM invoices WHERE tenant_id=$1 AND id=$2', [t, verified.invoiceId])).rows[0]
        .state,
      'paid'
    );
    const refreshed = await graph('mutation($id:ID!){refreshCapitalOffers(commandId:$id)}', { id: uuid() });
    assert.equal(refreshed.ids.length, 2);
    let offer = (await home()).capital.find(
      (x: { repaymentMode: string }) => x.repaymentMode === 'sales_linked'
    );
    await callback('capital', { type: 'approved', ref: offer.ref });
    await callback('capital', { type: 'funded', ref: offer.ref, amountMinor: '1000000' });
    await callback('capital', {
      type: 'repayment',
      ref: 'sale-one',
      entityRef: offer.ref,
      amountMinor: '110000',
      feeMinor: '10000',
      kind: 'sales_linked',
    });
    assert.equal(
      (await home()).capital.find((x: { id: string }) => x.id === offer.id).remainingMinor,
      '990000'
    );
    await mutation('requestCapitalRepayment', 'CapitalRepay', {
      offerId: offer.id,
      amountMinor: '10000',
      password: pass,
    });
    await callback('treasury', { type: 'balance', ref: 'fa_local', amountMinor: '200000' });
    const holder = uuid();
    await q(
      "INSERT INTO treasury_cardholders(tenant_id,id,treasury_id,member_id,provider_ref,consented_at,shipping_name,shipping_address) VALUES($1,$2,$3,$4,'ich_test',now(),'Authorized holder',$5)",
      [
        t,
        holder,
        acct,
        member,
        JSON.stringify({
          line1: '10 Field St',
          city: 'Boston',
          state: 'MA',
          postal_code: '02101',
          country: 'US',
        }),
      ]
    );
    const newCard = await mutation('issueSpendCard', 'SpendIssue', { cardholderId: holder, password: pass });
    assert.equal(newCard.frozen, true);
    assert.match(newCard.lastFour, /^\d{4}$/);
    const controls = {
      cardId: card,
      dailyMinor: '50000',
      monthlyMinor: '80000',
      atmMinor: '10000',
      allowedCategories: ['hardware_stores'],
      frozen: false,
    };
    await mutation('setSpendCardControls', 'SpendControls', { ...controls, password: 'wrong' }, true);
    await mutation('setSpendCardControls', 'SpendControls', { ...controls, password: pass });
    const authorized = await callback('treasury', {
      type: 'authorize',
      ref: 'purchase-1',
      entityRef: 'ic_local',
      amountMinor: '10000',
      category: 'hardware_stores',
    });
    assert.equal(authorized.approved, true);
    assert.equal((await home()).treasury[0].availableMinor, '190000');
    assert.equal(
      (
        await callback('treasury', {
          type: 'authorize',
          ref: 'category-2',
          entityRef: 'ic_local',
          amountMinor: '1000',
          category: 'fast_food_restaurants',
        })
      ).reason,
      'category'
    );
    assert.equal(
      (
        await callback('treasury', {
          type: 'authorize',
          ref: 'atm-3',
          entityRef: 'ic_local',
          amountMinor: '30001',
          category: 'hardware_stores',
          atm: true,
        })
      ).reason,
      'atm_limit'
    );
    await callback('treasury', {
      type: 'capture',
      ref: 'purchase-1',
      entityRef: 'ic_local',
      amountMinor: '10000',
    });
    await mutation('setSpendCardControls', 'SpendControls', { ...controls, frozen: true, password: pass });
    assert.equal(
      (
        await callback('treasury', {
          type: 'authorize',
          ref: 'frozen-4',
          entityRef: 'ic_local',
          amountMinor: '1000',
          category: 'hardware_stores',
        })
      ).reason,
      'frozen'
    );
    const x = await mutation('requestTreasuryTransfer', 'TreasuryTransfer', {
      accountId: acct,
      destinationId: dest,
      amountMinor: '20000',
      password: pass,
    });
    assert.equal(x.state, 'pending');
    assert.equal((await home()).treasury[0].availableMinor, '170000');
    await q('UPDATE financial_service_sim_queue SET due_at=now() WHERE tenant_id=$1', [t]);
    while (await drainMoneyServiceQueue(worker, t)) {}
    assert.equal((await home()).transfers[0].state, 'settled');
    assert.equal(
      (await home()).capital.find((x: { id: string }) => x.id === offer.id).remainingMinor,
      '980000'
    );
    await callback('treasury', { type: 'transfer_returned', ref: x.ref, amountMinor: '20000' });
    assert.equal((await home()).treasury[0].balanceMinor, '190000');
    const obsolete = {
      type: 'balance' as const,
      ref: 'fa_local',
      amountMinor: '200000',
      at: '2020-01-01T00:00:00Z',
      eventId: uuid(),
    };
    const ledgerBefore = (await q('SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1', [t]))
      .rows[0].n;
    assert.equal((await callback('treasury', obsolete)).state, 'superseded');
    assert.equal((await callback('treasury', obsolete)).state, 'superseded');
    assert.equal((await home()).treasury[0].balanceMinor, '190000');
    assert.equal(
      (await q('SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1', [t])).rows[0].n,
      ledgerBefore,
    );
    await callback(
      'treasury',
      {
        type: 'balance',
        ref: 'fa_local',
        amountMinor: '200000',
        at: new Date(Date.now() + 60000).toISOString(),
      },
      409,
    );

    await callback('treasury', {
      type: 'treasury_credit',
      ref: 'payout-901',
      entityRef: 'fa_local',
      amountMinor: '4500',
    });
    assert.equal((await home()).treasury[0].balanceMinor, '194500');
    const inv = await graph('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}', {
      i: {
        commandId: uuid(),
        clientId: client,
        issuedOn: date,
        dueOn: date,
        currency: 'USD',
        lines: [{ description: 'Labor', quantity: '1', unitPriceMinor: '19500', taxable: false }],
      },
    });
    assert(inv.id);
    await mutation(
      'submitFundboxApplication',
      'FundboxConsent',
      { invoiceIds: [inv.id], consent: false },
      true
    );
    const appForm = await mutation('submitFundboxApplication', 'FundboxConsent', {
      invoiceIds: [inv.id],
      consent: true,
    });
    assert.equal(appForm.state, 'submitted');
    assert.equal(
      (await q('SELECT count(*)::int n FROM lender_disclosures WHERE tenant_id=$1', [t])).rows[0].n,
      1
    );
    await mutation(
      'activatePaymentGateway',
      'MoneyActivation',
      { gatewayId: alternative, supportReference: 'unsigned' },
      true
    );
    await mutation('activatePaymentGateway', 'MoneyActivation', {
      gatewayId: alternative,
      supportReference: 'signed-agreement',
    });
    assert.deepEqual(
      (await q('SELECT provider FROM payment_gateways WHERE tenant_id=$1 AND enabled', [t])).rows,
      [{ provider: 'square' }]
    );
    const checkout = await http(
      '/hub/invoices/' + inv.id + '/checkout',
      { commandId: uuid(), amountMinor: '19500' },
      hub
    );
    assert.equal(checkout.status, 200, checkout.status === 200 ? '' : await checkout.text());
    const checkoutAttempt = (await checkout.json()).attemptId;
    const simulatedPay = await http(
      '/hub/invoices/' + inv.id + '/simulate',
      { attemptId: checkoutAttempt, choice: 'approve' },
      hub
    );
    assert.equal(simulatedPay.status, 200, simulatedPay.status === 200 ? '' : await simulatedPay.text());
    while (await drainMoneyServiceQueue(worker, t)) {}
    assert.equal(
      (await home()).capital.find((o: { id: string }) => o.id === offer.id).remainingMinor,
      '978245'
    );
    const historical = new Date(Date.now() - 29 * 86400000).toISOString(),
      fixed = (await home()).capital.find((o: { repaymentMode: string }) => o.repaymentMode === 'biweekly');
    await callback('capital', { type: 'approved', ref: fixed.ref, at: historical });
    await callback('capital', { type: 'funded', ref: fixed.ref, amountMinor: '1000000', at: historical });
    while (await drainMoneyServiceQueue(worker, t)) {}
    assert.equal(
      (await home()).capital.find((o: { id: string }) => o.id === fixed.id).remainingMinor,
      '990000'
    );
    assert.equal(
      (
        await q(
          "SELECT count(*)::int n FROM funding_repayments WHERE tenant_id=$1 AND offer_id=$2 AND kind='biweekly'",
          [t, fixed.id]
        )
      ).rows[0].n,
      2
    );
    assert.equal(
      (
        await q(
          `SELECT count(*)::int n FROM (SELECT entry_id FROM journal_lines WHERE tenant_id=$1 GROUP BY entry_id HAVING SUM(debit_minor)<>SUM(credit_minor)) x`,
          [t]
        )
      ).rows[0].n,
      0
    );
  } finally {
    for (const [i, k] of ['FSM_MONEY_SIM_SECRET', 'FSM_API_ORIGIN'].entries()) {
      if (env[i] === undefined) delete process.env[k];
      else process.env[k] = env[i];
    }
    await server.close();
    await Promise.all([admin.end(), app.end(), identity.end(), worker.end()]);
  }
});
