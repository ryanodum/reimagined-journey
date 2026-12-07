import assert from 'node:assert/strict';
import { printableText } from './fixtures/pdf-text.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { before, after, describe, it } from 'node:test';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import {
  readHubSettings,
  saveHubSettings,
  saveHubStaffPortrait
} from '../../packages/domains/src/hub-settings.ts';
import { withStaffContext } from '../../services/api/src/staff-context.ts';
import {
  issueHubInvitation,
  startHubPreview,
  requestHubLogin,
  exchangeHubLink,
  hubOverview,
  confirmHubAppointment,
  submitHubRequest,
  revokeHubSession,
  requestHubReverification,
  readHubPdf
} from '../../packages/domains/src/client-hub.ts';

describe('Passwordless Client Hub', () => {
  const tenant = randomUUID(),
    client = randomUUID(),
    otherClient = randomUUID(),
    contactId = randomUUID(),
    ownerIdentity = randomUUID();
  const owner = { tenantId: tenant, memberId: randomUUID(), sessionId: randomUUID() };
  const address = 'hub-' + randomUUID() + '@example.test';
  const property = randomUUID(),
    restricted = randomUUID(),
    form = randomUUID();
  let db: Pool, fixture: Pool, session: string, preview: string, appointment: string;
  const code = (name: string) => (err: unknown) => (err as { code?: string }).code === name;
  async function staff<T>(fn: (conn: PoolClient) => Promise<T>) {
    const conn = await db.connect();
    try {
      await conn.query('BEGIN');
      await conn.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
      const res = await fn(conn);
      await conn.query('COMMIT');
      return res;
    } catch (e) {
      await conn.query('ROLLBACK');
      throw e;
    } finally {
      conn.release();
    }
  }
  async function received() {
    const row = (
      await fixture.query(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC,id DESC LIMIT 1',
        [tenant, address]
      )
    ).rows[0];
    assert.ok(row);
    const token = /#verify=([^\s]+)/.exec(row.body_text)?.[1];
    assert.ok(token);
    return token;
  }
  async function createVisit(where: string, when: string, title: string) {
    const schedule = (
      await fixture.query(
        `INSERT INTO schedule_items(tenant_id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state)
     VALUES($1,'visit',$2,$3,($4::timestamptz)::date,$4,$4::timestamptz+interval '30 minutes',30,'Etc/UTC','open') RETURNING id`,
        [tenant, title, where, when]
      )
    ).rows[0];
    const job = (
      await fixture.query(
        `INSERT INTO jobs(tenant_id,client_id,property_id,job_number,kind,title,status,currency)
     SELECT $1,$2,$3,coalesce(max(job_number),0)+1,'one_off',$4,'active','USD' FROM jobs WHERE tenant_id=$1 RETURNING id`,
        [tenant, client, where, title]
      )
    ).rows[0];
    await fixture.query(
      'INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,1)',
      [tenant, job.id, schedule.id]
    );
    return String(schedule.id);
  }
  before(async () => {
    assert.ok(process.env.FSM_DATABASE_URL && process.env.FSM_TEST_DATABASE_URL);
    db = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Portal Services','US','USD')",
      [tenant]
    );
    await fixture.query(
      `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
     VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),4900)`,
      [tenant]
    );
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      ownerIdentity,
      ownerIdentity + '@example.test'
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Rae Staff','owner','active')",
      [tenant, owner.memberId, ownerIdentity]
    );
    await fixture.query(
      `INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at)
     VALUES($1,$2,$3,$4,'device',1,now(),now()+interval '3 days')`,
      [tenant, owner.sessionId, owner.memberId, randomBytes(32)]
    );
    for (const cid of [client, otherClient])
      await fixture.query(
        "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Client')",
        [tenant, cid]
      );
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Customer')",
      [tenant, contactId, client]
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
      [tenant, contactId, address]
    );
    for (const p of [property, restricted])
      await fixture.query(
        `INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code,location)
      VALUES($1,$2,$3,'1 Main','Boston','US',ST_SetSRID(ST_MakePoint(-71,42),4326)::geography)`,
        [tenant, p, client]
      );
    await fixture.query(
      'INSERT INTO property_contacts(tenant_id,client_id,property_id,contact_id) VALUES($1,$2,$3,$4)',
      [tenant, client, property, contactId]
    );
    await fixture.query(
      `INSERT INTO booking_forms(tenant_id,id,name,slug,booking_type,status,is_default,visible_in_hub,timezone)
     VALUES($1,$2,'Request work','request','request','published',true,true,'Etc/UTC')`,
      [tenant, form]
    );
    await fixture.query(
      `INSERT INTO booking_form_versions(tenant_id,form_id,version,definition) VALUES($1,$2,1,'{"pages":[],"services":[]}'::jsonb)`,
      [tenant, form]
    );
    await fixture.query('INSERT INTO intake_links(tenant_id,form_id) VALUES($1,$2)', [tenant, form]);
    await fixture.query(
      `INSERT INTO portal_settings(tenant_id,public_business_name,public_contact,show_referrals,referral_message)
     VALUES($1,'North Plumbing','555-0100',true,'Share with a friend')`,
      [tenant]
    );
    for (let i = 1; i <= 7; i++) {
      const date = new Date(Date.now() + i * 86400000);
      const vid = await createVisit(property, date.toISOString(), 'Upcoming');
      if (i === 1) appointment = vid;
      await createVisit(property, new Date(Date.now() - i * 86400000).toISOString(), 'Past');
    }
    await createVisit(restricted, new Date(Date.now() + 86400000 / 2).toISOString(), 'Private');
  });
  after(async () => {
    await Promise.all([fixture?.end(), db?.end()]);
  });
  it('delivers a one-use verification link only to the customer mailbox and issues a separate staff preview', async () => {
    const unknown = await requestHubLogin(db, { tenantId: tenant, email: 'nobody@example.test' });
    assert.deepEqual(unknown, { accepted: true });
    assert.deepEqual(
      await staff((conn) => issueHubInvitation(conn, owner, { clientId: client, contactId })),
      { accepted: true }
    );
    await assert.rejects(
      staff((conn) => conn.query('SELECT body_text FROM fsm_hub_mail.local_mailbox')),
      code('42501')
    );
    const link = await received();
    const concurrent = await Promise.allSettled([exchangeHubLink(db, link), exchangeHubLink(db, link)]);
    assert.equal(concurrent.filter((x) => x.status === 'fulfilled').length, 1);
    const success = concurrent.find((x) => x.status === 'fulfilled');
    assert(success?.status === 'fulfilled');
    session = success.value.sessionToken;
    const view = await staff((conn) => startHubPreview(conn, owner, { clientId: client, contactId }));
    preview = view.sessionToken;
    assert(view.preview);
    assert(Date.parse(view.expiresAt) < Date.now() + 16 * 60000);
    assert(!(await hubOverview(db, session)).preview);
    assert((await hubOverview(db, preview)).preview);
  });
  it('delivers public sign-in only when one eligible contact uses the address for Hub delivery', async () => {
    const a = randomUUID(), b = randomUUID(), shared = a + '@example.test', primaryB = b + '@example.test';
    await fixture.query(`INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access)
      VALUES($1,$2,$3,'Primary recipient',true),($1,$4,$5,'Secondary address owner',true)`, [tenant,a,client,b,otherClient]);
    await fixture.query(`INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary)
      VALUES($1,$2,'email',$4,true),($1,$3,'email',$4,false),($1,$3,'email',$5,true)`, [tenant,a,b,shared,primaryB]);
    const identity = new Pool({connectionString:process.env.FSM_IDENTITY_DATABASE_URL});
    const api = await buildServer({appPool: db, identityPool: identity});
    async function signIn(email: string) {
      const r = await api.inject({method:'POST',url:'/hub/access/request',payload:{tenantId:tenant,email}});
      assert.equal(r.statusCode,202);
      assert.deepEqual(r.json(), {accepted:true});
    }
    const challengeCount = async () => (await fixture.query(
      'SELECT count(*)::int AS n FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2', [tenant,shared]
    )).rows[0].n;
    try {
      await signIn(shared.toUpperCase());
      assert.equal(await challengeCount(), 1);
      await fixture.query("UPDATE contact_methods SET is_primary=false WHERE tenant_id=$1 AND contact_id=$2 AND is_primary",[tenant,b]);
      await fixture.query("UPDATE contact_methods SET is_primary=true WHERE tenant_id=$1 AND contact_id=$2 AND normalized_value=$3",[tenant,b,shared]);
      await fixture.query("UPDATE portal_grants SET revoked_at=now() WHERE tenant_id=$1 AND contact_id=$2",[tenant,a]);
      await signIn(shared);
      assert.equal(await challengeCount(), 1, 'two eligible primary recipients receive no new challenge');
    } finally {
      await api.close();
      await identity.end();
    }
  });
  it('returns branded, contact-scoped records, five future appointments and paginated history; confirms a revision once', async () => {
    await fixture.query(
      'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
      [tenant, appointment, owner.memberId]
    );
    await fixture.query(
      'UPDATE jobs SET arrival_window_minutes=60 FROM visits WHERE (jobs.tenant_id,jobs.id)=(visits.tenant_id,visits.job_id) AND visits.tenant_id=$1 AND visits.schedule_item_id=$2',
      [tenant, appointment]
    );
    await fixture.query("INSERT INTO field_settings(tenant_id,arrival_window_minutes,location_timer_mode,geofence_radius_m) VALUES($1,45,'off',100) ON CONFLICT(tenant_id) DO UPDATE SET arrival_window_minutes=45",[tenant]);
    const home = await hubOverview(db, session),
      next = await hubOverview(db, session, { pastOffset: 5 });
    assert.equal(home.upcoming[0].arrivalWindowMinutes, 60);
    await fixture.query('UPDATE jobs SET arrival_window_minutes=NULL FROM visits WHERE (jobs.tenant_id,jobs.id)=(visits.tenant_id,visits.job_id) AND visits.tenant_id=$1 AND visits.schedule_item_id=$2',[tenant,appointment]);
    assert.equal((await hubOverview(db,session)).upcoming.find(x=>x.id===appointment)?.arrivalWindowMinutes,45);

    assert.deepEqual(home.upcoming[0].staff, ['Rae']);
    assert.equal(home.business.name, 'North Plumbing');
    assert.equal(home.properties.length, 1);
    assert.equal(home.properties[0].id, property);
    assert.equal(home.upcoming.length, 5);
    assert.equal(home.upcoming[0].id, appointment);
    assert.equal(home.past.length, 5);
    assert(home.hasMorePast);
    assert.equal(next.past.length, 2);
    assert(!next.hasMorePast);
    assert(home.referral?.formToken);
    assert(home.referral.code);
    assert.equal(home.referral.message, 'Share with a friend');
    await assert.rejects(
      confirmHubAppointment(db, preview, { id: appointment, revision: 1 }),
      code('FORBIDDEN')
    );
    await assert.rejects(
      confirmHubAppointment(db, session, { id: appointment, revision: 3 }),
      code('CONFLICT')
    );
    await Promise.all([1, 2].map(() => confirmHubAppointment(db, session, { id: appointment, revision: 1 })));
    assert((await hubOverview(db, session)).upcoming[0].confirmed);
    assert.equal(
      (
        await fixture.query(
          'SELECT count(*)::int n FROM appointment_confirmations WHERE tenant_id=$1 AND schedule_item_id=$2',
          [tenant, appointment]
        )
      ).rows[0].n,
      1
    );
  });
  it('submits a visible request against the existing client and property; private property, staff-only requests and preview writes remain isolated', async () => {
    const input = {
      formId: form,
      propertyId: property,
      submissionKey: randomUUID(),
      version: 1,
      summary: 'Replace the tap',
      answers: {}
    };
    await assert.rejects(submitHubRequest(db, preview, input), code('FORBIDDEN'));
    await assert.rejects(
      submitHubRequest(db, session, { ...input, propertyId: restricted }),
      code('NOT_FOUND')
    );
    const result = await submitHubRequest(db, session, input);
    assert.equal(result.status, 'new');
    assert.deepEqual(await submitHubRequest(db, session, input), result);
    await assert.rejects(submitHubRequest(db, session, { ...input, summary: 'Different' }), code('CONFLICT'));
    await fixture.query(
      `INSERT INTO requests(tenant_id,client_id,property_id,submitted_contact_id,origin,status,summary,submission_key)
     VALUES($1,$2,$3,$4,'staff','new','Private staff request',$5)`,
      [tenant, client, property, contactId, randomUUID()]
    );
    const home = await hubOverview(db, session);
    assert.deepEqual(
      home.requests.map((x) => x.id),
      [result.requestId]
    );
    assert.equal(
      (
        await fixture.query('SELECT client_id FROM requests WHERE tenant_id=$1 AND id=$2', [
          tenant,
          result.requestId
        ])
      ).rows[0].client_id,
      client
    );
  });
  it('serves only delivered documents to their intended property and contact, including direct links when navigation is hidden', async () => {
    const identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
    const api = await buildServer({ appPool: db, identityPool: identity });
    const recipient = randomUUID();
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Other recipient')",
      [tenant, recipient, client]
    );
    async function quote(state: string, to: string, where = property) {
      const q = randomUUID();
      await fixture.query(
        `INSERT INTO quotes(tenant_id,id,client_id,property_id,quote_number,currency,status,issued_at)
       VALUES($1,$2,$3,$4,$5,'USD',$6,now())`,
        [tenant, q, client, where, 'Q-' + q, state]
      );
      await fixture.query(
        `INSERT INTO quote_revisions(tenant_id,quote_id,revision,render_input,grand_total_minor,currency)
       VALUES($1,$2,1,$3,3250,'USD')`,
        [
          tenant,
          q,
          {
            lines: [
              { description: 'Inspection', quantity: 1, unitPriceMinor: 3250, totalMinor: 3250 },
              { description: 'Internal margin', internal: true }
            ]
          }
        ]
      );
      await fixture.query(
        `INSERT INTO quote_deliveries(tenant_id,client_id,contact_id,quote_id,revision,channel,sent_at)
       VALUES($1,$2,$3,$4,1,'email',now())`,
        [tenant, client, to, q]
      );
      return q;
    }
    async function invoice(
      state: string,
      to: string,
      sent = true,
      clientId = client,
      where: string | null = property
    ) {
      const bill = randomUUID();
      await fixture.query(
        `INSERT INTO invoices(tenant_id,id,number,client_id,property_id,state,currency,issued_on,subtotal_minor,tax_minor)
       VALUES($1,$2,$3,$4,$5,$6,'USD',current_date,8000,400)`,
        [tenant, bill, 'I-' + bill, clientId, where, state]
      );
      await fixture.query(
        `INSERT INTO invoice_lines(tenant_id,invoice_id,sequence,description,quantity,unit_price_minor,unit_cost_minor,taxable,net_minor)
       VALUES($1,$2,1,'Kitchen repair',2,4000,575,true,8000)`,
        [tenant, bill]
      );
      await fixture.query(
        `INSERT INTO invoice_deliveries(tenant_id,invoice_id,channel,recipient_ref,document_revision,kind,due_at,state,attempt_key)
       VALUES($1,$2,'email',$3,1,'delivery',now(),$4,$5)`,
        [tenant, bill, to, sent ? 'sent' : 'queued', randomUUID()]
      );
      return bill;
    }
    const authorized = (url: string, token = session) =>
      api.inject({ method: 'GET', url, headers: { authorization: 'Bearer ' + token } });
    try {
      const q = await quote('awaiting_response', contactId),
        b = await invoice('issued', address);
      const hiddenQuotes = [
        await quote('archived', contactId),
        await quote('draft', contactId),
        await quote('approved', recipient),
        await quote('approved', contactId, restricted)
      ];
      const hiddenInvoices = [
        await invoice('written_off', address),
        await invoice('draft', address),
        await invoice('issued', recipient),
        await invoice('issued', address, false),
        await invoice('issued', address, true, otherClient, null),
        await invoice('issued', address, true, client, restricted)
      ];
      await requestHubLogin(db,{tenantId:tenant,email:address,returnInvoiceId:b});
      const returned = async () => (await fixture.query<{body_text:string}>(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
        [tenant,address])).rows[0].body_text;
      const mailLink = (body:string) => new URL(body.match(/https?:\/\/[^\s]+/)![0]);
      const allowedReturn = mailLink(await returned());
      assert.equal(allowedReturn.searchParams.get('document'),b);
      assert.equal(allowedReturn.searchParams.get('kind'),'invoice');
      assert.equal(allowedReturn.searchParams.get('tenant'),tenant);
      const accepted = await exchangeHubLink(db,new URLSearchParams(allowedReturn.hash.slice(1)).get('verify')!);
      await fixture.query("UPDATE portal_sessions SET verified_at=now()-interval '15 days',expires_at=now()-interval '1 day' WHERE tenant_id=$1 AND id=$2",
        [tenant,accepted.sessionToken.split('.')[2]]);
      await assert.rejects(hubOverview(db,accepted.sessionToken), code('REVERIFY'));
      await requestHubReverification(db,accepted.sessionToken,b);
      const renewed = mailLink(await returned());
      assert.equal(renewed.searchParams.get('document'),b);
      const newDevice = await exchangeHubLink(db,new URLSearchParams(renewed.hash.slice(1)).get('verify')!);
      assert.deepEqual((await hubOverview(db,newDevice.sessionToken)).invoices.map(row=>row.id),[b]);
      await revokeHubSession(db,newDevice.sessionToken);
      await requestHubReverification(db,accepted.sessionToken,hiddenInvoices[0]);
      assert.equal(mailLink(await returned()).searchParams.get('document'),null);
      await revokeHubSession(db,accepted.sessionToken);
      for (const hidden of hiddenInvoices) await requestHubLogin(db,{tenantId:tenant,email:address,returnInvoiceId:hidden});
      const genericLink = mailLink(await returned());
      assert.equal(genericLink.searchParams.get('document'),null);
      assert.equal(genericLink.searchParams.get('kind'),null);
      const generic = await exchangeHubLink(db,new URLSearchParams(genericLink.hash.slice(1)).get('verify')!);
      await revokeHubSession(db,generic.sessionToken);
      const home = await hubOverview(db, session);
      assert.deepEqual(
        home.quotes.map((d) => d.id),
        [q]
      );
      assert.deepEqual(
        home.invoices.map((d) => d.id),
        [b]
      );
      const staffCtx = {
        appPool: db,
        actor: { ...owner, identityId: ownerIdentity, roleKey: 'owner' as const },
        transport: 'authenticated_service' as const
      };
      const previous = await withStaffContext(staffCtx, false, (conn, ctx) => readHubSettings(conn, ctx));
      const logo = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWMQa08AAAG0AP5n1vXtAAAAAElFTkSuQmCC',
        'base64'
      );
      const changes = {
        ...previous,
        expectedRevision: previous.revision,
        name: 'Fieldworks',
        contact: 'office@example.test',
        logoBase64: logo.toString('base64'),
        showQuotes: false,
        showInvoices: false,
        showAssignedStaff: false,
        showVisitTimes: false,
        showReferrals: false,
        referralMessage: 'Our referral note'
      };
      const portrait = await withStaffContext(staffCtx, true, (conn, ctx) =>
        saveHubStaffPortrait(conn, ctx, {
          memberId: owner.memberId,
          expectedRevision: 0,
          image: logo.toString('base64')
        })
      );
      assert(portrait.hasPhoto);
      const staffImage = (await hubOverview(db, session)).upcoming[0].portraits[0];
      assert.equal(staffImage.firstName, 'Rae');
      const portraitPath = '/hub/appointments/' + appointment + '/photos/' + staffImage.assetId;
      assert.equal((await authorized(portraitPath)).statusCode, 200);
      assert.equal(
        (await authorized('/hub/appointments/' + randomUUID() + '/photos/' + staffImage.assetId)).statusCode,
        404
      );
      const saved = await withStaffContext(staffCtx, true, (conn, ctx) =>
        saveHubSettings(conn, ctx, changes)
      );
      assert.equal(saved.revision, previous.revision + 1);
      assert(saved.logoId);
      await assert.rejects(
        withStaffContext(staffCtx, true, (conn, ctx) => saveHubSettings(conn, ctx, changes)),
        code('CONFLICT')
      );
      const hidden = await hubOverview(db, session);
      assert.equal(hidden.business.name, 'Fieldworks');
      assert.equal(hidden.business.contact, 'office@example.test');
      assert.equal(hidden.business.logoId, saved.logoId);
      assert.equal((await authorized(portraitPath)).statusCode, 404);
      assert.deepEqual(hidden.quotes, []);
      assert.deepEqual(hidden.invoices, []);
      assert.equal(hidden.referral, null);
      assert(hidden.upcoming.every((x) => !x.startsAt && !x.arrivalWindowMinutes && x.staff.length === 0));
      const png = await authorized('/hub/logo');
      assert.equal(png.statusCode, 200);
      assert.equal(png.headers['content-type'], 'image/png');
      assert.equal(png.rawPayload.readUInt32BE(16), 1);
      await fixture.query(
        'UPDATE invoices SET revision=2,subtotal_minor=23000 WHERE tenant_id=$1 AND id=$2',
        [tenant, b]
      );
      const viewed = () => fixture.query('SELECT FROM invoice_hub_views WHERE tenant_id=$1 AND invoice_id=$2',[tenant,b]);
      assert.equal((await authorized('/hub/documents/invoice/'+b,preview)).statusCode,200);
      assert.equal((await viewed()).rowCount,0);
      for (const [kind, id] of [
        ['quote', q],
        ['invoice', b]
      ]) {
        const route = '/hub/documents/' + kind + '/' + id,
          doc = await authorized(route);
        assert.equal(doc.statusCode, 200, doc.body);
        assert.equal(doc.json().totalMinor, kind === 'quote' ? '3250' : '8400');
        if (kind === 'invoice') {
          assert.equal(doc.json().currentRevision, false);
          assert.equal(doc.json().outstandingMinor, null);
          assert.equal(doc.json().lines.length, 1);
          assert.deepEqual(Object.keys(doc.json().lines[0]).sort(), ['description','quantity','totalMinor']);
          assert.equal(doc.json().lines[0].description, 'Kitchen repair');
          assert.equal(doc.json().lines[0].totalMinor, '8000');
        }
        const pdf = await authorized(route + '/pdf');
        assert.equal(pdf.statusCode, 200, pdf.body.slice(0, 80));
        assert.equal(pdf.headers['content-type'], 'application/pdf');
        assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
        assert.match(pdf.rawPayload.subarray(-20).toString(), /%%EOF/);
        assert.match(String(pdf.headers['content-disposition']), /^inline;/);
        const content = printableText(pdf.rawPayload);
        assert.match(content, kind === 'quote' ? /Inspection/ : /Kitchen repair/);
        assert(!content.includes('Internal margin'));
        if (kind === 'invoice') {
          assert.equal((await viewed()).rowCount,1);
          assert(content.includes('USD 84.00'));
          assert(!content.includes('USD 234.00'));
        }
        assert.equal((await authorized(route, 'invalid-token')).statusCode, 401);
      }
      for (const [kind, ids] of [
        ['quote', hiddenQuotes],
        ['invoice', hiddenInvoices]
      ] as const) {
        for (const id of ids) {
          const route = '/hub/documents/' + kind + '/' + id;
          assert.equal((await authorized(route)).statusCode, 404);
          assert.equal((await authorized(route + '/pdf')).statusCode, 404);
        }
      }
      await withStaffContext(staffCtx, true, (conn, ctx) =>
        saveHubSettings(conn, ctx, { ...previous, removeLogo: true, expectedRevision: saved.revision })
      );
      assert.equal((await authorized('/hub/logo')).statusCode, 404);
      await fixture.query(
        "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,scope,changed_by) VALUES($1,$2,'settings','configure','deny','all',$2)",
        [tenant, owner.memberId]
      );
      await assert.rejects(
        withStaffContext(staffCtx, false, (conn, ctx) => readHubSettings(conn, ctx)),
        code('FORBIDDEN')
      );
      await fixture.query(
        "DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2 AND capability='settings' AND action='configure'",
        [tenant, owner.memberId]
      );
    } finally {
      await api.close();
      await identity.end();
    }
  });
  it('prints sent receipt and settled-refund amounts with separate tips, restricted to the customer email', async () => {
    const seed = await fixture.connect(),
      entry = randomUUID(),
      payment = randomUUID(),
      refund = randomUUID(),
      asset = randomUUID(),
      cash = randomUUID(),
      ar = randomUUID(),
      paid = randomUUID(),
      returned = randomUUID(),
      hidden = randomUUID();
    try {
      await seed.query('BEGIN');
      await seed.query(
        "INSERT INTO chart_accounts(tenant_id,id,code,name,kind) VALUES($1,$2,'1000','Cash','asset'),($1,$3,'1100','Receivables','asset')",
        [tenant, cash, ar]
      );
      await seed.query(
        "INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo) VALUES($1,$2,'receipt','payment','paid',current_date,'USD','Received')",
        [tenant, entry]
      );
      await seed.query(
        'INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,debit_minor,credit_minor) VALUES($1,$2,1,$3,$5,5500,0),($1,$2,2,$4,$5,0,5500)',
        [tenant, entry, cash, ar, client]
      );
      await seed.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [
        tenant,
        entry
      ]);
      await seed.query(
        "INSERT INTO payments(tenant_id,id,client_id,currency,principal_minor,tip_minor,method,posted_entry_id,received_at) VALUES($1,$2,$3,'USD',5000,500,'card',$4,now())",
        [tenant, payment, client, entry]
      );
      await seed.query(
        "INSERT INTO refunds(tenant_id,id,payment_id,principal_minor,tip_minor,state,idempotency_key) VALUES($1,$2,$3,1200,100,'settled','refund')",
        [tenant, refund, payment]
      );
      await seed.query(
        "INSERT INTO media_assets(tenant_id,id,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,100,'application/pdf','Receipt',$4,'ready')",
        [tenant, asset, 'receipts/' + payment, randomBytes(32)]
      );
      await seed.query(
        "INSERT INTO payment_receipts(tenant_id,id,payment_id,refund_id,asset_id,email_to,sent_at) VALUES($1,$2,$3,NULL,$4,$5,now()),($1,$6,$3,$7,$4,$5,now()),($1,$8,$3,NULL,$4,'other@example.test',now())",
        [tenant, paid, payment, asset, address, returned, refund, hidden]
      );
      await seed.query('COMMIT');
    } catch (e) {
      await seed.query('ROLLBACK');
      throw e;
    } finally {
      seed.release();
    }
    const all = await hubOverview(db, session);
    assert.deepEqual(all.receipts.map((r) => r.totalMinor).sort(), ['1300', '5500']);
    const paidPdf = printableText(await readHubPdf(db, session, 'receipt', paid));
    assert(paidPdf.includes('Tip'));
    assert(paidPdf.includes('USD 55.00'));
    const refundPdf = printableText(await readHubPdf(db, session, 'receipt', returned));
    assert(refundPdf.includes('Refunded tip'));
    assert(refundPdf.includes('USD 13.00'));
    await assert.rejects(readHubPdf(db, session, 'receipt', hidden), code('NOT_FOUND'));
  });
  it('preserves access for archived customers and rejects expired verification links', async () => {
    await fixture.query('UPDATE clients SET archived_at=now() WHERE tenant_id=$1 AND id=$2', [
      tenant,
      client
    ]);
    assert.equal((await hubOverview(db, session)).client.id, client);
    await requestHubLogin(db, { tenantId: tenant, email: address });
    const link = await received();
    await fixture.query(
      "UPDATE portal_grants SET issued_at=now()-interval '2 hours',challenge_expires_at=now()-interval '1 hour' WHERE tenant_id=$1 AND id=$2",
      [tenant, link.split('.')[2]]
    );
    await assert.rejects(exchangeHubLink(db, link), code('UNAUTHORIZED'));
    await fixture.query('UPDATE clients SET archived_at=NULL WHERE tenant_id=$1 AND id=$2', [tenant, client]);
  });
  it('requires fresh mailbox proof at 14 days, revokes a session and stops staff preview after staff sign-out', async () => {
    await fixture.query(
      "UPDATE portal_sessions SET verified_at=now()-interval '15 days',expires_at=now()-interval '1 day' WHERE tenant_id=$1 AND grant_id IS NOT NULL",
      [tenant]
    );
    await assert.rejects(hubOverview(db, session), code('REVERIFY'));
    assert.deepEqual(await requestHubReverification(db, session), { accepted: true, channel:'email' });
    const next = await exchangeHubLink(db, await received());
    assert(!next.preview);
    await revokeHubSession(db, next.sessionToken);
    await assert.rejects(hubOverview(db, next.sessionToken), code('UNAUTHORIZED'));
    await fixture.query('UPDATE access_sessions SET revoked_at=now() WHERE tenant_id=$1 AND id=$2', [
      tenant,
      owner.sessionId
    ]);
    await assert.rejects(hubOverview(db, preview));
  });
});
