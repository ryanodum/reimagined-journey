import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { customerDocumentCustomFields } from '../../packages/domains/src/custom-fields.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';

test('OPS018/OPS019 typed values, account and record policy, workflow inheritance and recipient projections', async (t) => {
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
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Connect',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),13900)",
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
  const key = () => randomUUID();
  const tId = tenantId,
    client = key(),
    property = key(),
    quote = key(),
    job = key(),
    invoice = key(),
    contact = key();
  const member = (await admin.query<{ id: string }>('SELECT id FROM members WHERE tenant_id=$1', [tId]))
    .rows[0].id;
  await admin.query(
    "INSERT INTO clients(id,tenant_id,display_name,kind) VALUES($1,$2,'Test company','company')",
    [client, tId],
  );
  await admin.query(
    "INSERT INTO properties(id,tenant_id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'11 Ash','Toronto','CA')",
    [property, tId, client],
  );
  await admin.query("INSERT INTO contacts(id,tenant_id,client_id,display_name) VALUES($1,$2,$3,'Owner')", [
    contact,
    tId,
    client,
  ]);
  const definitionDoc =
    'mutation D($input:DefineCustomFieldInput!){defineCustomField(input:$input){id revision}}';
  const valueDoc =
    'mutation V($input:SetCustomFieldValueInput!){setCustomFieldValue(input:$input){id revision}}';
  const transferDoc =
    'mutation T($input:TransferCustomFieldsInput!){transferCustomFields(input:$input){copied}}';
  const listDoc =
    'query R($k:FieldEntityKind!,$id:ID!,$report:Boolean){recordCustomFields(entityKind:$k,entityId:$id,report:$report){name value unit inherited}}';
  const make = (entityKind: string, name: string, fieldType: string, extras: object = {}) => ({
    requestId: key(),
    entityKind,
    name,
    fieldType,
    expectedRevision: 0,
    clientVisible: false,
    reportVisible: true,
    transferable: false,
    ...extras,
  });
  async function def(input: object) {
    return (await gql<{ defineCustomField: { id: string; revision: number } }>(definitionDoc, { input }))
      .defineCustomField.id;
  }
  async function save(entityKind: string, entityId: string, definitionId: string, payload: object) {
    return (
      await gql<{ setCustomFieldValue: { id: string; revision: number } }>(valueDoc, {
        input: { requestId: key(), entityKind, entityId, definitionId, expectedRevision: 0, ...payload },
      })
    ).setCustomFieldValue;
  }
  const list = async (k: string, id: string, report = false) =>
    (
      await gql<{ recordCustomFields: { name: string; value: string; inherited: boolean }[] }>(listDoc, {
        k,
        id,
        report,
      })
    ).recordCustomFields;
  async function fails(doc: string, variables: object, code: string) {
    const res = await call(doc, variables);
    assert.ok(res.errors);
    assert.equal(
      (res.errors[0] as { extensions: { code: string } }).extensions.code,
      code,
      JSON.stringify(res.errors),
    );
  }
  const accessDoc =
    'query Access($id:ID!){customFieldAccess(entityKind:client,entityId:$id){editable canTransfer}}';
  assert.deepEqual(await gql(accessDoc, { id: client }), {
    customFieldAccess: { editable: true, canTransfer: false },
  });
  const importedField = JSON.stringify([{ name: 'Imported detail', type: 'text', value: 'surveyed' }]);
  const importData =
    'displayName,customFields\r\nImported customer,"' + importedField.replaceAll('"', '""') + '"\r\n';
  const importDoc = 'mutation Import($input:ImportClientsInput!){importClients(input:$input){clientCount}}';
  const importCommand = () => ({
    requestId: key(),
    format: 'csv',
    contentBase64: Buffer.from(importData).toString('base64'),
  });
  await admin.query(
    "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by) VALUES($1,$2,'settings','configure','deny',$2)",
    [tId, member],
  );
  await fails(importDoc, { input: importCommand() }, 'FORBIDDEN');
  assert.equal(
    (
      await admin.query(
        "SELECT FROM custom_field_definitions WHERE tenant_id=$1 AND name='Imported detail'",
        [tId],
      )
    ).rowCount,
    0,
  );
  await admin.query(
    "DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='settings'",
    [tId, member],
  );
  assert.deepEqual(await gql(importDoc, { input: importCommand() }), { importClients: { clientCount: 1 } });
  await admin.query(
    "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,changed_by) VALUES($1,$2,'clients','edit','deny',$2)",
    [tId, member],
  );
  await fails(importDoc, { input: importCommand() }, 'FORBIDDEN');
  await admin.query(
    "DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='clients'",
    [tId, member],
  );
  const gateDefinition = make('client', 'Gate instructions', 'text', {
    transferable: true,
    clientVisible: true,
  });
  const gate = await def(gateDefinition);
  assert.equal(await def(gateDefinition), gate);
  const secret = await def(
    make('client', 'Internal assessment', 'boolean', { transferable: true, reportVisible: false }),
  );
  const size = await def(make('property', 'Coverage', 'area', { transferable: true, clientVisible: true }));
  const choiceDefinition = make('property', 'Service class', 'dropdown', { options: ['A', 'B'] });
  const choice = await def(choiceDefinition);
  const quota = await def(make('member', 'Monthly target', 'numeric'));
  await save('client', client, gate, { text: 'Ring once' });
  await save('client', client, secret, { boolean: false });
  await save('property', property, size, { decimal: '420.1250', unit: 'sq ft' });
  await save('property', property, choice, { text: 'A' });
  await save('member', member, quota, { decimal: '999999999999999999.01230' });
  assert.equal((await list('member', member))[0].value, '999999999999999999.01230');
  assert.equal((await list('client', client)).find((x) => x.name === 'Internal assessment')?.value, 'false');
  assert.ok(!(await list('client', client, true)).some((x) => x.name === 'Internal assessment'));
  await fails(
    valueDoc,
    {
      input: {
        requestId: key(),
        entityKind: 'property',
        entityId: property,
        definitionId: choice,
        expectedRevision: 1,
        text: 'C',
      },
    },
    'INVALID_INPUT',
  );
  await fails(
    valueDoc,
    {
      input: {
        requestId: key(),
        entityKind: 'property',
        entityId: property,
        definitionId: size,
        expectedRevision: 1,
        decimal: '0',
      },
    },
    'INVALID_INPUT',
  );
  await fails(
    definitionDoc,
    { input: { ...choiceDefinition, id: choice, expectedRevision: 1, requestId: key(), options: ['B'] } },
    'CONFLICT',
  );
  await fails(
    definitionDoc,
    { input: { ...gateDefinition, id: gate, expectedRevision: 1, requestId: key(), transferable: false } },
    'CONFLICT',
  );
  assert.ok(
    (
      await gql<{ customFieldDefinitions: { name: string }[] }>(
        'query{customFieldDefinitions(entityKind:client){name}}',
        {},
      )
    ).customFieldDefinitions.some((x) => x.name === 'Gate instructions'),
  );
  const otherTenant = key(),
    otherClient = key();
  await admin.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Other','CA','CAD')", [
    otherTenant,
  ]);
  await admin.query("INSERT INTO clients(id,tenant_id,display_name,kind) VALUES($1,$2,'Private','person')", [
    otherClient,
    otherTenant,
  ]);
  await fails(listDoc, { k: 'client', id: otherClient }, 'NOT_FOUND');
  await fails(
    valueDoc,
    {
      input: {
        requestId: key(),
        entityKind: 'client',
        entityId: otherClient,
        definitionId: gate,
        expectedRevision: 0,
        text: 'Forbidden',
      },
    },
    'NOT_FOUND',
  );
  await admin.query(
    "INSERT INTO quotes(tenant_id,id,client_id,property_id,quote_number,currency,status) VALUES($1,$2,$3,$4,'Q1','CAD','draft')",
    [tId, quote, client, property],
  );
  assert.equal((await list('quote', quote)).filter((x) => x.inherited).length, 3);
  await save('client', client, gate, { text: 'Replacement value', expectedRevision: 1 });
  assert.equal((await list('quote', quote)).find((x) => x.name === 'Gate instructions')?.value, 'Ring once');
  const code = await def(make('quote', 'Scope grade', 'text', { transferable: true, clientVisible: true }));
  await save('quote', quote, code, { text: 'North' });
  await admin.query(
    "INSERT INTO quote_revisions(tenant_id,quote_id,revision,render_input,grand_total_minor,currency) VALUES($1,$2,1,'{}',1200,'CAD')",
    [tId, quote],
  );
  await admin.query("UPDATE quotes SET status='awaiting_response' WHERE tenant_id=$1 AND id=$2", [
    tId,
    quote,
  ]);
  await admin.query(
    "INSERT INTO quote_deliveries(tenant_id,quote_id,revision,client_id,contact_id,channel,sent_at) VALUES($1,$2,1,$3,$4,'email',now())",
    [tId, quote, client, contact],
  );
  await fails(
    valueDoc,
    {
      input: {
        requestId: key(),
        entityKind: 'quote',
        entityId: quote,
        definitionId: code,
        expectedRevision: 1,
        text: 'new',
      },
    },
    'CONFLICT',
  );
  await admin.query(
    "INSERT INTO jobs(tenant_id,id,client_id,property_id,quote_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,$5,1,'one_off','Install','active','CAD')",
    [tId, job, client, property, quote],
  );
  const crewNote = await def(make('job', 'Site access', 'text', { transferable: true }));
  await save('job', job, crewNote, { text: 'Wrench required' });
  await admin.query(
    "INSERT INTO invoices(tenant_id,id,client_id,property_id,number,currency,state) VALUES($1,$2,$3,$4,'I1','CAD','draft')",
    [tId, invoice, client, property],
  );
  await admin.query(
    "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'same')",
    [tId, invoice, job],
  );
  const c = await list('invoice', invoice);
  assert.equal(c.find((x) => x.name === 'Gate instructions')?.value, 'Ring once');
  assert.equal(c.find((x) => x.name === 'Scope grade')?.value, 'North');
  assert.equal(c.find((x) => x.name === 'Site access')?.value, 'Wrench required');
  const terms = await def(make('invoice', 'Metered', 'boolean', { clientVisible: true }));
  await save('invoice', invoice, terms, { boolean: false });
  const transfer = { requestId: key(), entityKind: 'invoice', entityId: invoice };
  assert.deepEqual(await gql(transferDoc, { input: transfer }), { transferCustomFields: { copied: 0 } });
  assert.deepEqual(await gql(transferDoc, { input: transfer }), { transferCustomFields: { copied: 0 } });
  await fails(
    transferDoc,
    { input: { requestId: key(), entityKind: 'client', entityId: client } },
    'INVALID_INPUT',
  );
  await admin.query("UPDATE invoices SET state='issued' WHERE tenant_id=$1 AND id=$2", [tId, invoice]);
  await admin.query(
    "INSERT INTO invoice_deliveries(tenant_id,invoice_id,channel,recipient_ref,document_revision,kind,due_at,state,attempt_key) VALUES($1,$2,'email',$3,1,'delivery',now(),'sent','first')",
    [tId, invoice, contact],
  );
  async function projection(k: 'quote' | 'invoice', record: string, recipient: string, clientId = client) {
    const db = await app.connect();
    try {
      await db.query('BEGIN');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tId]);
      return await customerDocumentCustomFields(
        db,
        tId,
        clientId,
        k,
        record,
        recipient,
        'person@example.test',
      );
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  }
  assert.deepEqual(await projection('quote', quote, contact), [
    { name: 'Coverage', value: '420.1250', unit: 'sq ft' },
    { name: 'Gate instructions', value: 'Ring once', unit: null },
    { name: 'Scope grade', value: 'North', unit: null },
  ]);
  const customerMail = key() + '@example.test';
  await admin.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
    [tId, contact, customerMail],
  );
  await admin.query('UPDATE contacts SET hub_access=true WHERE tenant_id=$1 AND id=$2', [tId, contact]);
  const postHub = (path: string, body: object) =>
    fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await postHub('/hub/access/request', { tenantId: tId, email: customerMail })).status, 202);
  const sent = (
    await admin.query<{ body_text: string }>(
      'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2',
      [tId, customerMail],
    )
  ).rows[0];
  assert.ok(sent);
  const token = /#verify=([^\s]+)/.exec(sent.body_text)?.[1];
  assert.ok(token);
  const exchange = await postHub('/hub/access/exchange', { token });
  assert.equal(exchange.status, 200);
  const { sessionToken } = (await exchange.json()) as { sessionToken: string };
  const route = await fetch(origin + '/hub/documents/quote/' + quote, {
    headers: { authorization: 'Bearer ' + sessionToken },
  });
  assert.equal(route.status, 200);
  const body = (await route.json()) as {
    customFields: { name: string; value: string | boolean; unit: string | null }[];
  };
  assert.deepEqual(body.customFields, await projection('quote', quote, contact));
  assert.deepEqual(await projection('quote', quote, key()), []);
  assert.deepEqual(await projection('invoice', invoice, contact, key()), []);
  assert.deepEqual(
    (await projection('invoice', invoice, contact)).find((x) => x.name === 'Metered'),
    { name: 'Metered', value: false, unit: null },
  );
  await def({ ...gateDefinition, id: gate, expectedRevision: 1, clientVisible: false, requestId: key() });
  assert.ok(!(await projection('quote', quote, contact)).some((x) => x.name === 'Gate instructions'));
  await admin.query("UPDATE members SET role_key='field_crew' WHERE tenant_id=$1 AND id=$2", [tId, member]);
  await fails(definitionDoc, { input: make('client', 'Privilege test', 'text') }, 'FORBIDDEN');
  await fails(listDoc, { k: 'job', id: job }, 'FORBIDDEN');
  await admin.query("UPDATE members SET role_key='owner' WHERE tenant_id=$1 AND id=$2", [tId, member]);
  await admin.query("UPDATE subscriptions SET plan='Core' WHERE tenant_id=$1", [tId]);
  await fails(listDoc, { k: 'client', id: client }, 'FORBIDDEN');
  await fails(definitionDoc, { input: make('client', 'Plan test', 'text') }, 'FORBIDDEN');
  assert.deepEqual(await projection('quote', quote, contact), []);
});
