import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { before, after, test } from 'node:test';
import { Pool } from 'pg';
import { FieldDayStore } from '../../packages/domains/src/field-sync-store.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { reserveInvoiceCharge, settleInvoiceCharge } from '../../packages/domains/src/financial-payments.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';

const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
  identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
const tenant = id(),
  owner = id(),
  email = id() + '@example.test',
  password = id(),
  today = new Date().toISOString().slice(0, 10);
let api: Awaited<ReturnType<typeof buildServer>>,
  field: Awaited<ReturnType<typeof seedFieldDay>>,
  token: string;
async function query(text: string, variables: Record<string, unknown> = {}) {
  const res = await api.inject({
    method: 'POST',
    url: '/api/graphql/2026-11-01',
    headers: { authorization: 'Bearer ' + token },
    payload: { query: text, variables },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().errors, undefined, res.body);
  return res.json().data;
}
async function mutation(op: string, type: string, input: object, selection = '') {
  return (
    await query(
      'mutation($i:' + type + '!){' + op + '(input:$i)' + (selection ? '{' + selection + '}' : '') + '}',
      { i: input },
    )
  )[op];
}
before(async () => {
  const identityId = id();
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Fixpack contractor','US','USD','UTC')",
    [tenant],
  );
  await fixture.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',15,'paid','month_to_month',tstzrange(now()-interval '1 day',null),9900)",
    [tenant],
  );
  await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identityId,
    email,
    await hashPassword(password),
  ]);
  await fixture.query(
    "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Owner','owner','active',now())",
    [tenant, owner, identityId],
  );
  field = await seedFieldDay(fixture, tenant);
  api = await buildServer({ appPool: app, identityPool: identity });
  const login = await api.inject({
    method: 'POST',
    url: '/v1/session/login',
    payload: { tenantId: tenant, email, password },
  });
  assert.equal(login.statusCode, 200, login.body);
  token = login.json().accessToken;
});
after(async () => {
  await api?.close();
  await Promise.all([fixture.end(), app.end(), identity.end()]);
});

// Exercise the native client modules on Node with only OS services and the network boundary replaced.
function mobileModules(sources: Record<string, string>) {
  return registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.includes('/apps/mobile/src/') && Object.hasOwn(sources, specifier))
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(sources[specifier]) };
      return next(specifier, context);
    },
  });
}
test('G-01 expiry preserves queued work, photo drafts and identity until replay or explicit discard', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const files = new Set<string>();
  const openStore = () =>
    new FieldDayStore(
      {
        async exec(s) {
          db.exec(s);
        },
        async run(s, ...args) {
          db.prepare(s).run(...args);
        },
        async all<T>(s: string, ...args: (string | number | null)[]) {
          return db.prepare(s).all(...args) as T[];
        },
      },
      {
        async keys() {
          return [...files];
        },
        async remove(hash) {
          files.delete(hash);
        },
        async store(f) {
          files.add(f.hash);
        },
      },
      id,
    );
  let store = openStore();
  const visit = {
    id: id(),
    jobId: field.job,
    title: 'Service',
    clientName: 'Customer',
    address: 'Site',
    instructions: '',
    version: 1,
    startsAt: null,
    endsAt: null,
    localDay: today,
    timezone: 'UTC',
    routePosition: null,
    completed: false,
    allowNotes: true,
    allowTimer: false,
    allowComplete: true,
    checklists: [],
  };
  await store.open();
  await store.saveSnapshot({
    tenantId: tenant,
    memberId: owner,
    localDay: today,
    timezone: 'UTC',
    asOf: new Date().toISOString(),
    deviceId: id(),
    visits: [visit],
  });
  const op = await store.enqueue(visit.id, { kind: 'add_note', body: 'Completed inspection', assetIds: [] });
  const photo = { hash: 'a'.repeat(64), size: 16, name: 'repair.jpg', mimeType: 'image/jpeg' };
  await store.saveDraft(visit.id, 'Unsent draft', photo);
  const vault = new Map<string, string>(),
    erased: string[] = [];
  Object.assign(globalThis, {
    __DEV__: true,
    packVault: vault,
    packLocal: {
      fieldStorage: async () => ({ store }),
      eraseFieldStorage: async (v: { memberId: string }) => {
        erased.push(v.memberId);
        await store.signOut();
      },
    },
  });
  const hooks = mobileModules({
    'react-native': "export const Platform={OS:'ios'}",
    'expo-secure-store':
      'export const getItemAsync=k=>packVault.get(k),setItemAsync=(k,v)=>packVault.set(k,v),deleteItemAsync=k=>packVault.delete(k)',
    './locale': 'export const t=x=>x,translateError=x=>x',
    './upload': 'export const pickAndSend=()=>{}',
    '../../../packages/domains/src/field-sync-store': 'export class SyncIssue extends Error{}',
    './field/local': 'export const {fieldStorage,eraseFieldStorage}=packLocal',
    './payment-intents':
      'export const pendingPaymentCount=async()=>0;export const erasePaymentIntents=async()=>{}',
    './vehicle/driver': 'export const clearVehicle=async()=>{}',
    './field/location-driver': 'export const forgetLocation=async()=>{}',
  });
  t.after(() => hooks.deregister());
  const path = '../../apps/mobile/src/transport.ts',
    mobile = await import(path);
  let member = owner,
    expired = false;
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    if (url.endsWith('/login'))
      return Response.json({
        accessToken: id(),
        expiresAt: '2099-01-01',
        viewer: { tenantId: tenant, memberId: member, roleKey: 'owner' },
      });
    if (expired) return new Response(null, { status: 401 });
    return Response.json({
      operationId: JSON.parse(String(opts.body)).operationId,
      kind: 'add_note',
      resourceId: id(),
      revision: 1,
    });
  });
  await mobile.login(tenant, email, password);
  let prompt = false;
  mobile.onSessionExpired(() => {
    prompt = true;
  });
  expired = true;
  const remote = {
    send: (c: unknown) => mobile.request('/v1/field/sync', 'POST', c),
    upload: async () => id(),
  };
  await assert.rejects(
    store.sync(remote, () => true),
    { code: 'UNAUTHENTICATED' },
  );
  assert.ok(prompt);
  assert.equal(vault.has('com.fieldwork.fsm.access'), false);
  assert.equal((await store.queue(true))[0].id, op);
  assert.equal(await store.unsyncedCount(), 2);
  assert.deepEqual(await store.draft(visit.id), { body: 'Unsent draft', files: [photo] });
  expired = false;
  await mobile.login(tenant, email, password);
  await store.sync(remote, () => true);
  assert.equal((await store.queue())[0].status, 'done');
  assert.deepEqual(erased, []);
  await assert.rejects(mobile.logout(), (e: unknown) => e instanceof Error && 'count' in e && e.count === 1);
  assert.equal(await store.unsyncedCount(), 1);
  expired = true;
  await assert.rejects(mobile.request('/v1/me', 'GET'));
  member = id();
  expired = false;
  await mobile.login(tenant, email, password);
  assert.deepEqual(erased, [owner]);
  assert.deepEqual(await store.queue(), []);
  assert.equal(files.size, 0);
  store = openStore();
  await store.open();
  await store.saveSnapshot({
    tenantId: tenant,
    memberId: member,
    localDay: today,
    timezone: 'UTC',
    asOf: new Date().toISOString(),
    deviceId: id(),
    visits: [visit],
  });
  await store.saveDraft(visit.id, 'New worker note', photo);
  await assert.rejects(mobile.logout(), { count: 1 });
  await mobile.logout(true);
  assert.deepEqual(erased, [owner, member]);
  assert.equal(files.size, 0);
  assert.equal(await store.unsyncedCount(), 0);
});
test('G-02 mobile previews and signs the selected tier against the real GraphQL API', async (t) => {
  Object.assign(globalThis, { packGraph: query });
  const hooks = mobileModules({
    './locale': 'export const t=x=>x,currentLanguage=()=>"en"',
    './locale-text': 'export const formatMinorMoney=String',
    './transport': 'export const graph=globalThis.packGraph',
    './upload': 'export const commandId=()=>crypto.randomUUID()',
  });
  t.after(() => hooks.deregister());
  const path = '../../apps/mobile/src/quotes.ts',
    mobile = await import(path);
  const tiers = ['Good', 'Better', 'Best'].map((name, i) => ({
    id: id(),
    name,
    position: i + 1,
    isRecommended: i === 1,
  }));
  const q = await mutation(
    'createQuote',
    'CreateQuoteInput',
    { clientId: field.client, propertyId: field.property, requestId: id(), options: tiers },
    'id revision',
  );
  await mutation(
    'saveQuoteDraft',
    'SaveQuoteDraftInput',
    {
      quoteId: q.id,
      requestId: id(),
      expectedRevision: q.revision,
      lines: tiers.map((o, i) => ({ optionId: o.id, name: o.name, unitPriceMinor: String(1000 * (i + 1)) })),
    },
    'id revision',
  );
  const draft = await mobile.getQuote(q.id);
  assert.equal(draft.options.length, 3);
  assert.deepEqual(
    draft.lines.map((l: { optionId: string }) => l.optionId),
    tiers.map((o) => o.id),
  );
  assert.equal((await mobile.preview(q.id, [], tiers[2].id)).totalMinor, '3000');
  const accepted = await mobile.sign(
    draft,
    [],
    tiers[2].id,
    { method: 'typed', name: 'Customer', consent: true },
    id(),
  );
  assert.equal(accepted.totalMinor, '3000');
  assert.equal(accepted.status, 'approved');
});
function issue(issuedOn: string, price: string, jobId?: string, taxProfileId?: string) {
  return mutation('issueFinancialInvoice', 'FinancialIssue', {
    commandId: id(),
    clientId: field.client,
    propertyId: field.property,
    jobId,
    issuedOn,
    dueOn: issuedOn,
    currency: 'USD',
    taxProfileId,
    lines: [{ description: 'Maintenance', quantity: '1', unitPriceMinor: price, taxable: !!taxProfileId }],
  });
}
test('G-03 check reversal offsets principal and tip, reopens AR and permits void exactly once', async () => {
  const inv = await issue(today, '9400');
  const paid = await mutation('recordFinancialPayment', 'FinancialRecordPayment', {
    commandId: id(),
    invoiceId: inv.id,
    receivedOn: today,
    amountMinor: '9400',
    tipMinor: '100',
    method: 'check',
  });
  assert.equal(paid.invoice.state, 'paid');
  const input = { commandId: id(), paymentId: paid.paymentId, reason: 'Returned check', reversedOn: today };
  const result = await mutation('reverseOfflinePayment', 'OfflineReversalInput', input);
  assert.deepEqual(await mutation('reverseOfflinePayment', 'OfflineReversalInput', input), result);
  await assert.rejects(
    mutation('reverseOfflinePayment', 'OfflineReversalInput', { ...input, commandId: id() }),
    /already been reversed/,
  );
  const rows = (
    await fixture.query(
      `SELECT c.control_role,sum(l.debit_minor-l.credit_minor)::text delta FROM journal_lines l
    JOIN chart_accounts c ON(c.tenant_id,c.id)=(l.tenant_id,l.account_id) WHERE l.tenant_id=$1 AND l.entry_id=$2 GROUP BY c.control_role`,
      [tenant, result.journalId],
    )
  ).rows;
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.control_role, r.delta])), {
    accounts_receivable: '9400',
    cash_receipts: '-9500',
    tips_payable: '100',
  });
  const current = await query(
    'query($id:ID!){financialInvoiceDetail(invoiceId:$id) invoicePaymentDetails(invoiceId:$id)}',
    { id: inv.id },
  );
  assert.equal(current.financialInvoiceDetail.state, 'issued');
  assert.equal(current.invoicePaymentDetails[0].state, 'reversed');
  assert.equal(
    (await fixture.query('SELECT invoice_unallocated($1,$2)::text balance', [tenant, inv.id])).rows[0]
      .balance,
    '9400',
  );
  const voided = await mutation('changeInvoiceStatus', 'InvoiceStatusInput', {
    commandId: id(),
    invoiceId: inv.id,
    expectedRevision: current.financialInvoiceDetail.revision,
    action: 'void',
    reason: 'Rebill separately',
    effectiveOn: today,
  });
  assert.equal(voided.state, 'void');
});
test('G-03 reversing a partly applied offline deposit releases credit and reopens its invoice', async () => {
  const deposit = await mutation('recordFinancialDeposit', 'FinancialDeposit', {
    commandId: id(),
    clientId: field.client,
    amountMinor: '9900',
    currency: 'USD',
    receivedOn: today,
    method: 'check',
  });
  const invoice = await issue(today, '7500');
  await mutation('applyFinancialCredit', 'FinancialCredit', {
    commandId: id(),
    invoiceId: invoice.id,
    creditId: deposit.creditId,
    amountMinor: '7500',
    appliedOn: today,
  });
  const pay = (await query('query($id:ID!){invoicePaymentDetails(invoiceId:$id)}', { id: invoice.id }))
    .invoicePaymentDetails[0];
  assert.equal(pay.canReverse, true);
  assert.equal(pay.principal, '7500');
  await mutation('reverseOfflinePayment', 'OfflineReversalInput', {
    commandId: id(),
    paymentId: deposit.paymentId,
    reason: 'Returned bank deposit',
  });
  const reopened = await query(
    'query($id:ID!){financialInvoiceDetail(invoiceId:$id) invoicePaymentDetails(invoiceId:$id)}',
    { id: invoice.id },
  );
  assert.equal(reopened.financialInvoiceDetail.state, 'issued');
  assert.equal(reopened.financialInvoiceDetail.outstandingMinor, '7500');
  assert.equal(reopened.invoicePaymentDetails[0].state, 'reversed');
  await assert.rejects(
    mutation('applyFinancialCredit', 'FinancialCredit', {
      commandId: id(),
      invoiceId: invoice.id,
      creditId: deposit.creditId,
      amountMinor: '1',
      appliedOn: today,
    }),
    /insufficient available funds/,
  );
});
test('G-11 historical, replacement and retired tax dates are reflected on issued invoices', async () => {
  const rate = await mutation('createTaxRate', 'TaxRateInput', {
    commandId: id(),
    name: 'Local',
    jurisdiction: 'VT',
    percent: '5',
    effectiveOn: '2025-01-01',
  });
  const replacement = await mutation('replaceTaxRate', 'ReplaceTaxRateInput', {
    commandId: id(),
    rateId: rate.rateId,
    percent: '7',
    effectiveOn: '2025-02-01',
  });
  assert.equal((await issue('2025-01-31', '10000', undefined, rate.profileId)).totalMinor, '10500');
  assert.equal((await issue('2025-02-01', '10000', undefined, rate.profileId)).totalMinor, '10700');
  await mutation('retireTaxRate', 'RetireTaxRateInput', {
    commandId: id(),
    rateId: replacement.rateId,
    effectiveOn: '2025-03-01',
  });
  const catalog = (await query('{taxSettings}')).taxSettings;
  assert.equal(
    catalog.rateHistory.find((r: { id: string }) => r.id === rate.rateId).successorId,
    replacement.rateId,
  );
  assert.equal((await issue('2025-03-01', '10000', undefined, rate.profileId)).totalMinor, '10000');
});
test('G-38 recurring invoiced revenue and gross profit respect rolling and lifetime windows', async () => {
  const job = id();
  await fixture.query(
    "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,500,'recurring','Plan','active','USD')",
    [tenant, job, field.client, field.property],
  );
  await issue('2025-01-01', '7000', job);
  await issue('2025-03-31', '2200', job);
  const q =
    'query($j:ID!,$w:ProfitWindow!){workforceJobMargin(jobId:$j,asOf:"2025-03-31",window:$w,invoiced:true){revenueMinor profitMinor}}';
  for (const [w, total] of [
    ['rolling_30d', '2200'],
    ['lifetime', '9200'],
  ]) {
    assert.deepEqual((await query(q, { j: job, w })).workforceJobMargin, {
      revenueMinor: total,
      profitMinor: total,
    });
  }
});

test('G-10 the invoice payment view exposes its processor refund allocation and dispute evidence', async () => {
  const gateway = id(),
    inv = await issue(today, '7500');
  await fixture.query(
    `INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled,refund_floor_minor)
    VALUES($1,$2,'stripe_connect','US','simulator:wallet',$3,true,-100000)`,
    [tenant, gateway, 'acct_' + id()],
  );
  const db = await app.connect();
  let pay: string;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const a = await reserveInvoiceCharge(db, {
      tenantId: tenant,
      invoiceId: inv.id,
      clientId: field.client,
      gatewayId: gateway,
      commandId: id(),
      amountMinor: '7500',
      channel: 'card',
      initiator: 'customer',
    });
    pay = (
      await settleInvoiceCharge(db, {
        tenantId: tenant,
        attemptId: a.attemptId,
        gatewayId: gateway,
        providerRef: 'pi_' + id(),
        actualAmountMinor: '7500',
        currency: 'USD',
        receivedAt: new Date().toISOString(),
      })
    ).paymentId;
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
  const details = async () =>
    (await query('query($id:ID!){invoicePaymentDetails(invoiceId:$id)}', { id: inv.id }))
      .invoicePaymentDetails[0];
  const initial = await details();
  assert.equal(initial.canRefund, true);
  assert.equal(initial.canReverse, false);
  const r = await mutation('refundInvoiceAllocation', 'RefundRequestInput', {
    commandId: id(),
    paymentId: pay,
    allocationId: initial.allocations[0],
    principalMinor: '1000',
    tipMinor: '0',
  });
  assert.equal(r.state, 'submitted');
  await fixture.query(
    `INSERT INTO payment_disputes(tenant_id,payment_id,provider_ref,state,amount_minor,fee_minor,evidence_due_at)
    VALUES($1,$2,$3,'needs_response',500,0,now()+interval '7 days')`,
    [tenant, pay, 'dp_' + id()],
  );
  const changed = await details();
  assert.equal(changed.available, '6000');
  assert.equal(changed.disputes[0].state, 'needs_response');
  const rest = await mutation('refundInvoiceAllocation', 'RefundRequestInput', {
    commandId: id(), paymentId: pay, allocationId: initial.allocations[0], principalMinor: changed.available, tipMinor: '0',
  });
  assert.equal(rest.state,'submitted');
  const exhausted = await details();
  assert.equal(exhausted.canRefund,false);
  assert.equal(exhausted.disputes[0].state,'needs_response');
  await assert.rejects(
    mutation('reverseOfflinePayment', 'OfflineReversalInput', {
      commandId: id(),
      paymentId: pay,
      reason: 'Invalid channel',
    }),
    /Offline payment unavailable/,
  );
});
test('G-18 on-site catalog lines are invoiced and equipment, memberships and chemical records persist', async () => {
  const category = await mutation(
    'saveCatalogCategory',
    'SaveCatalogCategoryInput',
    { commandId: id(), name: 'Maintenance' },
    'id',
  );
  const item = await mutation(
    'savePricebookItem',
    'SavePricebookItemInput',
    {
      commandId: id(),
      kind: 'service',
      name: 'Seasonal service',
      categoryId: category.id,
      taxable: true,
      currency: 'USD',
      unitPriceMinor: '12500',
      unitCostMinor: '750',
    },
    'id',
  );
  const choices = await query(
    'query($j:ID!,$c:ID!){jobCatalogChoices(jobId:$j){id categoryName taxable unitPriceMinor} quoteCatalogChoices(clientId:$c){id categoryName taxable unitPriceMinor} job(id:$j){version}}',
    { j: field.job, c: field.client },
  );
  for (const list of [choices.jobCatalogChoices, choices.quoteCatalogChoices])
    assert.deepEqual(
      list.find((i: { id: string }) => i.id === item.id),
      { id: item.id, categoryName: 'Maintenance', taxable: true, unitPriceMinor: '12500' },
    );
  await mutation(
    'reviseJob',
    'ReviseJobInput',
    {
      requestId: id(),
      jobId: field.job,
      expectedVersion: choices.job.version,
      lines: [{ description: 'Seasonal service', catalogItemId: item.id, quantity: '2' }],
    },
    'id',
  );
  const inv = await mutation('issueFinancialInvoice', 'FinancialIssue', {
    commandId: id(),
    clientId: field.client,
    jobId: field.job,
    currency: 'USD',
    issuedOn: today,
  });
  assert.deepEqual(
    (
      await fixture.query(
        'SELECT quantity::float8 quantity,taxable,unit_cost_minor::bigint,unit_price_minor::bigint,catalog_item_id FROM invoice_lines WHERE tenant_id=$1 AND invoice_id=$2',
        [tenant, inv.id],
      )
    ).rows,
    [
      {
        quantity: 2,
        taxable: true,
        unit_cost_minor: '750',
        unit_price_minor: '12500',
        catalog_item_id: item.id,
      },
    ],
  );
  const eq = await mutation(
    'createPropertyEquipment',
    'CreatePropertyEquipmentInput',
    {
      requestId: id(),
      propertyId: field.property,
      equipmentType: 'Boiler',
      model: 'RX',
      serialNumber: 'RX-01',
    },
    'id',
  );
  const service = await mutation(
    'recordEquipmentService',
    'EquipmentServiceInput',
    {
      requestId: id(),
      jobId: field.job,
      visitId: field.today.id,
      equipmentId: eq.id,
      eventKind: 'maintenance',
      description: 'Annual check',
    },
    'id',
  );
  assert.equal(
    (
      await query('query($id:ID!){listPropertyEquipment(propertyId:$id){history{id}}}', {
        id: field.property,
      })
    ).listPropertyEquipment[0].history[0].id,
    service.id,
  );
  const offer = await mutation(
    'createMembershipOffer',
    'MembershipOfferInput',
    {
      requestId: id(),
      code: 'SERVICE',
      name: 'Care',
      renewalPeriod: '1 year',
      currency: 'USD',
      feeMinor: '10000',
    },
    'id',
  );
  const serviceId = id();
  await fixture.query(
    'INSERT INTO services(tenant_id,id,catalog_item_id,slot,duration_minutes) VALUES($1,$2,$3,1,60)',
    [tenant, serviceId, item.id],
  );
  await mutation(
    'upsertMembershipBenefit',
    'MembershipBenefitInput',
    { offerId: offer.id, serviceId, includedQuantity: '2' },
    'id',
  );
  assert.equal((await query('{canEnrollMembership}')).canEnrollMembership, true);
  const enrollment = await mutation(
    'enrollClientMembership',
    'EnrollMembershipInput',
    { requestId: id(), clientId: field.client, offerId: offer.id, startsOn: today, billInitialTerm: true },
    'id',
  );
  const memberships = (
    await query('query($id:ID!){listClientMemberships(clientId:$id){id state benefits{remainingQuantity}}}', {
      id: field.client,
    })
  ).listClientMemberships;
  assert.equal(memberships[0].id, enrollment.id);
  assert.equal(Number(memberships[0].benefits[0].remainingQuantity), 2);
  const product = await mutation(
    'saveChemicalProduct',
    'ChemicalProductInput',
    {
      commandId: id(),
      name: 'Test product',
      registrationNumber: 'REG-01',
      ingredient: 'Label ingredient',
      concentration: '1',
      unit: 'percent',
    },
    'id',
  );
  const license = await mutation(
    'saveApplicatorLicense',
    'ApplicatorLicenseInput',
    {
      commandId: id(),
      memberId: owner,
      holder: 'Owner',
      number: 'VT-1',
      jurisdiction: 'VT',
      expiresOn: '2099-01-01',
    },
    'id',
  );
  const mix = await mutation(
    'saveChemicalMixture',
    'ChemicalMixtureInput',
    {
      commandId: id(),
      name: 'Registered mixture',
      volume: '12',
      unit: 'L',
      ingredients: [{ productId: product.id, quantity: '1', unit: 'L' }],
    },
    'id',
  );
  const log = await mutation(
    'logChemicalApplication',
    'ChemicalTreatmentInput',
    {
      commandId: id(),
      jobId: field.job,
      applicatorId: owner,
      licenseId: license.id,
      mixtureId: mix.id,
      appliedAt: new Date().toISOString(),
      quantity: '2',
      unit: 'L',
      weather: 'Dry',
      method: 'Field application',
      details: 'North perimeter',
    },
    'id',
  );
  const row = (
    await fixture.query(
      "SELECT weather,treatment_snapshot->>'details' area FROM chemical_applications WHERE tenant_id=$1 AND id=$2",
      [tenant, log.id],
    )
  ).rows[0];
  assert.deepEqual(row, { weather: 'Dry', area: 'North perimeter' });
});
