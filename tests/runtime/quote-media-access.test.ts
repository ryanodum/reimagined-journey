import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';

describe('Quote editor and inherited job image access', () => {
  const t = randomUUID(),
    client = randomUUID(),
    property = randomUUID(),
    quote = randomUUID(),
    job = randomUUID(),
    line = randomUUID(),
    workLine = randomUUID(),
    schedule = randomUUID(),
    crew = randomUUID(),
    owner = randomUUID(),
    billing = randomUUID(),
    field = randomUUID(),
    crewLead = randomUUID();
  const password = 'Test session ' + randomUUID(),
    roles = new Map([
      [owner, 'owner'],
      [billing, 'manager'],
      [field, 'field_crew'],
      [crewLead, 'crew_lead']
    ]);
  const sessions = new Map<string, string>();
  let admin: Pool,
    db: Pool,
    identity: Pool,
    api: Awaited<ReturnType<typeof buildServer>>,
    assetId: string,
    image: Buffer;
  async function send(
    member: string,
    method: 'GET' | 'POST',
    path: string,
    body?: Buffer | Record<string, unknown>,
    headers: Record<string, string> = {}
  ) {
    const result = await api.inject({
      method,
      url: path,
      payload: body,
      headers: { authorization: 'Bearer ' + sessions.get(member), ...headers }
    });
    return result;
  }
  function upload(member: string, commandId: string, name = 'Service image.jpg') {
    return send(member, 'POST', '/v1/quotes/' + quote + '/media/line', image, {
      'content-type': 'image/jpeg',
      'idempotency-key': commandId,
      'x-file-name': encodeURIComponent(name)
    });
  }
  const asset = () => '/v1/quotes/' + quote + '/media/' + assetId;
  const lineImage = () => '/v1/jobs/' + job + '/lines/' + workLine + '/image';
  async function grant(member: string, capability: string, action: string, scope: string, effect = 'allow') {
    await admin.query(
      `INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by)
     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id,member_id,capability,action)
     DO UPDATE SET scope=excluded.scope,effect=excluded.effect`,
      [t, member, capability, action, scope, effect, owner]
    );
  }
  async function editor(member: string) {
    const res = await send(
      member,
      'POST',
      '/api/graphql/2026-11-01',
      {
        query:
          'query($id:ID!){quote(id:$id){id totalMinor marginMinor lines { name unitPriceMinor unitCostMinor }}}',
        variables: { id: quote }
      },
      { 'content-type': 'application/json' }
    );
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  }
  before(async () => {
    assert(
      process.env.FSM_TEST_DATABASE_URL &&
        process.env.FSM_DATABASE_URL &&
        process.env.FSM_IDENTITY_DATABASE_URL
    );
    admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    db = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
    api = await buildServer({ appPool: db, identityPool: identity });
    image = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url));
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Crew access check','US','USD')",
      [t]
    );
    await admin.query(
      `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
     VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),49900)`,
      [t]
    );
    const hash = await hashPassword(password);
    for (const [id, role] of roles) {
      const iid = randomUUID();
      await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
        iid,
        id + '@example.test',
        hash
      ]);
      await admin.query(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,$4,$5,'active',now())",
        [t, id, iid, role, role]
      );
      const login = await api.inject({
        method: 'POST',
        url: '/v1/session/login',
        payload: { tenantId: t, email: id + '@example.test', password }
      });
      assert.equal(login.statusCode, 200, login.body);
      sessions.set(id, login.json().accessToken);
    }
    await grant(billing, 'jobs', 'read', 'all', 'deny');
    await grant(field, 'quotes', 'read', 'all', 'deny');
    await grant(crewLead, 'quotes', 'read', 'crew');
    await grant(crewLead, 'quotes', 'create', 'crew');
    await admin.query(
      "INSERT INTO clients(tenant_id,id,created_by,kind,display_name) VALUES($1,$2,$3,'person','Customer')",
      [t, client, owner]
    );
    await admin.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'Main St','Boston','US')",
      [t, property, client]
    );
    await admin.query(
      "INSERT INTO quotes(tenant_id,id,client_id,property_id,created_by,quote_number,currency,status) VALUES($1,$2,$3,$4,$5,'Q-1','USD','draft')",
      [t, quote, client, property, owner]
    );
    const pic = await upload(owner, randomUUID());
    assert.equal(pic.statusCode, 201, pic.body);
    assetId = pic.json().assetId;
    await admin.query(
      `INSERT INTO quote_lines(tenant_id,quote_id,id,name,position,quantity,unit_price_minor,unit_cost_minor,image_asset_id,image_bytes)
     VALUES($1,$2,$3,'Service',1,1,2499,900,$4,$5)`,
      [t, quote, line, assetId, image.length]
    );
    await admin.query(
      `INSERT INTO jobs(tenant_id,id,quote_id,client_id,property_id,job_number,kind,title,status,currency)
     VALUES($1,$2,$3,$4,$5,1,'one_off','Field service','active','USD')`,
      [t, job, quote, client, property]
    );
    await admin.query(
      "INSERT INTO job_lines(tenant_id,id,job_id,source_quote_line_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,$3,$4,1,'Service',1,2499,900)",
      [t, workLine, job, line]
    );
    await admin.query(
      `INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state)
     VALUES($1,$2,'visit','Field service',$3,CURRENT_DATE,now(),now()+interval '30 minutes',30,'Etc/UTC','open')`,
      [t, schedule, property]
    );
    await admin.query(
      'INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,1)',
      [t, job, schedule]
    );
    await admin.query(
      'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
      [t, schedule, field]
    );
    await admin.query("INSERT INTO crews(tenant_id,id,name) VALUES($1,$2,'Installers')", [t, crew]);
    await admin.query('INSERT INTO schedule_crews(tenant_id,schedule_item_id,crew_id) VALUES($1,$2,$3)', [
      t,
      schedule,
      crew
    ]);
  });
  after(async () => {
    await api?.close();
    await Promise.all([db?.end(), admin?.end(), identity?.end()]);
  });
  it('separates billing quote access from assigned field job access and projects financial details by role', async () => {
    const office = await editor(billing);
    assert(!office.errors, JSON.stringify(office.errors));
    assert.equal(office.data.quote.totalMinor, '2499');
    assert.equal(office.data.quote.marginMinor, null);
    assert.equal(office.data.quote.lines[0].unitCostMinor, null);
    await grant(billing, 'pricing', 'read', 'all', 'deny');
    const noPrice = await editor(billing);
    assert.equal(noPrice.data.quote.totalMinor, null);
    assert.equal(noPrice.data.quote.lines[0].unitPriceMinor, null);
    assert.equal((await send(billing, 'GET', asset())).statusCode, 200);
    assert.equal((await send(billing, 'GET', lineImage())).statusCode, 403);
    assert((await editor(field)).errors);
    assert.equal((await send(field, 'GET', asset())).statusCode, 403);
    const inherited = await send(field, 'GET', lineImage());
    assert.equal(inherited.statusCode, 200, inherited.body);
    assert.equal(inherited.headers['content-type'], 'image/jpeg');
    const direct = await send(owner, 'GET', asset());
    assert.deepEqual(inherited.rawPayload, direct.rawPayload);
    await admin.query(
      'DELETE FROM schedule_assignments WHERE tenant_id=$1 AND member_id=$2 AND schedule_item_id=$3',
      [t, field, schedule]
    );
    assert.equal((await send(field, 'GET', lineImage())).statusCode, 403);
    // A default job-team assignment grants field access even without a direct calendar assignment.
    await admin.query('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)',[t,job,field]);
    assert.equal((await send(field,'GET',lineImage())).statusCode,200);
    await admin.query('DELETE FROM job_team_members WHERE tenant_id=$1 AND job_id=$2 AND member_id=$3',[t,job,field]);
    assert.equal((await send(field,'GET',lineImage())).statusCode,403);

  });
  it('uses the effective crew membership interval consistently in the quote editor and inherited job image', async () => {
    await admin.query(
      "INSERT INTO quote_revisions(tenant_id,quote_id,revision,render_input,grand_total_minor,currency) VALUES($1,$2,1,'{}',2499,'USD')",
      [t, quote]
    );
    await admin.query(
      "INSERT INTO quote_notices(tenant_id,recipient_id,quote_id,revision,kind) VALUES($1,$2,$3,1,'changes_requested')",
      [t, crewLead, quote]
    );
    await admin.query(
      "INSERT INTO crew_memberships(tenant_id,crew_id,member_id,joined_at) VALUES($1,$2,$3,now()+interval '1 day')",
      [t, crew, crewLead]
    );
    async function check(allowed: boolean) {
      const jobResponse = await send(crewLead, 'GET', lineImage());
      assert.equal(jobResponse.statusCode, allowed ? 200 : 403);
      const direct = await send(crewLead, 'GET', asset());
      assert.equal(direct.statusCode, allowed ? 200 : 403);
      assert.equal(!(await editor(crewLead)).errors, allowed);
      const created = (
        await send(
          crewLead,
          'POST',
          '/api/graphql/2026-11-01',
          {
            query: 'mutation($input:CreateQuoteInput!){createQuote(input:$input){id}}',
            variables: { input: { clientId: client, requestId: randomUUID() } }
          },
          { 'content-type': 'application/json' }
        )
      ).json();
      assert.equal(!created.errors, allowed, JSON.stringify(created.errors));

      const feed = (
        await send(
          crewLead,
          'POST',
          '/api/graphql/2026-11-01',
          { query: '{quotes{id} quoteNotices{quoteId}}' },
          { 'content-type': 'application/json' }
        )
      ).json();
      assert(!feed.errors, JSON.stringify(feed.errors));
      assert.equal(
        feed.data.quotes.some((q: { id: string }) => q.id === quote),
        allowed
      );
      assert.equal(
        feed.data.quoteNotices.some((n: { quoteId: string }) => n.quoteId === quote),
        allowed
      );
    }
    await check(false);
    await admin.query(
      "UPDATE crew_memberships SET joined_at=now()-interval '1 day',left_at=now()+interval '1 day' WHERE tenant_id=$1 AND member_id=$2",
      [t, crewLead]
    );
    await check(true);
    await admin.query(
      "UPDATE crew_memberships SET left_at=now()-interval '1 hour' WHERE tenant_id=$1 AND member_id=$2",
      [t, crewLead]
    );
    await check(false);
  });
  it('adds an existing authorized client photo on Grow, reuses it on retry and sets the seller through the mobile contract',async()=>{
    async function gql(member:string,query:string,variables:object) {
      const response=await send(member,'POST','/api/graphql/2026-11-01',{query,variables},{'content-type':'application/json'});
      assert.equal(response.statusCode,200,response.body); return response.json();
    }
    const source=await send(owner,'POST','/v1/media-library/clients/'+client+'/assets',image,{
      'content-type':'application/octet-stream','x-command-id':randomUUID(),'x-field-filename':'Inspection.jpg','x-field-mime':'image/jpeg'
    });
    assert.equal(source.statusCode,201,source.body);
    const otherClient=randomUUID(),otherQuote=randomUUID();
    await admin.query("INSERT INTO clients(tenant_id,id,created_by,kind,display_name) VALUES($1,$2,$3,'person','Other customer')",[t,otherClient,owner]);
    await admin.query("INSERT INTO quotes(tenant_id,id,client_id,created_by,quote_number,currency,status) VALUES($1,$2,$3,$4,'Q-scope','USD','draft')",[t,otherQuote,otherClient,owner]);
    await admin.query("UPDATE subscriptions SET plan='Grow' WHERE tenant_id=$1",[t]);
    try {
      const created=await gql(owner,'mutation($i:CreateQuoteInput!){createQuote(input:$i){id}}',{i:{requestId:randomUUID(),clientId:client,propertyId:property}});
      assert.equal(created.errors,undefined,JSON.stringify(created.errors));
      const target=created.data.createQuote.id;
      const browse='query($q:ID!){quoteGalleryChoices(quoteId:$q){items{assetId originKey name} nextCursor} quoteSellerChoices(quoteId:$q){id displayName}}';
      const list=await gql(owner,browse,{q:target});
      assert.equal(list.errors,undefined,JSON.stringify(list.errors));
      const origin=list.data.quoteGalleryChoices.items.find((item:{name:string})=>item.name==='Inspection.jpg');
      assert.ok(origin,JSON.stringify(list.data.quoteGalleryChoices));
      assert(list.data.quoteSellerChoices.some((item:{id:string})=>item.id===billing));
      const reuse='mutation($i:ReuseGalleryPhotoInput!){reuseGalleryPhoto(input:$i)}';
      const i={quoteId:target,assetId:origin.assetId,originKey:origin.originKey};
      for(let n=0;n<2;n++) assert.equal((await gql(owner,reuse,{i})).data.reuseGalleryPhoto,origin.assetId);
      assert.equal((await gql(owner,reuse,{i:{...i,quoteId:otherQuote}})).errors[0].extensions.code,'NOT_FOUND');
      assert.equal((await gql(field,browse,{q:target})).errors[0].extensions.code,'FORBIDDEN');
      const context=await gql(owner,'query($q:ID!){quote(id:$q){revision}}',{q:target});
      const edit=await gql(owner,'mutation($i:SaveQuoteDraftInput!){saveQuoteDraft(input:$i){salespersonId sections{assetIds}}}',{i:{
        requestId:randomUUID(),quoteId:target,expectedRevision:context.data.quote.revision,salespersonId:billing,
        sections:[{id:randomUUID(),kind:'gallery',assetIds:[origin.assetId]}]
      }});
      assert.equal(edit.errors,undefined,JSON.stringify(edit.errors));
      assert.equal(edit.data.saveQuoteDraft.salespersonId,billing);
      assert.deepEqual(edit.data.saveQuoteDraft.sections[0].assetIds,[origin.assetId]);
      assert.equal((await send(owner,'GET','/v1/quotes/'+target+'/media/'+origin.assetId)).statusCode,200);
      assert.equal((await admin.query("SELECT FROM quote_asset_links WHERE tenant_id=$1 AND quote_id=$2 AND asset_id=$3 AND kind='gallery'",[t,target,origin.assetId])).rowCount,1);
    } finally {await admin.query("UPDATE subscriptions SET plan='Plus' WHERE tenant_id=$1",[t]);}
  });
  it('rechecks plan and actor on replay; the Marketing Suite never grants advanced proposal uploads', async () => {
    const command = randomUUID();
    const [first, concurrent] = await Promise.all([upload(owner, command), upload(owner, command)]);
    assert.equal(concurrent.statusCode, 201, concurrent.body);
    assert.deepEqual(concurrent.json(), first.json());
    assert.equal(first.statusCode, 201, first.body);
    assert.deepEqual((await upload(owner, command)).json(), first.json());
    assert.equal((await upload(owner, command, 'different.jpg')).statusCode, 409);
    assert.equal((await upload(billing, command)).statusCode, 409);
    await grant(owner, 'quotes', 'edit', 'all', 'deny');
    assert.equal((await upload(owner, command)).statusCode, 403);
    await admin.query(
      "DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='quotes' AND action='edit'",
      [t, owner]
    );
    await admin.query("UPDATE subscriptions SET plan='Connect' WHERE tenant_id=$1", [t]);
    await admin.query(
      `INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'marketing_suite',tstzrange(now(),NULL,'[)'),9900)`,
      [t]
    );
    assert.equal((await upload(owner, command)).statusCode, 403);
    assert.equal((await upload(owner, randomUUID())).statusCode, 403);
    assert.equal(
      (
        await admin.query(
          'SELECT count(*)::int n FROM quote_asset_links WHERE tenant_id=$1 AND command_id=$2',
          [t, command]
        )
      ).rows[0].n,
      1
    );
  });
});
