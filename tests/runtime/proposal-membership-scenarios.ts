import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { processMemberships } from '../../services/worker/src/memberships.ts';
import { drainQuoteDelivery } from '../../services/worker/src/quote-delivery.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
export async function verifySalesLifecycle(
  context: TestContext,
  flow: 'proposal' | 'membership' | 'all' = 'all',
) {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    db = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    }),
    api = await buildServer({ appPool: db, identityPool: identity });
  const t = id(),
    owner = id(),
    ident = id(),
    client = id(),
    contact = id(),
    otherContact = id(),
    property = id(),
    gateway = id(),
    email = ident + '@example.test',
    password = 'Recurring test ' + id();
  let access = '',
    hub = '';
  async function rest(path: string, data?: object, bearer?: string, code = 200) {
    const r = await api.inject({
      method: data ? 'POST' : 'GET',
      url: path,
      headers: bearer ? { authorization: 'Bearer ' + bearer } : {},
      payload: data,
    });
    assert.equal(r.statusCode, code, r.body);
    return r.body ? r.json() : null;
  }
  async function graph(query: string, variables: object = {}) {
    const r = await rest(GRAPHQL_PATH, { query, variables }, access);
    assert(!r.errors, JSON.stringify(r.errors));
    return r.data;
  }
  async function command(name: string, type: string, input: object, fields: string) {
    return (await graph('mutation($i:' + type + '!){' + name + '(input:$i){' + fields + '}}', { i: input }))[
      name
    ];
  }
  async function wallet(outcome: string) {
    const setup = await rest('/hub/wallet/setup', { commandId: id(), consent: true }, hub);
    await rest('/hub/wallet/simulate', { setupId: setup.setupId, outcome }, hub);
    return (await rest('/hub/wallet/complete', { setupId: setup.setupId }, hub)).methodId;
  }
  async function login(contactId: string) {
    const email = contactId + '@example.test';
    await rest('/hub/access/request', { tenantId: t, email }, undefined, 202);
    const msg = (
      await admin.query(
        "SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 AND subject='Your secure Client Hub sign-in link' ORDER BY delivered_at DESC LIMIT 1",
        [t, email],
      )
    ).rows[0];
    return (await rest('/hub/access/exchange', { token: /#verify=([^\s]+)/.exec(msg.body_text)![1] }))
      .sessionToken;
  }
  try {
    await api.listen({ port: 0, host: '127.0.0.1' });
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Orchard Services','US','USD','America/New_York')",
      [t],
    );
    await admin.query(
      "INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent) VALUES($1,'Plus','paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),15,9900)",
      [t],
    );
    await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      ident,
      email,
      await hashPassword(password),
    ]);
    await admin.query(
      "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$3,'owner','active','Owner')",
      [t, owner, ident],
    );
    access = (await rest('/v1/session/login', { tenantId: t, email, password })).accessToken;
    await admin.query(
      "INSERT INTO clients(tenant_id,id,display_name,kind,created_by) VALUES($1,$2,'Alder House','person',$3)",
      [t, client, owner],
    );
    await admin.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'18 Orchard St','Albany','US')",
      [t, property, client],
    );
    for (const c of [contact, otherContact]) {
      await admin.query(
        "INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,hub_access) VALUES($1,$2,$3,'Billing contact',true,true)",
        [t, c, client],
      );
      await admin.query(
        "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
        [t, c, c + '@example.test'],
      );
    }
    await admin.query(
      "INSERT INTO payment_gateways(tenant_id,id,provider,country,merchant_ref,credential_ref,enabled) VALUES($1,$2,'stripe_connect','US','acct_demo','simulator:wallet',true)",
      [t, gateway],
    );

    hub = await login(contact);
    const today = (await admin.query("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS day"))
      .rows[0].day;
    await admin.query(
      `INSERT INTO financial_service_agreements(tenant_id,product,mode,partner,external_account,credential_ref,agreement_ref,effective_at)
      VALUES($1,'wisetack','simulator','Wisetack','test','simulator:wave1','consent',now())`,
      [t],
    );
    const tiers = ['Good', 'Better', 'Best'].map((name, i) => ({
      id: id(),
      position: i + 1,
      name,
      isRecommended: i === 1,
    }));
    const addon = id(),
      base = '/hub/quotes/';
    let job!: string;
    if (flow !== 'membership')
      await context.test('Mutually exclusive proposals, deposit and conversion', async () => {
        const category = await command(
          'saveCatalogCategory',
          'SaveCatalogCategoryInput',
          { commandId: id(), name: 'Systems' },
          'id',
        );
        const part = await command(
          'savePricebookItem',
          'SavePricebookItemInput',
          {
            commandId: id(),
            kind: 'material',
            currency: 'USD',
            name: 'Pump',
            unitCostMinor: '20000',
            unitPriceMinor: '150000',
          },
          'id',
        );
        const assembly = await command(
          'savePricebookItem',
          'SavePricebookItemInput',
          {
            commandId: id(),
            kind: 'assembly',
            currency: 'USD',
            name: 'Best system',
            categoryId: category.id,
            components: [{ itemId: part.id, quantity: '1', markupBps: 65000 }],
          },
          'id categoryId unitCostMinor unitPriceMinor',
        );
        assert.deepEqual(
          [assembly.categoryId, assembly.unitCostMinor, assembly.unitPriceMinor],
          [category.id, '20000', '150000'],
        );
        const q = await command(
          'createQuote',
          'CreateQuoteInput',
          {
            requestId: id(),
            clientId: client,
            propertyId: property,
            signatureRequired: true,
            depositMode: 'percent',
            depositBps: 1000,
            installmentTerms: [
              { label: 'Installation', kind: 'percentage', basisPoints: 3000 },
              { label: 'Inspection', kind: 'percentage', basisPoints: 2000 },
              { label: 'Final', kind: 'remainder' },
            ],
            options: tiers,
            lines: [
              ...tiers.map((o, i) => ({
                ...(i === 2 && { catalogItemId: assembly.id }),
                name: o.name + ' system',
                optionId: o.id,
                quantity: '1',
                unitPriceMinor: String(50000 * (i + 1)),
                unitCostMinor: '20000',
              })),
              {
                id: addon,
                name: 'Filter',
                quantity: '1',
                unitPriceMinor: '5000',
                optional: true,
                preselected: true,
              },
            ],
          },
          'id revision options{id totalMinor marginMinor financingPreview{eligible plans{monthlyMinor}}}',
        );
        assert.deepEqual(
          q.options.map((o: { totalMinor: string }) => o.totalMinor),
          ['55000', '105000', '155000'],
        );
        assert.equal(q.options[1].marginMinor, '85000');
        const opportunity = await admin.query(
          'SELECT value_minor::text FROM pipeline_opportunities WHERE tenant_id=$1 AND quote_id=$2',
          [t, q.id],
        );
        assert.equal(opportunity.rows[0].value_minor, q.options[1].totalMinor);
        assert(
          q.options.every((o: { financingPreview: { eligible: boolean } }) => o.financingPreview.eligible),
        );
        await command(
          'sendQuote',
          'SendQuoteInput',
          {
            commandId: id(),
            quoteId: q.id,
            expectedRevision: q.revision,
            contactId: contact,
            channel: 'email',
            includePdf: true,
            attachmentIds: [],
            reminderDays: [],
            internalReminderDays: [],
          },
          'id',
        );
        await drainQuoteDelivery(worker, t);
        const url = base + q.id;
        const proposal = await rest(url, undefined, hub);
        assert.equal(proposal.options.length, 3);
        assert.equal(proposal.options[1].costMinor, undefined);
        const field = id(),
          fieldEmail = field + '@example.test';
        await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
          field,
          fieldEmail,
          await hashPassword(password),
        ]);
        await admin.query(
          "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$2,'field_crew','active','Field crew')",
          [t, field],
        );
        await admin.query(
          `INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by)
        VALUES($1,$2,'quotes','read','all','allow',$3),($1,$2,'clients','read','all','allow',$3),($1,$2,'pricing','read',NULL,'deny',$3)`,
          [t, field, owner],
        );
        const fieldToken = (await rest('/v1/session/login', { tenantId: t, email: fieldEmail, password }))
          .accessToken;
        const fieldQuote = await rest(
          GRAPHQL_PATH,
          {
            query:
              'query($id:ID!){quote(id:$id){options{id costMinor marginMinor totalMinor financingPreview{eligible}}}}',
            variables: { id: q.id },
          },
          fieldToken,
        );
        assert(!fieldQuote.errors, JSON.stringify(fieldQuote.errors));
        assert(
          fieldQuote.data.quote.options.every(
            (o: {
              costMinor: string | null;
              marginMinor: string | null;
              totalMinor: string | null;
              financingPreview: unknown;
            }) =>
              o.costMinor === null &&
              o.marginMinor === null &&
              o.totalMinor === null &&
              o.financingPreview === null,
          ),
        );
        const selection = await rest(
          url + '/selection',
          { expectedRevision: q.revision, selectedOptionId: tiers[2].id, selectedIds: [] },
          hub,
        );
        assert.equal(selection.totalMinor, '150000');
        const approval = {
          requestId: id(),
          expectedRevision: q.revision,
          selectedIds: [addon],
          signature: { method: 'typed', name: 'Alder House', consent: true },
          consent: true,
        };
        await rest(url + '/approve', approval, hub, 400);
        const signed = await rest(url + '/approve', { ...approval, selectedOptionId: tiers[2].id }, hub);
        assert.equal(signed.depositMinor, '15500');
        assert.equal(
          (
            await admin.query(
              'SELECT selected_option_id FROM quote_acceptances WHERE tenant_id=$1 AND quote_id=$2',
              [t, q.id],
            )
          ).rows[0].selected_option_id,
          tiers[2].id,
        );
        const attempt = await rest(url + '/deposit-checkout', { commandId: id(), channel: 'card' }, hub);
        assert.equal(
          (await rest(url + '/deposit-simulate', { attemptId: attempt.attemptId, choice: 'approve' }, hub))
            .status,
          'succeeded',
        );
        job = (
          await command(
            'convertQuoteToJob',
            'ConvertQuoteInput',
            { quoteId: q.id, expectedRevision: q.revision, requestId: id() },
            'jobId',
          )
        ).jobId;
        const manual = await command(
          'createQuote',
          'CreateQuoteInput',
          {
            clientId: client,
            propertyId: property,
            requestId: id(),
            options: tiers.map((o) => ({ ...o, id: id() })),
          },
          'id revision options{id}',
        );
        const draft = await command(
          'saveQuoteDraft',
          'SaveQuoteDraftInput',
          {
            quoteId: manual.id,
            requestId: id(),
            expectedRevision: manual.revision,
            lines: manual.options.map((o: { id: string }, n: number) => ({
              optionId: o.id,
              name: 'Service ' + n,
              unitPriceMinor: '1000',
            })),
          },
          'id revision',
        );
        const onsite = {
          requestId: id(),
          quoteId: draft.id,
          expectedRevision: draft.revision,
          consent: true,
        };
        await assert.rejects(
          command(
            'captureOnsiteApproval',
            'ApproveQuoteInput',
            {
              ...onsite,
              selectedOptionId: id(),
              signature: { method: 'typed', name: 'Alder House', consent: true },
            },
            'id',
          ),
          /proposal options/,
        );
        assert.equal(
          (
            await command(
              'captureOnsiteApproval',
              'ApproveQuoteInput',
              {
                ...onsite,
                selectedOptionId: manual.options[0].id,
                signature: { method: 'typed', name: 'Alder House', consent: true },
              },
              'totalMinor',
            )
          ).totalMinor,
          '1000',
        );
        const lines = (
          await admin.query(
            'SELECT description FROM job_lines WHERE tenant_id=$1 AND job_id=$2 ORDER BY position',
            [t, job],
          )
        ).rows;
        assert.deepEqual(
          lines.map((l) => l.description),
          ['Best system', 'Filter'],
        );
      });
    if (flow !== 'membership')
      await context.test('Signed structured scope and immutable issued installments', async () => {
        const stages = () =>
          admin.query(
            `SELECT s.id,s.amount_minor,s.issued_at FROM progress_stages s JOIN progress_contracts c
        ON(c.tenant_id,c.id)=(s.tenant_id,s.contract_id) WHERE c.tenant_id=$1 AND c.job_id=$2 ORDER BY sequence`,
            [t, job],
          );
        const original = (await stages()).rows;
        assert.deepEqual(
          original.map((stage) => stage.amount_minor),
          ['15500', '46500', '31000', '62000'],
        );
        const [depositStage, firstMilestone] = original;
        const issue = (stageId: string) =>
          graph('mutation($i:FinancialIssueStage!){issueFinancialStage(input:$i)}', {
            i: { commandId: id(), jobId: job, stageId, issuedOn: today },
          });
        if (!depositStage.issued_at) await issue(depositStage.id);
        const issued = (await issue(firstMilestone.id)).issueFinancialStage;
        const before = (await stages()).rows;
        assert(before[0].issued_at);
        const target = (
          await admin.query(
            "SELECT id FROM job_lines WHERE tenant_id=$1 AND job_id=$2 AND description='Filter'",
            [t, job],
          )
        ).rows[0].id;
        const o = await command(
          'createJobChangeOrder',
          'CreateJobChangeOrderInput',
          {
            jobId: job,
            requestId: id(),
            title: 'Filter upgrade',
            scopeSummary: 'Replace filter and add wiring',
            lines: [
              {
                action: 'modify',
                targetJobLineId: target,
                description: 'HEPA filter',
                quantity: '1',
                unitPriceMinor: '10000',
              },
              { action: 'add', description: 'Wiring', quantity: '2', unitPriceMinor: '2500' },
            ],
          },
          'id',
        );
        await command(
          'sendJobChangeOrder',
          'ChangeOrderActionInput',
          { jobId: job, requestId: id(), changeOrderId: o.id },
          'id',
        );
        const sent = (await rest('/hub/change-orders', undefined, hub))[0];
        assert.equal(sent.totalDeltaMinor, '10000');
        await rest(
          '/hub/change-orders/respond',
          { id: o.id, action: 'approved', name: 'Alder House', signature: 'Alder House', consent: true },
          hub,
        );
        const after = (await stages()).rows;
        const immutable = await admin.query(
          'SELECT total_minor::text amount FROM invoices WHERE tenant_id=$1 AND id=$2',
          [t, issued.id],
        );
        assert.equal(immutable.rows[0].amount, firstMilestone.amount_minor);
        const beforeOpen = before.filter((stage) => !stage.issued_at);
        const afterOpen = after.filter((stage) => !stage.issued_at);
        assert.equal(afterOpen.length, 2);
        assert.equal(Number(afterOpen[0].amount_minor) - Number(beforeOpen[0].amount_minor), 2000);
        assert.equal(Number(afterOpen[1].amount_minor) - Number(beforeOpen[1].amount_minor), 8000);
        assert.deepEqual(
          after.filter((stage) => stage.issued_at),
          before.filter((stage) => stage.issued_at),
        );
        const invoice = (await issue(afterOpen[0].id)).issueFinancialStage;
        await rest(
          '/hub/invoices/' + invoice.id + '/checkout',
          { commandId: id(), amountMinor: '100' },
          hub,
          409,
        );
        assert.equal(sent.version, 1);
        const revision = await command(
          'createJobChangeOrder',
          'CreateJobChangeOrderInput',
          {
            jobId: job,
            requestId: id(),
            title: 'Second change',
            scopeSummary: 'Additional support',
            lines: [{ action: 'add', description: 'Support', quantity: '1', unitPriceMinor: '1000' }],
          },
          'id',
        );
        const orders = (
          await graph('query($j:ID!){listJobChangeOrders(jobId:$j){id version status}}', { j: job })
        ).listJobChangeOrders;
        assert.deepEqual(orders, [
          { id: revision.id, version: 2, status: 'draft' },
          { id: o.id, version: 1, status: 'approved' },
        ]);
        assert.equal(
          after.reduce((s, x) => s + Number(x.amount_minor), 0),
          165000,
        );
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int n FROM job_lines WHERE tenant_id=$1 AND job_id=$2 AND description IN ('HEPA filter','Wiring')",
              [t, job],
            )
          ).rows[0].n,
          2,
        );
        assert.equal(
          (
            await admin.query(
              'SELECT bool_and(NOT allow_customer_partial) locked FROM invoices WHERE tenant_id=$1 AND progress_stage_id IS NOT NULL',
              [t],
            )
          ).rows[0].locked,
          true,
        );
      });
    if (flow !== 'proposal')
      await context.test('Member terms, saved card renewals, recovery and visit balances', async () => {
        const card = await wallet('visa'),
          category = id(),
          repair = id(),
          tune = id(),
          service = id(),
          equipment = id();
        await admin.query("INSERT INTO catalog_categories(tenant_id,id,name) VALUES($1,$2,'Repairs')", [
          t,
          category,
        ]);
        await admin.query(
          `INSERT INTO catalog_items(tenant_id,id,name,kind,currency,unit_price_minor,unit_cost_minor,category_id)
        VALUES($1,$2,'Repairs','service','USD',10000,1000,$4),($1,$3,'Tune-up','service','USD',5000,1000,NULL)`,
          [t, repair, tune, category],
        );
        await admin.query(
          'INSERT INTO services(tenant_id,id,catalog_item_id,slot,duration_minutes) VALUES($1,$2,$3,1,60)',
          [t, service, tune],
        );
        await admin.query(
          "INSERT INTO property_equipment(tenant_id,id,property_id,model,serial_number) VALUES($1,$2,$3,'Air handler','123')",
          [t, equipment, property],
        );
        const offer = await command(
          'createMembershipOffer',
          'MembershipOfferInput',
          {
            requestId: id(),
            code: 'CARE',
            name: 'Home care',
            renewalPeriod: '1 year',
            currency: 'USD',
            feeMinor: '10000',
            priorityBooking: true,
            discountMode: 'percent',
            discountBps: 1500,
            discountCategoryId: category,
          },
          'id',
        );
        const benefit = await command(
          'upsertMembershipBenefit',
          'MembershipBenefitInput',
          { offerId: offer.id, serviceId: service, includedQuantity: '2' },
          'id',
        );
        const start = (await admin.query("SELECT ($1::date-interval '1 year')::date::text d", [today]))
          .rows[0].d;
        const m = await command(
          'enrollClientMembership',
          'EnrollMembershipInput',
          {
            requestId: id(),
            clientId: client,
            offerId: offer.id,
            startsOn: start,
            autoRenew: true,
            autoCharge: true,
            paymentMethodId: card,
            equipmentIds: [equipment],
          },
          'id',
        );
        const cycle = () =>
          command(
            'billMembershipCycle',
            'BillMembershipInput',
            { membershipId: m.id, cycleDate: today },
            'id status',
          );
        const initial = await command(
          'billMembershipCycle',
          'BillMembershipInput',
          { membershipId: m.id, cycleDate: start },
          'id status',
        );
        assert.equal(initial.status, 'paid');
        await admin.query(
          "INSERT INTO invoice_sim_outcomes(tenant_id,gateway_id,client_id,outcome) VALUES($1,$2,$3,'decline')",
          [t, gateway, client],
        );
        const workerDb = await worker.connect();
        try {
          await workerDb.query('BEGIN');
          await workerDb.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
          await workerDb.query('SELECT fsm.process_membership_renewals()');
          await workerDb.query('COMMIT');
        } finally {
          workerDb.release();
        }
        await processMemberships(worker, t);
        assert.equal((await cycle()).status, 'failed');
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int n FROM outbox_events WHERE tenant_id=$1 AND topic='membership.payment_failed'",
              [t],
            )
          ).rows[0].n,
          1,
        );
        assert.equal((await rest('/hub/memberships', undefined, hub))[0].state, 'past_due');
        await admin.query(
          "UPDATE invoice_sim_outcomes SET outcome='approve',settles_at=now() WHERE tenant_id=$1",
          [t],
        );
        await command(
          'recoverPastDueMembership',
          'RecoverMembershipInput',
          { membershipId: m.id, paymentMethodId: card },
          'id',
        );
        await processMemberships(worker, t);
        assert.equal((await cycle()).status, 'paid');
        const money = (
          await admin.query(
            `SELECT count(*)::int n FROM membership_billing_cycles b JOIN payments p ON(p.tenant_id,p.id)=(b.tenant_id,b.payment_id)
        JOIN invoices i ON(i.tenant_id,i.id)=(b.tenant_id,b.invoice_id)
        JOIN journal_entries charge ON(charge.tenant_id,charge.id)=(p.tenant_id,p.posted_entry_id) AND charge.posted
        JOIN journal_entries issue ON(issue.tenant_id,issue.id)=(i.tenant_id,i.issue_entry_id) AND issue.posted
        WHERE b.tenant_id=$1 AND i.state='paid'`,
            [t],
          )
        ).rows[0];
        assert.equal(money.n, 2);
        const quote = await command(
          'createQuote',
          'CreateQuoteInput',
          {
            requestId: id(),
            clientId: client,
            propertyId: property,
            lines: [{ catalogItemId: repair }, { catalogItemId: tune }],
          },
          'id revision totalMinor memberDiscountName memberDiscountMinor',
        );
        assert.equal(quote.totalMinor, '13500');
        assert.equal(quote.memberDiscountMinor, '1500');
        assert.equal(quote.memberDiscountName, 'Home care');
        await command(
          'captureOnsiteApproval',
          'ApproveQuoteInput',
          {
            requestId: id(),
            quoteId: quote.id,
            expectedRevision: quote.revision,
            consent: true,
            signature: { method: 'typed', name: 'Alder House', consent: true },
          },
          'id',
        );
        const repairJob = (
          await command(
            'convertQuoteToJob',
            'ConvertQuoteInput',
            {
              requestId: id(),
              quoteId: quote.id,
              expectedRevision: quote.revision,
            },
            'jobId',
          )
        ).jobId;
        let slot = 0;
        const invoice = (
          await graph('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}', {
            i: {
              commandId: id(),
              clientId: client,
              issuedOn: today,
              dueOn: today,
              currency: 'USD',
              lines: [
                {
                  catalogItemId: repair,
                  description: 'Repair',
                  quantity: '1',
                  unitPriceMinor: '100000',
                  taxable: false,
                },
                {
                  catalogItemId: tune,
                  description: 'Tune-up',
                  quantity: '1',
                  unitPriceMinor: '5000',
                  taxable: false,
                },
              ],
            },
          })
        ).issueFinancialInvoice;
        assert.equal(invoice.totalMinor, '90000');
        const checkout = await rest('/hub/invoices/' + invoice.id + '/payment-options', undefined, hub);
        assert(checkout.financingPreview.eligible);
        assert.equal(checkout.financingPreview.plans[0].monthlyMinor, '15000');
        const memberDiscount = (
          await admin.query('SELECT member_discount FROM invoices WHERE tenant_id=$1 AND id=$2', [
            t,
            invoice.id,
          ])
        ).rows[0].member_discount;
        assert.equal(memberDiscount.amountMinor, '15000');
        assert.equal(memberDiscount.membershipId, m.id);
        async function complete(explicitBenefit = false) {
          const v = id(),
            s = id();
          await admin.query(
            "INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,duration_minutes,tzid,state) VALUES($1,$2,'visit','Tune-up',$3,$4,60,'UTC','open')",
            [t, s, property, today],
          );
          await admin.query(
            'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,$5)',
            [t, v, repairJob, s, ++slot],
          );
          return command(
            'completeJobVisit',
            'CompleteJobVisitInput',
            {
              requestId: id(),
              visitId: v,
              expectedVersion: 1,
              ...(explicitBenefit && { benefitId: benefit.id }),
            },
            'visitId',
          );
        }
        // Exercise both worker-first and completion-first ordering for this renewal period.
        assert.equal((await rest('/hub/memberships', undefined, hub))[0].reminders[0].status, 'pending');
        await admin.query(
          'DELETE FROM membership_benefit_reminders WHERE tenant_id=$1 AND membership_id=$2',
          [t, m.id],
        );
        await complete();
        await processMemberships(worker, t);
        const member = (await rest('/hub/memberships', undefined, hub))[0];
        assert.equal(member.reminders.length, 1);
        assert.equal(member.reminders[0].status, 'redeemed');
        assert.deepEqual(member.equipmentIds, [equipment]);
        assert.equal(member.benefits[0].remainingQuantity, '1');
        assert(member.priorityBooking);
        await complete(true);
        await assert.rejects(complete(), /included visits/);
      });
  } finally {
    await api.close();
    await Promise.all([admin.end(), db.end(), identity.end(), worker.end()]);
  }
}
