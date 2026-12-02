import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { quotePostalRecipient } from '../../packages/domains/src/quote-brand.ts';
import { renderFinancialInvoicePdf } from '../../packages/domains/src/financial-batches.ts';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';

describe('Staff customer history and property lookup on Core', () => {
  const uuid = randomUUID;
  const tenant = uuid(),
    otherTenant = uuid(),
    owner = uuid(),
    crew = uuid(),
    customer = uuid(),
    otherCustomer = uuid(),
    outsider = uuid();
  const property = uuid(),
    otherProperty = uuid(),
    job = uuid(),
    invoice = uuid(),
    request = uuid(),
    quote = uuid(),
    visit1 = uuid(),
    visit2 = uuid(),
    paid = uuid();
  const password = 'CRM permission fixture ' + uuid();
  let admin: Pool,
    identity: Pool,
    app: Pool,
    server: Awaited<ReturnType<typeof buildServer>>,
    ownerToken: string,
    crewToken: string;
  async function gql(query: string, variables: object, token = ownerToken) {
    const response = await server.inject({
      url: GRAPHQL_PATH,
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      payload: { query, variables },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }
  before(async () => {
    assert(
      process.env.FSM_DATABASE_URL &&
        process.env.FSM_IDENTITY_DATABASE_URL &&
        process.env.FSM_TEST_DATABASE_URL,
    );
    admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    server = await buildServer({ identityPool: identity, appPool: app });
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Customer file','US','USD'),($2,'Elsewhere','US','USD')",
      [tenant, otherTenant],
    );
    await admin.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent,extra_seat_unit_amount) VALUES($1,'Core',1,1,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),4900,2900)",
      [tenant],
    );
    const hash = await hashPassword(password);
    async function member(id: string, role: string) {
      const identityId = uuid(),
        email = identityId + '@example.test';
      await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
        identityId,
        email,
        hash,
      ]);
      await admin.query(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Sam',$4,'active')",
        [tenant, id, identityId, role],
      );
      const res = await server.inject({
        url: '/v1/session/login',
        method: 'POST',
        payload: { tenantId: tenant, email, password },
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json().accessToken as string;
    }
    ownerToken = await member(owner, 'owner');
    crewToken = await member(crew, 'field_crew');
    await admin.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'person','Owned',$3),($1,$4,'person','Unrelated',$5),($6,$7,'person','Other tenant',null)",
      [tenant, customer, crew, otherCustomer, owner, otherTenant, outsider],
    );
    await admin.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'North','York','US'),($1,$4,$5,'South','York','US')",
      [tenant, property, customer, otherProperty, otherCustomer],
    );
    await admin.query(
      "INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'clients','read','own','allow',$3),($1,$2,'requests','read','all','allow',$3),($1,$2,'properties','create','own','allow',$3)",
      [tenant, crew, owner],
    );
  });
  after(async () => {
    await server?.close();
    await Promise.all([admin?.end(), identity?.end(), app?.end()]);
  });
  it('filters the chronological work file by current record grants and keeps customer messages scoped and ordered', async () => {
    await admin.query(
      "INSERT INTO requests(tenant_id,id,client_id,origin,status,summary,submission_key) VALUES($1,$2,$3,'staff','new','Gutter clean',$4)",
      [tenant, request, customer, uuid()],
    );
    await admin.query(
      "INSERT INTO quotes(tenant_id,id,client_id,property_id,quote_number,currency,status,issued_at) VALUES($1,$2,$3,$4,'Q-101','USD','approved',now())",
      [tenant, quote, customer, property],
    );
    await admin.query(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,1,'one_off','Gutter clean','active','USD')",
      [tenant, job, customer, property],
    );
    for (const [i, visit] of [visit1, visit2].entries()) {
      const schedule = uuid();
      await admin.query(
        "INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,starts_at,ends_at,duration_minutes,tzid,state) VALUES($1,$2,'visit','Gutter clean',current_date,now()+$3*interval '1 day',now()+$3*interval '1 day'+interval '1 hour',60,'UTC','open')",
        [tenant, schedule, i],
      );
      await admin.query(
        'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,$5)',
        [tenant, visit, job, schedule, i + 1],
      );
    }
    await admin.query(
      "INSERT INTO invoices(tenant_id,id,client_id,number,state,currency,subtotal_minor,issued_on) VALUES($1,$2,$3,'I-103','issued','USD',5500,current_date)",
      [tenant, invoice, customer],
    );
    const seed = await admin.connect();
    try {
      await seed.query('BEGIN');
      const entries = await seed.query(
        "INSERT INTO journal_entries(tenant_id,document_key,event_type,idempotency_key,effective_on,currency,memo) VALUES($1,'P-103','payment.received','sample-receipt',current_date,'USD','Payment fixture') RETURNING id",
        [tenant],
      );
      const journal = entries.rows[0].id;
      const accounts = await seed.query(
        "INSERT INTO chart_accounts(tenant_id,code,name,kind,control_role) VALUES($1,'1000','Bank','asset',NULL),($1,'1100','Accounts receivable','asset','accounts_receivable') RETURNING id,code",
        [tenant],
      );
      await seed.query(
        'INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,debit_minor,credit_minor) VALUES($1,$2,1,$3,$5,5500,0),($1,$2,2,$4,$5,0,5500)',
        [
          tenant,
          journal,
          accounts.rows.find((x) => x.code === '1000').id,
          accounts.rows.find((x) => x.code === '1100').id,
          customer,
        ],
      );
      await seed.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [
        tenant,
        journal,
      ]);
      await seed.query(
        "INSERT INTO payments(tenant_id,id,client_id,currency,principal_minor,method,posted_entry_id,received_at) VALUES($1,$2,$3,'USD',5500,'cash',$4,now())",
        [tenant, paid, customer, journal],
      );
      await seed.query('COMMIT');
    } catch (error) {
      await seed.query('ROLLBACK');
      throw error;
    } finally {
      seed.release();
    }
    const thread = (
      await admin.query(
        "INSERT INTO communication_threads(tenant_id,client_id,remote_address) VALUES($1,$2,'dispatch@example.test') RETURNING id",
        [tenant, customer],
      )
    ).rows[0].id;
    await admin.query(
      `INSERT INTO communication_messages(tenant_id,thread_id,source,channel,direction,body_ciphertext,command_key,sent_at)
     VALUES($1,$2,'manual','email','outbound',$3,'first',now()-interval '2 hours'),($1,$2,'manual','sms','inbound',$3,'second',now()-interval '1 hour')`,
      [tenant, thread, Buffer.from('fixture-protected')],
    );
    const work = 'query($client:ID!){clientTimeline(clientId:$client){id kind}}';
    const list = await gql(work, { client: customer });
    assert.equal(list.errors, undefined, JSON.stringify(list.errors));
    assert.deepEqual(
      list.data.clientTimeline.map((r: { id: string }) => r.id).sort(),
      [request, quote, job, invoice, visit1, visit2, paid].sort(),
    );
    const restricted = await gql(work, { client: customer }, crewToken);
    assert.deepEqual(restricted.data.clientTimeline, [{ id: request, kind: 'request' }]);
    const comms =
      'query($client:ID!,$offset:Int){clientCommunications(clientId:$client,offset:$offset){label state}}';
    const shown = await gql(comms, { client: customer }, crewToken);
    assert.deepEqual(shown.data.clientCommunications, [
      { label: 'sms', state: 'inbound' },
      { label: 'email', state: 'outbound' },
    ]);
    assert.deepEqual((await gql(comms, { client: customer, offset: 1 })).data.clientCommunications, [
      { label: 'email', state: 'outbound' },
    ]);
    for (const query of [work, comms]) {
      assert.equal(
        (await gql(query, { client: otherCustomer }, crewToken)).errors[0].extensions.code,
        'FORBIDDEN',
      );
      assert.equal((await gql(query, { client: outsider })).errors[0].extensions.code, 'NOT_FOUND');
    }
  });
  it('persists an independent mailing address and only returns grant-authorized customer financial context',async()=>{
    const address={addressLine:'PO Box 22',line2:'Finance Department',city:'Salem',countryCode:'US'};
    const create=await gql('mutation($i:CreateClientInput!){createClient(input:$i){id revision billingAddress{addressLine city countryCode}}}',
      {i:{requestId:uuid(),displayName:'Landlord',kind:'company',billingAddress:address}});
    assert.equal(create.errors,undefined,JSON.stringify(create.errors));
    const c=create.data.createClient;
    assert.equal(c.billingAddress.addressLine,address.addressLine);
    const save=(i:object)=>gql('mutation($i:EditClientInput!){editClient(input:$i){revision billingAddress{addressLine}}}',{i});
    const edit={requestId:uuid(),clientId:c.id,displayName:'Landlord LLC',kind:'company',expectedRevision:c.revision};
    const retained=await save(edit);
    assert.equal(retained.data.editClient.billingAddress.addressLine,address.addressLine);
    const cleared=await save({...edit,requestId:uuid(),expectedRevision:retained.data.editClient.revision,billingAddress:null});
    assert.equal(cleared.data.editClient.billingAddress,null);
    const current=(await gql('query($id:ID!){clientDetail(clientId:$id){revision}}',{id:customer})).data.clientDetail;
    const mailed=await save({requestId:uuid(),clientId:customer,expectedRevision:current.revision,displayName:'Owned',kind:'person',billingAddress:address});
    assert.equal(mailed.errors,undefined,JSON.stringify(mailed.errors));
    const print=await app.connect();
    try {
      await print.query('BEGIN');
      await print.query("SELECT set_config('fsm.tenant_id',$1,true)",[tenant]);
      const recipient=await quotePostalRecipient(print,tenant,quote);
      assert.deepEqual(recipient?.lines,['PO Box 22','Finance Department','Salem','US']);
      const pdf=await renderFinancialInvoicePdf(print,tenant,invoice);
      const extracted=spawnSync('pdftotext',['-','-'],{input:pdf,encoding:'utf8'});
      assert.equal(extracted.status,0);
      assert.match(extracted.stdout,/PO Box 22/);
      assert.doesNotMatch(extracted.stdout,/North|York/);
    } finally { await print.query('ROLLBACK');print.release(); }
    const g=uuid();
    await admin.query("INSERT INTO payment_gateways(tenant_id,id,provider,country,merchant_ref,credential_ref,enabled) VALUES($1,$2,'stripe_connect','US',$3,'simulator:wallet',true)",[tenant,g,uuid()]);
    await admin.query("INSERT INTO payment_methods(tenant_id,client_id,gateway_id,type,provider_token,last_four,brand,consented_at) VALUES($1,$2,$3,'card','private-test-token','4242','Visa',now())",[tenant,customer,g]);
    const q='query($id:ID!){clientFinancialContext(clientId:$id){balances{currency balanceMinor} methods{type brand lastFour isDefault}}}';
    const result=await gql(q,{id:customer});
    assert.equal(result.errors,undefined,JSON.stringify(result.errors));
    assert.deepEqual(result.data.clientFinancialContext,{balances:[{currency:'USD',balanceMinor:'-5500'}],methods:[{type:'card',brand:'Visa',lastFour:'4242',isDefault:false}]});
    assert.deepEqual((await gql(q,{id:customer},crewToken)).data.clientFinancialContext,{balances:null,methods:null});
    assert.equal((await gql(q,{id:outsider})).errors[0].extensions.code,'NOT_FOUND');
  });
  it('requires the corresponding scoped property create or edit grant for staff autocomplete and resolution', async () => {
    const search =
      'query($client:ID!,$property:ID,$session:ID!){propertyAddressSuggestions(clientId:$client,propertyId:$property,session:$session,text:"1 Main"){placeId label provider}}';
    const resolve =
      'query($client:ID!,$property:ID,$session:ID!,$place: String!){resolvePropertyAddress(clientId:$client,propertyId:$property,session:$session,placeId:$place){line city country latitude longitude}}';
    const vars = { client: customer, session: uuid() };
    const response = await gql(search, vars, crewToken);
    assert.equal(response.errors, undefined, JSON.stringify(response.errors));
    const [item] = response.data.propertyAddressSuggestions;
    assert.equal(item.provider, 'simulator');
    assert.match(item.label, /1 Main Street, Burlington/);
    const resolved = await gql(resolve, { ...vars, place: item.placeId }, crewToken);
    assert.deepEqual(resolved.data.resolvePropertyAddress, {
      line: '1 Main Street',
      city: 'Burlington',
      country: 'US',
      latitude: 44.47553,
      longitude: -73.21963,
    });
    for (const [query, extra] of [
      [search, {}],
      [resolve, { place: item.placeId }],
    ] as const) {
      assert.equal(
        (await gql(query, { ...vars, ...extra, property }, crewToken)).errors[0].extensions.code,
        'FORBIDDEN',
      );
      assert.equal(
        (await gql(query, { ...vars, ...extra, client: otherCustomer }, crewToken)).errors[0].extensions.code,
        'FORBIDDEN',
      );
      assert.equal(
        (await gql(query, { ...vars, ...extra, client: outsider })).errors[0].extensions.code,
        'NOT_FOUND',
      );
      assert.equal(
        (await gql(query, { ...vars, ...extra, property: otherProperty })).errors[0].extensions.code,
        'NOT_FOUND',
      );
      assert.equal(
        (await gql(query, { ...vars, ...extra, session: 'wrong' })).errors[0].extensions.code,
        'INVALID_INPUT',
      );
    }
    const rejected = await gql(resolve, { ...vars, place: 'unknown' });
    assert.equal(rejected.errors[0].extensions.code, 'INVALID_INPUT');
    await admin.query(
      "INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'properties','edit','own','allow',$3)",
      [tenant, crew, owner],
    );
    assert.deepEqual(
      (await gql(resolve, { ...vars, property, place: item.placeId }, crewToken)).data,
      resolved.data,
    );
    await admin.query(
      "UPDATE member_permissions SET effect='deny' WHERE tenant_id=$1 AND member_id=$2 AND capability='properties' AND action='create'",
      [tenant, crew],
    );
    assert.equal((await gql(search, vars, crewToken)).errors[0].extensions.code, 'FORBIDDEN');
  });
});
