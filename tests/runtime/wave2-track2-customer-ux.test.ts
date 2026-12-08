import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID as id } from 'node:crypto';
import { salesFixture } from './fixtures/sales-lifecycle.ts';
import { membershipPeriodLabel } from '../../packages/domains/src/client-hub.ts';
import { siteSuffix } from '../../packages/domains/src/websites.ts';

test('Customer-facing service, billing and website journeys', async (suite) => {
  const { api, admin, t, owner, hub, client, contact, property, rest, command, graph } = await salesFixture(suite);
  const sql = (query: string, ...args: unknown[]) => admin.query(query, [t, ...args]);
  const job = id(),
    item = id(),
    visit = id();
  await sql(
    `INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,title,kind,status,currency,created_by)
    VALUES($1,$2,$3,$4,1,'Heating service','one_off','active','USD',$5)`,
    job,
    client,
    property,
    owner,
  );
  await sql(
    `INSERT INTO schedule_items(tenant_id,id,property_id,kind,title,local_day,starts_at,ends_at,duration_minutes,tzid,state)
    VALUES($1,$2,$3,'visit','Heating service',current_date+1,now()+interval '1 day',now()+interval '25 hours',60,'UTC','open')`,
    item,
    property,
  );
  await sql(
    'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,1)',
    visit,
    job,
    item,
  );
  await sql(
    'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
    item,
    owner,
  );

  async function noticeLink(kind: 'appointment' | 'survey') {
    const message = id(),
      token = randomBytes(32).toString('hex');
    const thread = (
      await sql(
        `INSERT INTO communication_threads(tenant_id,client_id,remote_address)
      VALUES($1,$2,$3) RETURNING id`,
        client,
        id() + '@example.test',
      )
    ).rows[0].id;
    await sql(
      `INSERT INTO communication_messages(tenant_id,id,thread_id,staff_id,source,channel,direction,body_ciphertext,command_key)
      VALUES($1,$2,$3,$4,'transactional','email','outbound','test',$5)`,
      message,
      thread,
      owner,
      id(),
    );
    const notice =
      kind === 'appointment'
        ? (
            await sql(
              `INSERT INTO appointment_notices(tenant_id,visit_id,schedule_item_id,kind,revision,due_at,status)
      VALUES($1,$2,$3,'reminder',1,now(),'sent') RETURNING id`,
              visit,
              item,
            )
          ).rows[0].id
        : null;
    await sql(
      `INSERT INTO service_notice_deliveries(tenant_id,id,member_id,feature_id,client_id,contact_id,channel,purpose,recipient,state,job_id,notice_id)
      VALUES($1,$2,$3,'CC-009',$4,$5,'email',$6,'test@example.test','sent',$7,$8)`,
      message,
      owner,
      client,
      contact,
      kind,
      job,
      notice,
    );
    await sql(
      "INSERT INTO service_notice_links(tenant_id,message_id,kind,token_hash,expires_at) VALUES($1,$2,$3,digest($4,'sha256'),now()+interval '1 day')",
      message,
      kind,
      token,
    );
    if (kind === 'survey')
      await sql(
        "INSERT INTO satisfaction_surveys(tenant_id,job_id,client_id,message_id,response_token_hash) VALUES($1,$2,$3,$4,digest($5,'sha256'))",
        job,
        client,
        message,
        token,
      );
    return token;
  }
  await suite.test('public brand allowlist, logo and indistinguishable unavailable tenants', async () => {
    await sql(`INSERT INTO portal_settings(tenant_id,public_business_name,public_contact,brand_primary,brand_accent)
      VALUES($1,'North Heating','https://north.example','#114466','#ccaa55')`);
    await sql(`INSERT INTO communication_settings(tenant_id,business_timezone,office_phone,company_reply_email)
      VALUES($1,'UTC','+18025550123','service@north.example')`);
    const brand = '/v1/hub/brand?tenant=';
    assert.deepEqual(await rest(brand + t), {
      displayName: 'North Heating',
      logoUrl: null,
      primaryColor: '#114466',
      accentColor: '#ccaa55',
      phone: null,
      email: null,
      website: 'https://north.example',
    });
    const logo = id(),
      png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaGgAAAGEAQFWjyAjAAAAAElFTkSuQmCC',
        'base64',
      );
    await sql(
      `INSERT INTO media_assets(tenant_id,id,storage_key,byte_length,mime_type,display_name,sha256,scan_state)
      VALUES($1,$2,'private-logo',$3,'image/png','Office logo',digest($4::bytea,'sha256'),'ready')`,
      logo,
      png.length,
      png,
    );
    await sql('INSERT INTO brand_image_content(tenant_id,id,png) VALUES($1,$2,$3)', logo, png);
    await sql('UPDATE portal_settings SET logo_asset_id=$2 WHERE tenant_id=$1', logo);
    const logoUrl = (await rest(brand + t)).logoUrl;
    assert.equal(logoUrl, '/v1/hub/brand/logo?tenant='+t+'&v='+createHash('sha256').update(png).digest('hex'));
    const response = await api.inject({url: logoUrl});
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['content-type'], 'image/png');
    assert.equal(response.headers['cache-control'], 'public, max-age=3600, immutable');
    assert.deepEqual(response.rawPayload, png);
    const orphan = id();
    await admin.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone,access_state) VALUES($1,'Private','US','USD','UTC','restricted')",
      [orphan],
    );
    const expected = {
      displayName: 'Client Hub',
      logoUrl: null,
      primaryColor: null,
      accentColor: null,
      phone: null,
      email: null,
      website: null,
    };
    assert.deepEqual(await rest(brand + orphan), expected);
    assert.deepEqual(await rest(brand + id()), expected);
  });
  await suite.test(
    'canonical host follows verification order until the owner pins an active alias',
    async () => {
      const site = id(),
        release = id(),
        sub = 'north-' + id().slice(0, 8);
      await sql(
        "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'marketing_suite',tstzrange(now()-interval '1 day',null,'[)'),9900)",
      );
      await sql(
        "INSERT INTO business_sites(tenant_id,id,subdomain,story) VALUES($1,$2,$3,'Heating')",
        site,
        sub,
      );
      await sql(
        "INSERT INTO site_releases(tenant_id,id,site_id,revision,state) VALUES($1,$2,$3,1,'live')",
        release,
        site,
      );
      await sql(
        "INSERT INTO site_pages(tenant_id,release_id,slug,position,navigation_label,title,description) VALUES($1,$2,'home',0,'Home','Heating','Heating service')",
        release,
      );
      const host = (prefix: string) => prefix + '-' + sub + '.example';
      const add = async (prefix: string, age: number) =>
        (
          await sql(
            `INSERT INTO site_domains(tenant_id,site_id,hostname,setup_method,dns_challenge,state,verified_at)
      VALUES($1,$2,$3,'manual','test','active',now()-$4*interval '1 day') RETURNING id`,
            site,
            host(prefix),
            age,
          )
        ).rows[0].id;
      const canonical = async () =>
        (await rest('/public/sites/' + sub + '.' + siteSuffix() + '/pages/home')).canonicalHost;
      await add('z', 2);
      const second = await add('b', 1);
      assert.equal(await canonical(), host('z'));
      await graph('mutation($id:ID!,$key:ID!){setPrimarySiteDomain(id:$id,commandId:$key)}', { id: second,key:id() });
      await add('a', 0);
      assert.equal(await canonical(), host('b'));
      await assert.rejects(
        sql('UPDATE site_domains SET is_primary=true WHERE tenant_id=$1 AND hostname=$2', host('a')),
        { code: '23505' },
      );
    },
  );
  await suite.test(
    'manual geocoding resolves a published form address and offers pin recovery on misses',
    async () => {
      const form = await command(
        'publishBookingForm',
        'PublishBookingFormInput',
        {
          commandId: id(),
          name: 'Repairs',
          slug: 'repairs',
          bookingType: 'request',
          approvalRequired: false,
          timezone: 'UTC',
          pages: [{ heading: 'Request', questions: [] }],
          serviceIds: [],
          workWindows: [],
        },
        'token',
      );
      const url = '/public/forms/' + form.token;
      assert.equal((await rest(url)).country, 'US');
      const addr = {
        line: '1 Main Street',
        city: 'Burlington',
        region: 'VT',
        postalCode: '05401',
        country: 'US',
      };
      assert.deepEqual(await rest(url + '/addresses/geocode', addr), {
        point: { latitude: 44.47553, longitude: -73.21963 },
      });
      assert.equal(
        (await rest(url + '/addresses/geocode', { ...addr, city: 'Elsewhere' }, undefined, 422)).error.code,
        'ADDRESS_UNRESOLVED',
      );
      await rest(
        '/public/forms/' + randomBytes(32).toString('hex') + '/addresses/geocode',
        addr,
        undefined,
        404,
      );
    },
  );
  await suite.test(
    'live ETA changes with the latest technician observation and stale coordinates disappear',
    async () => {
      const token = randomBytes(32).toString('base64url');
      await sql(
        'UPDATE properties SET location=ST_SetSRID(ST_MakePoint(-73.22,44.48),4326) WHERE tenant_id=$1 AND id=$2',
        property,
      );
      await sql(
        `INSERT INTO visit_arrival_shares(tenant_id,visit_id,member_id,schedule_revision,token_digest,eta_minutes,expires_at)
      VALUES($1,$2,$3,1,digest($4,'sha256'),55,now()+interval '2 hours')`,
        visit,
        owner,
        token,
      );
      const url = '/public/arrival/' + token;
      assert.equal((await rest(url)).status, 'awaiting_location');
      await sql(
        `INSERT INTO member_live_locations(tenant_id,member_id,latitude,longitude,source,observed_at)
      VALUES($1,$2,44.55,-73.22,'mobile_gps',now())`,
        owner,
      );
      const first = await rest(url);
      assert.equal(first.liveEstimate, true);
      assert.equal(first.brand.displayName, 'North Heating');
      assert.notEqual(first.etaMinutes, 55);
      await sql(
        'UPDATE member_live_locations SET latitude=44.481,observed_at=now() WHERE tenant_id=$1 AND member_id=$2',
        owner,
      );
      const nearby = await rest(url);
      assert(nearby.etaMinutes < first.etaMinutes);
      assert(Math.abs(Date.parse(nearby.estimatedArrivalAt) - Date.now() - nearby.etaMinutes * 60000) < 5000);
      await sql(
        "UPDATE member_live_locations SET observed_at=now()-interval '20 minutes' WHERE tenant_id=$1 AND member_id=$2",
        owner,
      );
      const stale = await rest(url);
      assert.equal(stale.latitude, undefined);
      assert.equal(stale.status, 'awaiting_location');
    },
  );
  await suite.test('change order retains its before and after customer prices after approval', async () => {
    const line = id();
    await sql(
      `INSERT INTO job_lines(tenant_id,id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,tax_code)
      VALUES($1,$2,$3,1,'Filters',2,1000,100,'exempt')`,
      line,
      job,
    );
    const order = await command(
      'createJobChangeOrder',
      'CreateJobChangeOrderInput',
      {
        requestId: id(),
        jobId: job,
        title: 'More filters',
        scopeSummary: 'Add a third filter',
        lines: [
          {
            action: 'modify',
            targetJobLineId: line,
            description: 'Filters',
            quantity: '3',
            unitPriceMinor: '1250',
            taxCode: 'exempt',
          },
        ],
      },
      'id',
    );
    await command(
      'sendJobChangeOrder',
      'ChangeOrderActionInput',
      { requestId: id(), jobId: job, changeOrderId: order.id },
      'id',
    );
    const check = async () => {
      const [o] = await rest('/hub/change-orders', undefined, hub);
      assert.deepEqual(
        [o.originalTotalMinor, o.revisedTotalMinor, o.totalDeltaMinor],
        ['2000', '3750', '1750'],
      );
      const [l] = o.lines;
      assert.deepEqual(
        [
          l.originalUnitPriceMinor,
          l.revisedUnitPriceMinor,
          l.originalLineTotalMinor,
          l.revisedLineTotalMinor,
        ],
        ['1000', '1250', '2000', '3750'],
      );
      assert.equal(l.unitCostMinor, undefined);
    };
    await check();
    await rest(
      '/hub/change-orders/respond',
      { id: order.id, action: 'approved', consent: true, name: 'Customer', signature: 'Customer' },
      hub,
    );
    await check();
  });
  await suite.test('PostgreSQL membership intervals have customer-readable labels', () => {
    for (const [input, expected] of [
      ['1 mon', 'Monthly'],
      ['3 mons', 'Quarterly'],
      ['6 mons', 'Every 6 months'],
      ['1 year', 'Annual'],
      ['1 year 6 mons', 'Every 18 months'],
    ])
      assert.equal(membershipPeriodLabel(input), expected);
  });
  await suite.test('equipment history is scoped to equipment and ordered by service date', async () => {
    const unit = id();
    await sql(
      "INSERT INTO property_equipment(tenant_id,id,property_id,model,serial_number,warranty_expires_on) VALUES($1,$2,$3,'Boiler','NX-1','2029-03-15')",
      unit,
      property,
    );
    await sql(
      `INSERT INTO equipment_history(tenant_id,equipment_id,job_id,performed_on,event_kind,description)
      VALUES($1,$2,$3,'2026-01-12','inspection','Safety check'),($1,$2,$3,'2026-02-12','maintenance','Filter changed')`,
      unit,
      job,
    );
    const [asset] = await rest('/hub/equipment', undefined, hub);
    assert.equal(asset.warrantyExpiresOn, '2029-03-15');
    assert.deepEqual(
      asset.history.map((e: { description: string }) => e.description),
      ['Filter changed', 'Safety check'],
    );
  });
  await suite.test(
    'preferred reschedule windows and note persist once per appointment revision and contact',
    async () => {
      const token = await noticeLink('appointment');
      const appointment = '/public/service-notices/appointment/' + token;
      assert.equal((await rest(appointment)).brand.displayName, 'North Heating');
      const preferences = {
        windows: ['Monday morning', 'Tuesday after 2 PM'],
        note: 'Please use the side gate.',
      };
      const cmd = { id: item, revision: 1, preferences };
      await rest('/hub/appointments/reschedule', { ...cmd, preferences: { windows: ['Monday'] } }, hub, 400);
      await rest('/public/appointment-reschedule/' + token, { windows: ['Monday'] }, undefined, 400);
      assert.equal(
        (await rest('/public/appointment-reschedule/' + token, preferences)).rescheduleRequested,
        true,
      );
      for (let n = 0; n < 2; n++)
        assert.equal((await rest('/hub/appointments/reschedule', cmd, hub)).rescheduleRequested, true);
      await rest(
        '/hub/appointments/reschedule',
        { ...cmd, preferences: { ...preferences, note: 'Changed' } },
        hub,
        409,
      );
      const { rows } = await sql(
        "SELECT answers FROM requests WHERE tenant_id=$1 AND submitted_contact_id=$2 AND submission_key LIKE 'reschedule/%'",
        contact,
      );
      assert.deepEqual(
        rows.map((r) => r.answers),
        [{ scheduleItemId: item, revision: 1, ...preferences }],
      );
      assert.equal((await rest('/hub/overview', undefined, hub)).upcoming[0].rescheduleRequested, true);
      await rest('/hub/appointments/confirm', { id: item, revision: 1 }, hub, 409);
      assert.equal((await rest(appointment, {})).confirmed, false);
    },
  );
  await suite.test('only completed promoter surveys receive the verified Google review URL', async () => {
    const social = id(),
      url = 'https://search.google.com/local/writereview?placeid=example';
    await sql(
      "INSERT INTO social_accounts(tenant_id,id,channel,provider_object_id,credential_vault_ref,verified_at) VALUES($1,$2,'google_business',$3,'fixture',now())",
      social,
      id(),
    );
    await sql(
      "INSERT INTO business_profiles(tenant_id,social_account_id,verification_state,display_name,review_url) VALUES($1,$2,'verified','North',$3)",
      social,
      url,
    );
    for (const score of [8, 9, 10]) {
      const path = '/public/service-notices/survey/' + (await noticeLink('survey'));
      assert.equal((await rest(path)).reviewUrl, null);
      const response = await rest(path, { score, feedback: 'Thanks' });
      assert.equal(response.brand.displayName, 'North Heating');
      assert.equal(response.reviewUrl, url);
      assert.equal((await rest(path)).reviewUrl, response.reviewUrl);
    }
  });
});
