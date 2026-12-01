import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';

import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';

test('staff quotes across revisions, commercial gates, consent, margin masking, templates and conversion', async (t) => {
  assert(
    process.env.FSM_TEST_DATABASE_URL &&
      process.env.FSM_IDENTITY_DATABASE_URL &&
      process.env.FSM_DATABASE_URL,
  );
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const server = await buildServer({ identityPool: identity, appPool: app });
  t.after(async () => {
    await server.close();
    await Promise.all([admin.end(), identity.end(), app.end()]);
  });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  const tenantId = randomUUID(),
    identityId = randomUUID(),
    email = identityId + '@example.test',
    password = 'A long password for custom fields testing';
  await admin.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES ($1,'Transfers','CA','CAD')",
    [tenantId],
  );
  await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
    identityId,
    email,
    await hashPassword(password),
  ]);
  await admin.query(
    "INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES($1,$2,'Owner','owner','active')",
    [tenantId, identityId],
  );
  await admin.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Grow',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),13900)",
    [tenantId],
  );
  const login = await fetch(origin + '/v1/session/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenantId, email, password }),
  });
  assert.equal(login.status, 200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  async function call<T>(query: string, variables: object) {
    const res = await fetch(origin + GRAPHQL_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + accessToken },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const result = (await res.json()) as { data?: T; errors?: unknown[] };
    return result;
  }
  async function gql<T>(query: string, variables: object): Promise<T> {
    const result = await call<T>(query, variables);
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    assert.ok(result.data);
    return result.data;
  }
  const key = randomUUID,
    client = key(),
    prop = key(),
    tId = tenantId;
  const member = (await admin.query<{ id: string }>('SELECT id FROM members WHERE tenant_id=$1', [tId]))
    .rows[0].id;
  await admin.query(
    "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Garden Estates','company')",
    [tId, client],
  );
  await admin.query(
    "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'1 West','Kelowna','CA')",
    [tId, prop, client],
  );
  const base = key(),
    optional = key(),
    section = key();
  const fields =
    'id number clientName status revision canEditCosts canEditPrices availableFeatures marginMinor totalMinor depositMinor sections{id kind} lines{id name unitPriceMinor unitCostMinor preselected selected optional}';
  type Quote = {
    id: string;
    number: string;
    clientName: string;
    status: string;
    revision: number;
    availableFeatures: string[];
    canEditCosts: boolean;
    canEditPrices: boolean;
    marginMinor: string | null;
    totalMinor: string;
    depositMinor: string;
    sections: { id: string; kind: string }[];
    lines: {
      id: string;
      name: string;
      unitPriceMinor: string | null;
      unitCostMinor: string | null;
      preselected: boolean;
      selected: boolean;
      optional: boolean;
    }[];
  };
  const createDoc = 'mutation Create($input:CreateQuoteInput!){createQuote(input:$input){' + fields + '}}';
  const input = {
    clientId: client,
    propertyId: prop,
    requestId: key(),
    terms: 'Warranty included',
    clientMessage: 'Thank you',
    salespersonId: member,
    signatureRequired: true,
    depositMode: 'percent',
    depositBps: 2000,
    sections: [{ id: section, kind: 'text', title: 'Method', body: 'Shut off the supply first.' }],
    lines: [
      { id: base, name: 'Installation', quantity: '2', unitCostMinor: '3000', markupRate: '0.20' },
      {
        id: optional,
        name: 'Filter upgrade',
        unitPriceMinor: '500',
        quantity: '1',
        optional: true,
        preselected: true,
      },
    ],
  };
  const first = (await gql<{ createQuote: Quote }>(createDoc, { input })).createQuote;
  assert.equal(first.revision, 1);
  assert.ok(first.availableFeatures.includes('FIN-023'));
  assert.ok(!first.availableFeatures.includes('FIN-024'));
  assert.equal(first.clientName, 'Garden Estates');
  assert.equal(first.totalMinor, '7700');
  assert.equal(first.depositMinor, '1540');
  assert.equal(first.marginMinor, '1700');
  assert.deepEqual((await gql<{ createQuote: Quote }>(createDoc, { input })).createQuote, first);
  const id = first.id;
  const saveDoc = 'mutation Save($input:SaveQuoteDraftInput!){saveQuoteDraft(input:$input){' + fields + '}}';
  const mark = (revision: number) => ({ requestId: key(), quoteId: id, expectedRevision: revision });
  const draftInput = { ...mark(1), showQuantity: false, showUnitPrice: false };
  assert.equal(
    (await gql<{ saveQuoteDraft: Quote }>(saveDoc, { input: draftInput })).saveQuoteDraft.revision,
    2,
  );
  async function fail(query: string, vars: object, code: string) {
    const result = await call(query, vars);
    assert.equal(
      (result.errors?.[0] as { extensions: { code: string } })?.extensions.code,
      code,
      JSON.stringify(result),
    );
  }
  await fail(saveDoc, { input: { ...mark(1), terms: 'stale' } }, 'CONFLICT');
  const preview = (
    await gql<{
      previewQuote: {
        totalMinor: string;
        lines: { quantity: string | null; unitPriceMinor: string | null }[];
      };
    }>(
      'query Preview($id:ID!){previewQuote(id:$id,selectedIds:[]){totalMinor lines{quantity unitPriceMinor}}}',
      { id },
    )
  ).previewQuote;
  assert.equal(preview.totalMinor, '7200');
  assert.ok(preview.lines.every((l) => l.quantity === null && l.unitPriceMinor === null));
  await fail(saveDoc, { input: { ...mark(2), reviewIds: [key()] } }, 'FORBIDDEN');
  const template = (
    await gql<{ saveQuoteTemplate: { id: string; name: string; revision: number } }>(
      'mutation Template($input:SaveQuoteTemplateInput!){saveQuoteTemplate(input:$input){id name revision}}',
      { input: { ...mark(2), name: 'Water service' } },
    )
  ).saveQuoteTemplate;
  assert.ok(
    (await gql<{ quoteTemplates: { id: string }[] }>('query{quoteTemplates{id}}', {})).quoteTemplates.some(
      (x) => x.id === template.id,
    ),
  );
  const copy = (
    await gql<{ createQuote: Quote }>(createDoc, { input: { clientId: client, requestId: key() } })
  ).createQuote;
  const applied = (
    await gql<{ applyQuoteTemplate: Quote }>(
      'mutation Apply($input:ApplyQuoteTemplateInput!){applyQuoteTemplate(input:$input){' + fields + '}}',
      { input: { ...mark(1), quoteId: copy.id, templateId: template.id } },
    )
  ).applyQuoteTemplate;
  assert.equal(applied.totalMinor, '7700');
  assert.equal(applied.revision, 2);
  assert.ok(applied.lines.every((l) => l.id !== base && l.id !== optional));
  const approveDoc =
    'mutation Approve($input:ApproveQuoteInput!){captureOnsiteApproval(input:$input){id status revision totalMinor depositMinor}}';
  await fail(approveDoc, { input: { ...mark(2), consent: true } }, 'INVALID_INPUT');
  const approval = {
    ...mark(2),
    selectedIds: [],
    signature: {
      method: 'drawn',
      consent: true,
      name: 'Casey Owner',
      strokes: [
        [
          { x: 0.1, y: 0.3 },
          { x: 0.2, y: 0.8 },
          { x: 0.8, y: 0.2 },
        ],
      ],
    },
  };
  const approved = await gql<{
    captureOnsiteApproval: { status: string; totalMinor: string; depositMinor: string };
  }>(approveDoc, { input: approval });
  assert.equal(approved.captureOnsiteApproval.status, 'approved');
  assert.equal(approved.captureOnsiteApproval.totalMinor, '7200');
  assert.equal(approved.captureOnsiteApproval.depositMinor, '1440');
  assert.deepEqual(await gql(approveDoc, { input: approval }), approved);
  const proof = (
    await admin.query<{ signed_pdf: Buffer; method: string; amount: string; count: string }>(
      `SELECT a.signed_pdf,s.method,a.total_minor::text amount,(SELECT count(*)::text FROM note_links l WHERE l.tenant_id=a.tenant_id AND l.note_id=a.note_id) count
    FROM quote_acceptances a JOIN quote_signatures s ON(s.tenant_id,s.quote_id,s.revision)=(a.tenant_id,a.quote_id,a.revision) WHERE a.tenant_id=$1 AND a.quote_id=$2`,
      [tId, id],
    )
  ).rows[0];
  assert.equal(proof.method, 'drawn');
  assert.equal(proof.amount, '7200');
  assert.equal(proof.count, '1');
  assert.equal(proof.signed_pdf.subarray(0, 4).toString(), '%PDF');
  await assert.rejects(
    admin.query('UPDATE quote_acceptances SET total_minor=0 WHERE tenant_id=$1 AND quote_id=$2', [tId, id]),
  );
  const convertDoc =
      'mutation Convert($input:ConvertQuoteInput!){convertQuoteToJob(input:$input){jobId status}}',
    convert = mark(2);
  const job = (
    await gql<{ convertQuoteToJob: { jobId: string; status: string } }>(convertDoc, { input: convert })
  ).convertQuoteToJob;
  assert.equal(job.status, 'converted');
  assert.deepEqual(
    (await gql<{ convertQuoteToJob: {} }>(convertDoc, { input: convert })).convertQuoteToJob,
    job,
  );
  const jlines = (
    await admin.query(
      'SELECT description,unit_price_minor::text price FROM job_lines WHERE tenant_id=$1 AND job_id=$2 ORDER BY position',
      [tId, job.jobId],
    )
  ).rows;
  assert.deepEqual(jlines, [
    { description: 'Installation', price: '3600' },
    { description: 'Method\nShut off the supply first.', price: '0' },
  ]);
  const bill = key();
  await admin.query(
    "INSERT INTO invoices(tenant_id,id,client_id,property_id,number,currency,state) VALUES($1,$2,$3,$4,'B-1','CAD','draft')",
    [tId, bill, client, prop],
  );
  await admin.query(
    "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'test')",
    [tId, bill, job.jobId],
  );
  assert.equal(
    (await admin.query('SELECT salesperson_id FROM invoices WHERE tenant_id=$1 AND id=$2', [tId, bill]))
      .rows[0].salesperson_id,
    member,
  );
  const quoteDoc = 'query Quote($id:ID!){quote(id:$id){' + fields + '}}';
  const notices = (
    await gql<{ quoteNotices: { id: string; quoteId: string; kind: string }[] }>(
      'query{quoteNotices(unreadOnly:true){id quoteId kind}}',
      {},
    )
  ).quoteNotices;
  const notice = notices.find((n) => n.quoteId === id && n.kind === 'approved');
  assert.ok(notice);
  const readNotice = (
    await gql<{ readQuoteNotice: { readAt: string } }>(
      'mutation Read($id:ID!){readQuoteNotice(id:$id){readAt}}',
      { id: notice.id },
    )
  ).readQuoteNotice;
  assert.ok(readNotice.readAt);
  assert.deepEqual(
    (await gql<{ quoteNotices: { id: string }[] }>('query{quoteNotices(unreadOnly:true){id}}', {}))
      .quoteNotices,
    [],
  );
  const recipient = key();
  await admin.query(
    "INSERT INTO contacts(id,tenant_id,client_id,display_name) VALUES($1,$2,$3,'Service buyer')",
    [recipient, tId, client],
  );
  for (let n = 0; n < 4; n++) {
    const quoted = n === 0 ? id : key(),
      revision = n === 0 ? 2 : 1;
    if (n > 0) {
      await admin.query(
        "INSERT INTO quotes(tenant_id,id,client_id,quote_number,currency,status,salesperson_id) VALUES($1,$2,$3,$4,'CAD','awaiting_response',$5)",
        [tId, quoted, client, 'SELL-' + n, member],
      );
      await admin.query(
        "INSERT INTO quote_revisions(tenant_id,quote_id,revision,render_input,grand_total_minor,currency) VALUES($1,$2,1,'{}',100,'CAD')",
        [tId, quoted],
      );
    }
    await admin.query(
      "INSERT INTO quote_deliveries(tenant_id,quote_id,revision,client_id,contact_id,channel,sent_at) VALUES($1,$2,$3,$4,$5,'email',now())",
      [tId, quoted, revision, client, recipient],
    );
  }
  const sellers = (
    await gql<{ sellerConversion: { sent: number; converted: number; conversionPercent: string }[] }>(
      'query Seller($id:ID!){sellerConversion(sellerId:$id){sent converted conversionPercent}}',
      { id: member },
    )
  ).sellerConversion;
  assert.deepEqual(sellers, [{ sent: 4, converted: 1, conversionPercent: '25.00' }]);
  const datedSeller =
    'query($id:ID!,$from:String,$to:String){sellerConversion(sellerId:$id,from:$from,to:$to){sent converted conversionPercent}}';
  await admin.query("UPDATE tenants SET timezone='America/New_York' WHERE id=$1", [tId]);
  await admin.query(
    "UPDATE quote_deliveries SET sent_at='2004-01-23T03:30:00Z' WHERE tenant_id=$1 AND quote_id=$2",
    [tId, id],
  );
  assert.deepEqual(
    (
      await gql<{ sellerConversion: unknown[] }>(datedSeller, {
        id: member,
        from: '2004-01-22',
        to: '2004-01-22',
      })
    ).sellerConversion,
    [{ sent: 1, converted: 1, conversionPercent: '100.00' }],
  );
  assert.deepEqual(
    (
      await gql<{ sellerConversion: unknown[] }>(datedSeller, {
        id: member,
        from: '2004-01-23',
        to: '2004-01-23',
      })
    ).sellerConversion,
    [],
  );
  await fail(datedSeller, { id: member, from: '2004-02-31' }, 'INVALID_INPUT');
  await fail(datedSeller, { id: member, to: '0000-01-05' }, 'INVALID_INPUT');
  assert.equal(
    (await gql<{ sellerConversionAccess: boolean }>('query{sellerConversionAccess}', {}))
      .sellerConversionAccess,
    true,
  );

  const templateDoc =
    'mutation Template($input:SaveQuoteTemplateInput!){saveQuoteTemplate(input:$input){id}}';
  await admin.query(
    "INSERT INTO quote_templates(tenant_id,slot,name,created_by,definition) SELECT $1,n,'Legacy template '||n,$2,'{}' FROM generate_series(2,30) n",
    [tId, member],
  );
  await fail(templateDoc, { input: { ...mark(2), name: 'Over limit' } }, 'CONFLICT');
  const historical = key();
  await admin.query(
    "INSERT INTO quotes(tenant_id,id,client_id,quote_number,currency,status) VALUES($1,$2,$3,'Q-intake-legacy','CAD','draft')",
    [tId, historical, client],
  );
  const old = (
    await gql<{ saveQuoteDraft: Quote }>(saveDoc, {
      input: {
        ...mark(1),
        quoteId: historical,
        terms: 'Existing intake record',
        lines: [{ name: 'Turf', quantity: '2', unitPriceMinor: '150' }],
      },
    })
  ).saveQuoteDraft;
  assert.equal(old.number, 'Q-intake-legacy');
  assert.equal(old.totalMinor, '300');
  await admin.query("UPDATE members SET role_key='manager' WHERE tenant_id=$1 AND id=$2", [tId, member]);
  const manager = (await gql<{ quote: Quote }>(quoteDoc, { id })).quote;
  assert.equal(manager.canEditCosts, false);
  assert.equal(manager.marginMinor, null);
  assert.equal(manager.lines[0].unitCostMinor, null);
  await fail(
    saveDoc,
    {
      input: {
        ...mark(2),
        quoteId: copy.id,
        lines: [{ name: 'Unapproved cost', quantity: '1', unitPriceMinor: '50', unitCostMinor: '20' }],
      },
    },
    'FORBIDDEN',
  );
  const markedUpLine = applied.lines.find((line) => line.name === 'Installation');
  assert.ok(markedUpLine);
  await fail(
    saveDoc,
    { input: { ...mark(2), quoteId: copy.id, lines: [{ id: markedUpLine.id, markupRate: null }] } },
    'FORBIDDEN',
  );
  const savedMarkup = await admin.query(
    'SELECT markup_rate::float8 rate FROM quote_lines WHERE tenant_id=$1 AND id=$2',
    [tId, markedUpLine.id],
  );
  assert.equal(savedMarkup.rows[0].rate, 0.2);
  await admin.query("UPDATE members SET role_key='owner' WHERE tenant_id=$1 AND id=$2", [tId, member]);
  await admin.query("UPDATE subscriptions SET plan='Core' WHERE tenant_id=$1", [tId]);
  await fail(
    createDoc,
    {
      input: {
        clientId: client,
        requestId: key(),
        lines: [{ name: 'Extra', quantity: '1', unitPriceMinor: '10', optional: true }],
      },
    },
    'FORBIDDEN',
  );
  const core = (
    await gql<{ createQuote: Quote }>(createDoc, {
      input: {
        clientId: client,
        requestId: key(),
        sections: [{ kind: 'text', body: 'Basic service' }],
        lines: [{ name: 'Service', quantity: '0.5', unitPriceMinor: '150' }],
      },
    })
  ).createQuote;
  assert.equal(core.totalMinor, '75');
  assert.equal(core.marginMinor, null);
  assert.ok(core.availableFeatures.includes('FIN-021'));
  assert.ok(!core.availableFeatures.includes('FIN-023'));
  const archived = (
    await gql<{ archiveQuote: { status: string } }>(
      'mutation Archive($input:ArchiveQuoteInput!){archiveQuote(input:$input){status}}',
      { input: { ...mark(1), quoteId: core.id, reason: 'postponement' } },
    )
  ).archiveQuote;
  assert.equal(archived.status, 'archived');
  const archivedEvents = await admin.query(
    "SELECT aggregate_version::text,payload FROM outbox_events WHERE tenant_id=$1 AND topic='quote.archived' AND aggregate_id=$2",
    [tenantId, core.id]);
  assert.deepEqual(archivedEvents.rows,[{aggregate_version:'1',payload:{quoteId:core.id, revision:1, reasonCode:'postponement'}}]);
  assert.equal(
    (
      await gql<{ reopenQuote: Quote }>(
        'mutation Reopen($input:ReopenQuoteInput!){reopenQuote(input:$input){' + fields + '}}',
        { input: { ...mark(1), quoteId: core.id } },
      )
    ).reopenQuote.revision,
    2,
  );
});
