import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { createCommandIntent } from '../../apps/web/components/command-intent.ts';
import { percentToBasisPoints } from '../../apps/web/components/commission-inputs.ts';
import { priceQuote } from '../../packages/domains/src/quote-pricing.ts';
import { salesFixture } from './fixtures/sales-lifecycle.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = (file: string) => readFileSync(join(root, file), 'utf8');
const panel = (name: string) => source('apps/web/components/' + name + '.tsx');

test('Retry, acknowledge and start a new form intent independently in each panel', () => {
  for (const [name, op] of [
    ['MembershipsPanel', 'enrollClientMembership'],
    ['InventoryPanel', 'transferStock'],
    ['jobs/ChangeOrdersPanel', 'createJobChangeOrder'],
  ]) {
    const intents = createCommandIntent();
    const payload = { clientId: id(), line: 'first' };
    const first = intents.id(op, payload);
    intents.id('edit', { id: id() });
    assert.equal(intents.id(op, { ...payload }), first);
    const second = intents.id(op, { ...payload, line: 'second' });
    assert.notEqual(second, first);
    intents.acknowledge(op);
    assert.notEqual(intents.id(op, { ...payload, line: 'second' }), second);
    const ui = panel(name);
    assert.match(ui, /intent\.id\(op,/);
    assert.match(ui, /intent\.acknowledge\(op(?:, form)?\)/);
    assert.match(ui, /fieldset disabled=\{busy\}/);
    assert.match(ui, /form\??\.reset\(/);
    assert.match(ui, /ConfirmButton/);
  }
  const receipts = createCommandIntent();
  const firstForm = {} as HTMLFormElement,
    otherForm = {} as HTMLFormElement;
  const firstReceipt = receipts.id('receive', { line: 'first' }, firstForm);
  receipts.id('receive', { line: 'other' }, otherForm);
  receipts.acknowledge('receive', otherForm);
  assert.equal(receipts.id('receive', { line: 'first' }, firstForm), firstReceipt);
  const change = panel('jobs/ChangeOrdersPanel');
  assert.match(change, /if \(!f\.has\('consent'\)\) return/);
  assert.match(change, /name="consent" required/);
  assert.match(change, /declineJobChangeOrder/);
  assert.match(panel('ConfirmButton'), /onClick=\{\(\) => setPending\(record\)\}/);
  for (const name of ['ProjectsPanel', 'BusinessUnitsPanel', 'AccountingDashboard'])
    assert.match(panel(name), /confirmRecord|ConfirmButton/);
});

test('Commission forms consistently use tenant currency and enter rates in percent', () => {
  for (const [input, bps] of [
    ['0', 0],
    ['0.01', 1],
    ['7.25', 725],
    ['100', 10000],
  ] as const)
    assert.equal(percentToBasisPoints(input), bps);
  const ui = panel('CommissionsPanel');
  assert.doesNotMatch(ui, /['"]USD['"]|Amount \(dollars\)/);
  assert.match(ui, /toMinor\(value, currency\)/);
  assert.match(ui, /percentToBasisPoints\(get\('rate'\)\)/);
  assert.match(ui, /percentToBasisPoints\(get\('percent' \+ i\)\)/);
  assert.match(ui, /calculateJobCommissions/);
  assert.match(ui, /calculateInvoiceCommissions/);
});

test('Every literal web translation key resolves in Spanish, including dynamic Shell groups', () => {
  const lib = join(root, 'apps/web/lib');
  const keys = new Set<string>();
  for (const file of readdirSync(lib).filter((f) => /^es-.*\.json$/.test(f))) {
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(join(lib, file), 'utf8'))))
      if (typeof v === 'string' && v.trim()) keys.add(k);
  }
  const catalog = ts.createSourceFile('es.ts', source('apps/web/lib/es.ts'), 99, true);
  function collect(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.initializer) && node.initializer.text)
      keys.add(ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text : '');
    ts.forEachChild(node, collect);
  }
  collect(catalog);
  const missing: string[] = [];
  for (const file of readdirSync(join(root, 'apps/web/components'), {
    recursive: true,
    encoding: 'utf8',
  }).filter((f) => f.endsWith('.tsx'))) {
    const ast = ts.createSourceFile(file, panel(file.slice(0, -4)), 99, true, ts.ScriptKind.TSX);
    function check(node: ts.Node) {
      let label: ts.Node | undefined;
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(ast);
        if (callee === 't') label = node.arguments[0];
        if (file === 'Shell.tsx' && callee === 'tool') label = node.arguments[2];
      }
      if (file === 'Shell.tsx' && ts.isPropertyAssignment(node) &&
          ['label', 'reason', 'title'].includes(node.name.getText(ast))) label = node.initializer;
      if (label && ts.isStringLiteralLike(label) && !keys.has(label.text.trim()))
        missing.push(file + ' ' + label.text.trim());
      ts.forEachChild(node, check);
    }
    check(ast);
  }
  for (const key of [
    'Operations',
    'Sales',
    'Finance',
    'Pricebook',
    'Replenishment',
    'Commissions',
    'Bookkeeping',
    'This workspace requires access to all memberships.',
  ])
    if (!keys.has(key)) missing.push(key);
  assert.deepEqual(missing, []);
});

test('Office money, dispatch and request readers round-trip through the authorized API', async (suite) => {
  const { admin, t, owner, today, client, contact, property, command, graph, rest } =
    await salesFixture(suite);
  const issue = (input: object) =>
    graph('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}', {
      i: {
        clientId: client,
        currency: 'USD',
        commandId: id(),
        issuedOn: today,
        ...input,
      },
    });
  const request = async (requestId: string) =>
    (
      await graph(
        `query($id:ID!){intakeRequest(requestId:$id){formId hasServices
    questionLabels duplicateCandidates{id name contact address} conversion{target targetId} schedulingForms{id name}}}`,
        { id: requestId }
      )
    ).intakeRequest;
  const inquiry = async () =>
    (
      await command(
        'recordInquiry',
        'RecordInquiryInput',
        { clientId: client, propertyId: property, commandId: id(), summary: 'Assess meter' },
        'id'
      )
    ).id;
  await suite.test(
    'Staff inquiry chooses an eligible published form and converts an offered appointment',
    async () => {
      await admin.query(
        'UPDATE properties SET location=ST_SetSRID(ST_MakePoint(-73.75,42.65),4326) WHERE tenant_id=$1 AND id=$2',
        [t, property]
      );
      const question = id();
      const input = {
        name: 'Office appointment',
        slug: 'office-appointment',
        bookingType: 'request',
        timezone: 'America/New_York',
        pages: [{ heading: 'Site', questions: [{ id: question, label: 'Which meter?', kind: 'text' }] }],
        workWindows: [{ memberId: owner, isoWeekday: 1, localStart: '09:00', localEnd: '16:00' }],
      };
      const form = await command(
        'publishBookingForm',
        'PublishBookingFormInput',
        { ...input, commandId: id() },
        'formId token version'
      );
      const submission = await rest(
        '/public/forms/' + form.token + '/requests',
        {
          version: form.version,
          submissionKey: id(),
          name: 'Contact',
          email: contact + '@example.test',
          summary: 'Street meter',
          address: {
            line: '20 Orchard St',
            city: 'Albany',
            country: 'US',
            region: 'NY',
            postalCode: '12207',
            latitude: 42.65,
            longitude: -73.75,
          },
          answers: { [question]: 'Outdoors' },
          photos: [],
        },
        undefined,
        201
      );
      await command(
        'publishBookingForm',
        'PublishBookingFormInput',
        {
          ...input,
          formId: form.formId,
          expectedVersion: form.version,
          commandId: id(),
          pages: [{ heading: 'Revised', questions: [{ id: question, label: 'New label', kind: 'text' }] }],
        },
        'formId'
      );
      const detail = await request(submission.requestId);
      assert.equal(detail.questionLabels[question], 'Which meter?');
      assert.equal(detail.duplicateCandidates[0].name, 'Alder House');
      assert.match(detail.duplicateCandidates[0].address, /Orchard/);
      assert.match(detail.duplicateCandidates[0].contact, /Billing contact/);
      const quote = await command(
        'convertRequest',
        'ConvertRequestInput',
        { commandId: id(), requestId: submission.requestId, target: 'quote' },
        'target targetId'
      );
      assert.deepEqual((await request(submission.requestId)).conversion, quote);
      const requestId = await inquiry(),
        record = await request(requestId);
      assert.equal(record.formId, null);
      assert.deepEqual(record.schedulingForms, [{ id: form.formId, name: input.name }]);
      const day = (await admin.query('SELECT (current_date+7)::text AS day')).rows[0].day;
      async function slots(requestId: string, assessment = false) {
        return (
          await graph(
            'query($id:ID!,$f:ID!,$d:String!,$a:Boolean!){requestSchedulingSlots(requestId:$id,formId:$f,fromDay:$d,assessment:$a)}',
            { id: requestId, f: form.formId, d: day, a: assessment }
          )
        ).requestSchedulingSlots;
      }
      const [startsAt] = await slots(requestId);
      assert.ok(startsAt);
      const target = await command(
        'convertRequest',
        'ConvertRequestInput',
        { commandId: id(), requestId, formId: form.formId, target: 'job', startsAt },
        'target targetId'
      );
      assert.deepEqual((await request(requestId)).conversion, target);
      const other = await inquiry();
      const assessment = await command(
        'scheduleAssessment',
        'ScheduleAssessmentInput',
        { commandId: id(), requestId: other, formId: form.formId, startsAt: (await slots(other, true))[0] },
        'status assessmentId'
      );
      assert.ok(assessment.assessmentId);
    }
  );

  await suite.test(
    'Identical full-job retries replay, a fresh full-job issuance is rejected and manual invoices remain available',
    async () => {
      const job = id();
      await admin.query(
        `INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency)
      VALUES($1,$2,$3,$4,1000,'one_off','Repair','active','USD')`,
        [t, job, client, property]
      );
      await admin.query(
        "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,tax_code) VALUES($1,$2,0,'Repair',1,10000,0,'exempt')",
        [t, job]
      );
      const input = { commandId: id(), jobId: job, requireUnbilledJob: true };
      const first = await issue(input);
      assert.deepEqual(await issue(input), first);
      await assert.rejects(issue({ ...input, commandId: id() }), /has an invoice/);
      const manual = await issue({
        lines: [{ description: 'Extra', quantity: '1', unitPriceMinor: '500', taxable: false }],
      });
      assert.notEqual(manual.issueFinancialInvoice.id, first.issueFinancialInvoice.id);
      const page = await graph('query($i:BillingInvoicePageInput!){financialInvoicePage(input:$i)}', {
        i: { jobId: job },
      });
      assert.deepEqual(
        page.financialInvoicePage.items.map((r: { id: string }) => r.id),
        [first.issueFinancialInvoice.id]
      );
      const ui = panel('billing/Billing');
      assert.match(ui, /source === 'job' && \{ jobId: createJob\.id, requireUnbilledJob: true/);
      assert.match(ui, /if \(source === 'job'\) createJob\.select\(''\)/);
      for (const purpose of ['create', 'deposit'])
        assert.ok(new RegExp("purpose: '" + purpose + "' \}, rev(?:ision)?, false").test(ui));
    }
  );

  await suite.test(
    'Active fixed savings match currency and the editor prices one membership with commercial precedence',
    async () => {
      const lines = [{ description: 'Inspection', quantity: '1', unitPriceMinor: '10000', taxable: false }];
      const offer = await command(
        'createMembershipOffer',
        'MembershipOfferInput',
        {
          requestId: id(),
          code: 'fixed',
          name: 'Service club',
          renewalPeriod: '1 month',
          currency: 'USD',
          feeMinor: '1500',
          discountMode: 'fixed',
          discountFixedMinor: '700',
        },
        'id'
      );
      const enroll = {
        requestId: id(),
        offerId: offer.id,
        clientId: client,
        startsOn: today,
        billInitialTerm: true,
      };
      const enrollment = await command('enrollClientMembership', 'EnrollMembershipInput', enroll, 'id');
      assert.deepEqual(
        await command('enrollClientMembership', 'EnrollMembershipInput', enroll, 'id'),
        enrollment
      );
      const initialBills = await admin.query(
        'SELECT invoice_id FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2',
        [t, enrollment.id]
      );
      assert.equal(initialBills.rowCount, 1);
      assert.ok(initialBills.rows[0].invoice_id);
      assert.notDeepEqual(
        await command(
          'enrollClientMembership',
          'EnrollMembershipInput',
          { ...enroll, requestId: id() },
          'id'
        ),
        enrollment
      );
      assert.equal((await issue({ currency: 'JPY', lines })).issueFinancialInvoice.totalMinor, '10000');
      assert.equal((await issue({ currency: 'USD', lines })).issueFinancialInvoice.totalMinor, '9300');
      assert.equal((await issue({ discountMinor: '100', lines })).issueFinancialInvoice.totalMinor, '9900');
      const percent = await command(
        'createMembershipOffer',
        'MembershipOfferInput',
        {
          requestId: id(),
          code: 'percent',
          name: 'Premier',
          renewalPeriod: '1 month',
          currency: 'USD',
          feeMinor: '0',
          discountMode: 'percent',
          discountBps: 1250,
        },
        'id'
      );
      await command(
        'enrollClientMembership',
        'EnrollMembershipInput',
        { ...enroll, requestId: id(), offerId: percent.id, billInitialTerm: false },
        'id'
      );
      assert.equal((await issue({ currency: 'JPY', lines })).issueFinancialInvoice.totalMinor, '8750');
      const quoteLine = { id: id(), name: 'Inspection', quantity: '1', unitPriceMinor: '10000', taxBps: 800 };
      const quote = await command(
        'createQuote',
        'CreateQuoteInput',
        {
          requestId: id(),
          clientId: client,
          propertyId: property,
          depositMode: 'percent',
          depositBps: 2000,
          lines: [quoteLine],
        },
        'id totalMinor depositMinor memberDiscountName memberDiscountMinor'
      );
      const { quoteDraftBenefits } = await graph(
        'query($q:ID!,$l:[QuoteBenefitLine!]!){quoteDraftBenefits(quoteId:$q,lines:$l)}',
        { q: quote.id, l: [{ id: quoteLine.id }] }
      );
      const price = priceQuote([quoteLine], {
        memberDiscount: quoteDraftBenefits,
        depositMode: 'percent',
        depositBps: 2000,
      });
      assert.deepEqual(
        [price.memberName, price.memberDiscountMinor, price.totalMinor, price.depositMinor],
        ['Premier', '1250', '9450', '1890']
      );
      assert.deepEqual(
        [quote.memberDiscountName, quote.memberDiscountMinor, quote.totalMinor, quote.depositMinor],
        ['Premier', '1250', '9450', '1890']
      );
      assert.equal(
        priceQuote([quoteLine], { memberDiscount: quoteDraftBenefits, globalDiscountBps: 100 })
          .memberDiscountMinor,
        '0'
      );
      assert.match(panel('quotes/QuoteEditor'), /memberDiscount:\s*benefits\.data/);
      const finance = (amount: string) =>
        graph(
          'query($q:ID!,$a:String!){quoteFinancingEstimate(quoteId:$q,amountMinor:$a){eligible plans{months monthlyMinor}}}',
          { q: quote.id, a: amount }
        );
      assert.equal((await finance('60000')).quoteFinancingEstimate, null);
      await admin.query(
        `INSERT INTO financial_service_agreements(tenant_id,product,mode,partner,external_account,credential_ref,agreement_ref,effective_at)
      VALUES($1,'wisetack','simulator','Wisetack','test','simulator:track1','consent',now())`,
        [t]
      );
      // A legacy simulator agreement cannot supply lender quotes at either amount.
      const unavailable = { eligible: false, plans: [] };
      assert.deepEqual((await finance('60000')).quoteFinancingEstimate, unavailable);
      assert.deepEqual((await finance('49999')).quoteFinancingEstimate, unavailable);
      const statement = await graph('query($id:ID!){financialStatement(clientId:$id,currency:"JPY")}', {
        id: client,
      });
      assert.deepEqual(statement.financialStatement.availableCurrencies, ['JPY', 'USD']);
    }
  );

  await suite.test(
    'Dispatch bootstraps saved depot coordinates and workspace tools match staff scope',
    async () => {
      const depot = { address: 'Warehouse', latitude: 42.65, longitude: -73.75 };
      await graph('mutation($i:DispatchDepotInput!){setRouteDepot(input:$i)}', {
        i: {
          commandId: id(),
          address: depot.address,
          point: { latitude: depot.latitude, longitude: depot.longitude },
        },
      });
      const data = await graph(
        '{dispatchResources{routeDepot{address latitude longitude}} staffWorkspaceIdentity{tools currency}}'
      );
      assert.deepEqual(data.dispatchResources.routeDepot, depot);
      assert.equal(data.staffWorkspaceIdentity.currency, 'USD');
      for (const capability of [
        'projects',
        'memberships',
        'replenishment',
        'commissions',
        'commissionRules',
        'configureCommissions',
        'editReplenishment',
        'replenishmentChoices',
      ])
        assert.ok(data.staffWorkspaceIdentity.tools.includes(capability), capability);
      const shell = panel('Shell');
      assert.equal(shell.match(/tool\([^\n]+,\s*'\/memberships'/g)?.length, 1);
      await admin.query(
        "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by) VALUES($1,$2,'inventory','read','deny',$2)",
        [t, owner]
      );
      const restricted = await graph('{staffWorkspaceIdentity{tools} listReplenishmentRuns{id}}');
      assert.ok(restricted.staffWorkspaceIdentity.tools.includes('editReplenishment'));
      assert.ok(!restricted.staffWorkspaceIdentity.tools.includes('replenishmentChoices'));
      await admin.query("UPDATE members SET role_key='field_crew' WHERE tenant_id=$1 AND id=$2", [t, owner]);
      const crew = await graph('{staffWorkspaceIdentity{tools} listCommissionEntries{id}}');
      assert.ok(crew.staffWorkspaceIdentity.tools.includes('commissions'));
      for (const tool of [
        'projects',
        'memberships',
        'replenishment',
        'commissionRules',
        'configureCommissions',
      ])
        assert.ok(!crew.staffWorkspaceIdentity.tools.includes(tool), tool);
    }
  );
});
