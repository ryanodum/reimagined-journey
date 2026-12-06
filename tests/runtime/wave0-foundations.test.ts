import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';

test('property registry, date fields, living area, catalog tax defaults and postal eligibility through the API', async (t) => {
  assert.ok(
    process.env.FSM_TEST_DATABASE_URL &&
      process.env.FSM_DATABASE_URL &&
      process.env.FSM_IDENTITY_DATABASE_URL,
  );
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const server = await buildServer({ appPool, identityPool });
  t.after(async () => {
    await server.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end()]);
  });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  const tenant = randomUUID(),
    owner = randomUUID(),
    crew = randomUUID(),
    client = randomUUID(),
    property = randomUUID(),
    other = randomUUID();
  const contact = randomUUID(),
    email = contact + '@example.test',
    password = 'Wave zero ' + randomUUID();
  async function http(path: string, body?: unknown, token?: string) {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Foundation Service','US','USD')",
    [tenant],
  );
  await fixture.query(
    `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
    VALUES($1,'Plus',15,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),9900)`,
    [tenant],
  );
  const hash = await hashPassword(password);
  async function staff(member: string, role: string) {
    const email = member + '@example.test';
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      member,
      email,
      hash,
    ]);
    await fixture.query(
      `INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state)
      VALUES($1,$2,$2,$3,$3,'active')`,
      [tenant, member, role],
    );
    const login = await http('/v1/session/login', { tenantId: tenant, email, password });
    assert.equal(login.status, 200);
    return login.body.accessToken as string;
  }
  const ownerToken = await staff(owner, 'owner'),
    crewToken = await staff(crew, 'field_crew');
  await fixture.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Client','person')", [
    tenant,
    client,
  ]);
  await fixture.query(
    `INSERT INTO properties(tenant_id,id,client_id,address_line,city,region,country_code,postal_code)
    VALUES($1,$2,$4,'12 Garden Lane','Burlington','VT','US','05401'),($1,$3,$4,'14 Garden Lane','Burlington','VT','US','05401')`,
    [tenant, property, other, client],
  );
  async function graph(query: string, variables: object = {}, token = ownerToken, error?: string) {
    const response = await http(GRAPHQL_PATH, { query, variables }, token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    if (error) assert.equal(response.body.errors?.[0].extensions?.code, error, JSON.stringify(response.body));
    else assert.equal(response.body.errors, undefined, JSON.stringify(response.body.errors));
    return response.body.data;
  }
  async function mutate(name: string, type: string, input: object, fields = 'id', error?: string) {
    const result = await graph(
      'mutation($i:' + type + '!){' + name + '(input:$i){' + fields + '}}',
      { i: input },
      ownerToken,
      error,
    );
    return result?.[name];
  }
  await t.test('date values transfer at quote creation and retain the catalog tax decision', async () => {
    const def = await mutate('defineCustomField', 'DefineCustomFieldInput', {
      requestId: randomUUID(),
      expectedRevision: 0,
      entityKind: 'property',
      name: 'Installation anniversary',
      fieldType: 'date',
      clientVisible: true,
      reportVisible: true,
      transferable: true,
    });
    const value = { definitionId: def.id, entityKind: 'property', entityId: property, expectedRevision: 0 };
    await mutate(
      'setCustomFieldValue',
      'SetCustomFieldValueInput',
      { ...value, requestId: randomUUID(), date: '2027-02-29' },
      'id',
      'INVALID_INPUT',
    );
    await mutate(
      'setCustomFieldValue',
      'SetCustomFieldValueInput',
      { ...value, requestId: randomUUID(), date: '2028-02-29', text: 'extra' },
      'id',
      'INVALID_INPUT',
    );
    await mutate('setCustomFieldValue', 'SetCustomFieldValueInput', {
      ...value,
      requestId: randomUUID(),
      date: '2028-02-29',
    });
    const root = await mutate('saveCatalogCategory', 'SaveCatalogCategoryInput', {
      commandId: randomUUID(),
      name: 'Service',
    });
    const category = await mutate('saveCatalogCategory', 'SaveCatalogCategoryInput', {
      commandId: randomUUID(),
      parentId: root.id,
      name: 'Inspections',
    });
    await mutate(
      'saveCatalogCategory',
      'SaveCatalogCategoryInput',
      { commandId: randomUUID(), id: root.id, parentId: category.id, name: 'Service' },
      'id',
      'INVALID_INPUT',
    );
    const itemInput = {
      commandId: randomUUID(),
      kind: 'service',
      name: 'Inspection',
      currency: 'USD',
      unitPriceMinor: '1200',
      categoryId: category.id,
      taxable: false,
    };
    const item = await mutate(
      'savePricebookItem',
      'SavePricebookItemInput',
      itemInput,
      'id revision categoryId taxable',
    );
    assert.equal(item.categoryId, category.id);
    assert.equal(item.taxable, false);
    const standard = await mutate(
      'savePricebookItem',
      'SavePricebookItemInput',
      {
        commandId: randomUUID(),
        kind: 'service',
        name: 'Call-out',
        currency: 'USD',
        unitPriceMinor: '1000',
      },
      'id taxable',
    );
    assert.equal(standard.taxable, true);
    const quote = await mutate(
      'createQuote',
      'CreateQuoteInput',
      {
        requestId: randomUUID(),
        clientId: client,
        propertyId: property,
        lines: [{ catalogItemId: item.id, quantity: '1' }],
      },
      'id lines{useDocumentTax taxBps}',
    );
    assert.deepEqual(quote.lines, [{ useDocumentTax: false, taxBps: 0 }]);
    const edited = await mutate('savePricebookItem', 'SavePricebookItemInput', {
      commandId: randomUUID(),
      id: item.id,
      expectedRevision: item.revision,
      name: 'Annual inspection',
      kind: itemInput.kind,
      currency: itemInput.currency,
      unitPriceMinor: itemInput.unitPriceMinor,
    }, 'revision categoryId taxable');
    assert.equal(edited.categoryId, category.id);
    assert.equal(edited.taxable, false);
    await mutate('savePricebookItem', 'SavePricebookItemInput', {
      ...itemInput,
      id: item.id,
      expectedRevision: edited.revision,
      commandId: randomUUID(),
      taxable: true,
    });
    assert.equal(
      (
        await fixture.query('SELECT uses_document_tax FROM quote_lines WHERE tenant_id=$1 AND quote_id=$2', [
          tenant,
          quote.id,
        ])
      ).rows[0].uses_document_tax,
      false,
    );
    await mutate('setCustomFieldValue', 'SetCustomFieldValueInput', {
      ...value,
      expectedRevision: 1,
      requestId: randomUUID(),
      date: '2028-03-01',
    });
    const fields = await graph(
      'query($id:ID!){recordCustomFields(entityKind:quote,entityId:$id,report:true){value inherited}}',
      { id: quote.id },
    );
    assert.deepEqual(fields.recordCustomFields, [{ value: '2028-02-29', inherited: true }]);
    const frozen = await fixture.query("SELECT fsm.document_field_snapshot($1,'quote',$2) AS fields", [
      tenant,
      quote.id,
    ]);
    assert.equal(frozen.rows[0].fields[0].value, '2028-02-29');
    await mutate('archiveCatalogCategory', 'ArchiveCatalogCategoryInput', {
      commandId: randomUUID(),
      id: category.id,
    });
    assert.deepEqual((await graph('{listCatalogCategories{name}}')).listCatalogCategories, [
      { name: 'Service' },
    ]);
  });
  await t.test('equipment commands, job history and property-scoped Client Hub', async () => {
    const create = {
      propertyId: property,
      requestId: randomUUID(),
      equipmentType: 'Heat pump',
      manufacturer: 'North',
      serialNumber: 'HP01',
      model: 'HX',
      notes: 'Staff only',
      installedOn: '2024-01-01',
      warrantyExpiresOn: '2028-01-01',
    };
    const asset = await mutate('createPropertyEquipment', 'CreatePropertyEquipmentInput', create);
    assert.equal(
      (await mutate('createPropertyEquipment', 'CreatePropertyEquipmentInput', create)).id,
      asset.id,
    );
    await mutate('createPropertyEquipment', 'CreatePropertyEquipmentInput', {
      ...create,
      propertyId: other,
      requestId: randomUUID(),
    });
    const base = { propertyId: property, equipmentId: asset.id };
    await mutate('updatePropertyEquipment', 'UpdatePropertyEquipmentInput', {
      ...base,
      requestId: randomUUID(),
      model: 'HX2',
    });
    const bytes = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url));
    const uploaded = await fetch(
      origin + '/v1/media-library/clients/' + client + '/assets?propertyId=' + property,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + ownerToken,
          'content-type': 'application/octet-stream',
          'x-command-id': randomUUID(),
          'x-field-filename': 'equipment.jpg',
          'x-field-mime': 'image/jpeg',
        },
        body: new Uint8Array(bytes),
      },
    );
    const image = await uploaded.json();
    assert.equal(uploaded.status, 201, JSON.stringify(image));
    const media = image.id;
    const photo = await mutate('attachEquipmentPhoto', 'AttachEquipmentPhotoInput', {
      ...base,
      requestId: randomUUID(),
      mediaAssetId: media,
      caption: 'Nameplate',
    });
    const job = randomUUID();
    await fixture.query(
      `INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency)
      VALUES($1,$2,$3,$4,1,'one_off','Inspection','closed','USD')`,
      [tenant, job, client, property],
    );
    await mutate('recordEquipmentService', 'EquipmentServiceInput', {
      requestId: randomUUID(),
      jobId: job,
      equipmentId: asset.id,
      eventKind: 'inspection',
      performedOn: '2024-01-02',
      description: 'Cleaned coil',
    });
    const list =
      'query($id:ID!,$before:String,$retired:Boolean){listPropertyEquipment(propertyId:$id,warrantyExpiringBefore:$before,includeRetired:$retired){id model retiredOn photos{caption} history{eventKind}}}';
    const rows = async (before?: string, retired = false) =>
      (await graph(list, { id: property, before, retired })).listPropertyEquipment;
    assert.deepEqual(await rows('2028-01-01'), []);
    assert.deepEqual(await rows('2028-01-02'), [
      {
        id: asset.id,
        model: 'HX2',
        retiredOn: null,
        photos: [{ caption: 'Nameplate' }],
        history: [{ eventKind: 'inspection' }],
      },
    ]);
    await graph(list, { id: property }, crewToken, 'FORBIDDEN');
    await fixture.query('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)', [
      tenant,
      job,
      crew,
    ]);
    assert.equal((await graph(list, { id: property }, crewToken)).listPropertyEquipment.length, 1);
    await graph(list, { id: other }, crewToken, 'FORBIDDEN');
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access) VALUES($1,$2,$3,'Resident',true)",
      [tenant, contact, client],
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
      [tenant, contact, email],
    );
    await fixture.query(
      'INSERT INTO property_contacts(tenant_id,property_id,contact_id,client_id) VALUES($1,$2,$3,$4)',
      [tenant, property, contact, client],
    );
    assert.equal((await http('/hub/access/request', { tenantId: tenant, email })).status, 202);
    const mail = (
      await fixture.query(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2',
        [tenant, email],
      )
    ).rows[0];
    const link = /#verify=([^\s]+)/.exec(mail.body_text)?.[1];
    assert.ok(link);
    const hub = await http('/hub/access/exchange', { token: link });
    assert.equal(hub.status, 200);
    const visible = await http('/hub/equipment', undefined, hub.body.sessionToken);
    assert.equal(visible.status, 200);
    assert.deepEqual(
      visible.body.map((e: { id: string }) => e.id),
      [asset.id],
    );
    assert.ok(!('notes' in visible.body[0]));
    await mutate('removeEquipmentPhoto', 'RemoveEquipmentPhotoInput', {
      ...base,
      requestId: randomUUID(),
      photoId: photo.id,
    });
    await mutate('retirePropertyEquipment', 'RetirePropertyEquipmentInput', {
      ...base,
      requestId: randomUUID(),
      retiredOn: '2025-01-01',
    });
    assert.deepEqual(await rows(), []);
    assert.equal((await rows(undefined, true))[0].retiredOn, '2025-01-01');
    assert.deepEqual((await http('/hub/equipment', undefined, hub.body.sessionToken)).body, []);
  });
  await t.test('property living area is persisted and answers square footage questions', async () => {
    const fresh = await graph('mutation($id:ID!){refreshPropertyEnrichment(propertyId:$id){livingAreaSqm}}', {
      id: property,
    });
    const sqm = fresh.refreshPropertyEnrichment.livingAreaSqm;
    assert.ok(sqm > 0);
    const saved = await graph('query($id:ID!){propertyEnrichment(propertyId:$id){facts{livingAreaSqm}}}', {
      id: property,
    });
    assert.equal(saved.propertyEnrichment.facts.livingAreaSqm, sqm);
    const result = await graph(
      'mutation($id:ID!,$key:ID!){researchProperty(propertyId:$id,question:"How many square feet?",commandId:$key){answer}}',
      { id: property, key: randomUUID() },
    );
    assert.ok(
      result.researchProperty.answer.includes(
        Math.round(sqm / 0.09290304).toLocaleString('en-US') + ' sq ft',
      ),
    );
  });
  await t.test('public form requires every configured address restriction', async () => {
    const settings = {
      name: 'Service area',
      slug: 'service-area',
      bookingType: 'request',
      timezone: 'Etc/UTC',
      pages: [{ heading: 'Request', questions: [] }],
      serviceArea: {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
            [0, 0],
          ],
        ],
      },
      allowedPostalCodes: [' k1a 0b1 ', 'K1A 0B1', '05401'],
    };
    const form = await mutate(
      'publishBookingForm',
      'PublishBookingFormInput',
      { ...settings, commandId: randomUUID() },
      'formId version token',
    );
    const editor = await graph('query($id:ID!){intakeFormEditor(formId:$id)}', { id: form.formId });
    assert.deepEqual(editor.intakeFormEditor.definition.allowedPostalCodes, ['K1A 0B1', '05401']);
    const path = '/public/forms/' + form.token;
    const inside = { latitude: 0.5, longitude: 0.5 };
    const approved = { ...inside, postalCode: ' k1a 0b1 ' };
    for (const [point, eligible] of [
      [approved, true],
      [inside, false],
      [{ ...inside, postalCode: '99999' }, false],
      [{ ...approved, latitude: 2 }, false],
    ] as const) {
      const checked = await http(path + '/eligibility', point);
      assert.equal(checked.status, 200);
      assert.equal(checked.body.eligible, eligible);
    }
    const slots = { fromDay: '2027-02-01', days: 1, services: [], ...inside };
    assert.equal(
      (await http(path + '/slots', { ...slots, postalCode: '99999' })).body.error.code,
      'OUTSIDE_AREA',
    );
    assert.equal((await http(path + '/slots', { ...slots, postalCode: '05401' })).status, 200);
    const request = {
      version: form.version,
      name: 'Client',
      email: 'lead-' + tenant + '@example.test',
      summary: 'Inspection',
      answers: {},
    };
    async function submit(postalCode: string) {
      return http(path + '/requests', {
        ...request,
        submissionKey: randomUUID(),
        address: { line: '12 Garden', city: 'Ottawa', country: 'CA', ...inside, postalCode },
      });
    }
    assert.equal((await submit('99999')).body.error.code, 'OUTSIDE_AREA');
    assert.equal((await submit('k1a 0b1')).status, 201);
    const polygonOnly = await mutate(
      'publishBookingForm',
      'PublishBookingFormInput',
      {
        ...settings,
        formId: form.formId,
        expectedVersion: form.version,
        commandId: randomUUID(),
        allowedPostalCodes: [],
      },
      'version',
    );
    assert.equal((await http(path + '/eligibility', inside)).body.eligible, true);
    assert.equal((await http(path + '/eligibility', { ...inside, latitude: 2 })).body.eligible, false);
    await mutate('publishBookingForm', 'PublishBookingFormInput', {
      ...settings,
      formId: form.formId,
      expectedVersion: polygonOnly.version,
      commandId: randomUUID(),
      serviceArea: null,
      allowedPostalCodes: ['05401'],
    }, 'version');
    const outside = { latitude: 2, longitude: 2 };
    assert.equal((await http(path + '/eligibility', { ...outside, postalCode: '05401' })).body.eligible, true);
    assert.equal((await http(path + '/eligibility', { ...outside, postalCode: '99999' })).body.eligible, false);
  });
});
