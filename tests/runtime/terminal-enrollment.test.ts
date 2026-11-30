import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { buildServer } from '../../services/api/src/server.ts';
test('Field terminal enrollment verifies merchant scope, active devices, admin-only grants, command replay and pending collection fences', async (t) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    idp = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    uid = randomUUID;
  const server = await buildServer({ appPool: app, identityPool: idp }),
    origin = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    await Promise.all([fixture.end(), app.end(), idp.end()]);
  });
  const tenant = uid(),
    other = uid(),
    field = uid(),
    owner = uid(),
    admin = uid(),
    guest = uid(),
    gid = uid(),
    password = 'Enroll ' + uid(),
    hash = await hashPassword(password);
  await fixture.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Collection settings','US','USD'),($2,'Other account','US','USD')",
    [tenant, other],
  );
  for (const id of [tenant, other])
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),49900)",
      [id],
    );
  for (const [tid, id, role] of [
    [tenant, owner, 'owner'],
    [tenant, admin, 'admin'],
    [tenant, field, 'field_crew'],
    [other, guest, 'owner'],
  ]) {
    const ident = uid();
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      ident,
      id + '@example.test',
      hash,
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,$4,$4,'active')",
      [tid, id, ident, role],
    );
  }
  async function post(path: string, body: unknown, token?: string) {
    const r = await fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 200, await r.clone().text());
    return (await r.json()) as any;
  }
  const login = async (id: string, tid = tenant) =>
    (await post('/v1/session/login', { tenantId: tid, email: id + '@example.test', password }))
      .accessToken as string;
  const ownerToken = await login(owner),
    adminToken = await login(admin),
    fieldToken = await login(field),
    guestToken = await login(guest, other);
  const query = (token: string, query: string, variables = {}) =>
    post(GRAPHQL_PATH, { query, variables }, token);
  const data = (r: any) => {
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    return r.data;
  };
  const err = (r: any, code: string) =>
    assert.equal(r.errors?.[0]?.extensions?.code, code, JSON.stringify(r));
  const f = await seedFieldDay(fixture, tenant);
  const device = (
    await post('/v1/field/snapshot', { installKey: uid(), platform: 'ios', locale: 'en' }, ownerToken)
  ).deviceId as string;
  const view =
    '{terminalEnrollments{gateway{id suggestedLocation suggestedReader simulation} devices{deviceId revision approved pending}}}';
  const save =
    'mutation($input:TerminalEnrollmentInput!){saveTerminalEnrollment(input:$input){deviceId revision approved mode gatewayId}}';
  const revoke =
    'mutation($input:RevokeTerminalEnrollmentInput!){revokeTerminalEnrollment(input:$input){deviceId revision approved}}';
  assert.equal(data(await query(ownerToken, view)).terminalEnrollments.gateway, null);
  err(await query(fieldToken, view), 'FORBIDDEN');
  assert.equal(data(await query(fieldToken, '{terminalEnrollmentAccess}')).terminalEnrollmentAccess, false);
  await fixture.query(
    "INSERT INTO payment_gateways(id,tenant_id,provider,country,merchant_ref,credential_ref,enabled) VALUES($1,$2,'stripe_connect','US','acct_Enroll','simulator:local',true)",
    [gid, tenant],
  );
  const g = data(await query(adminToken, view)).terminalEnrollments.gateway;
  assert.equal(g.id, gid);
  assert(g.simulation);
  const i = {
    deviceId: device,
    commandId: uid(),
    expectedRevision: 0,
    mode: 'reader',
    model: 'iPhone 15',
    osVersion: '18.2',
    nfc: true,
    locationRef: g.suggestedLocation,
    readerRef: g.suggestedReader,
  };
  await t.test('admin validation and atomic audit replay', async () => {
    err(await query(fieldToken, save, { input: i }), 'FORBIDDEN');
    err(await query(guestToken, save, { input: i }), 'NOT_FOUND');
    await fixture.query(
      "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,scope,changed_by) VALUES($1,$2,'settings','configure','deny','all',$3)",
      [tenant, admin, owner],
    );
    err(await query(adminToken, save, { input: i }), 'FORBIDDEN');
    err(await query(adminToken, view), 'FORBIDDEN');
    await fixture.query('DELETE FROM member_permissions WHERE tenant_id=$1 AND member_id=$2', [
      tenant,
      admin,
    ]);
    err(await query(ownerToken, save, { input: { ...i, locationRef: 'tml_simSomeoneElse' } }), 'UNAVAILABLE');
    err(
      await query(ownerToken, save, { input: { ...i, mode: 'tap', model: 'iPad', readerRef: null } }),
      'INVALID_INPUT',
    );
    const [a, b] = await Promise.all([
      query(adminToken, save, { input: i }),
      query(adminToken, save, { input: i }),
    ]);
    assert.deepEqual(data(a).saveTerminalEnrollment, data(b).saveTerminalEnrollment);
    assert.deepEqual(a.data.saveTerminalEnrollment, {
      deviceId: device,
      revision: 1,
      approved: true,
      mode: 'reader',
      gatewayId: gid,
    });
    err(await query(ownerToken, save, { input: i }), 'CONFLICT');
    err(await query(adminToken, save, { input: { ...i, model: 'iPhone 16' } }), 'CONFLICT');
    const audit = (
      await fixture.query(
        'SELECT actor_id,safe_diff FROM audit_events WHERE tenant_id=$1 AND request_id=$2',
        [tenant, i.commandId],
      )
    ).rows;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_id, admin);
    assert.equal(audit[0].safe_diff.before.approved, false);
    assert.equal(audit[0].safe_diff.after.approved, true);
    assert.equal(audit[0].safe_diff.readerChanged, true);
    assert.doesNotMatch(JSON.stringify(audit[0].safe_diff), /tml_|tmr_|credential|acct_/);
  });
  await t.test(
    'an unfinished collection blocks re-enrollment and revocation and a settled device can be revoked',
    async () => {
      const invoice = uid();
      await fixture.query(
        "INSERT INTO invoices(tenant_id,id,number,client_id,property_id,state,currency,issued_on,subtotal_minor) VALUES($1,$2,'TE-100',$3,$4,'issued','USD',current_date,1234)",
        [tenant, invoice, f.client, f.property],
      );
      await fixture.query(
        "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'local')",
        [tenant, invoice, f.job],
      );
      await fixture.query(
        "INSERT INTO terminal_sim_rules(tenant_id,device_id,outcome,available_at) VALUES($1,$2,'delay',now()+interval '1 day')",
        [tenant, device],
      );
      const path = '/v1/field/visits/' + f.today.id + '/card-present',
        pending = await post(path, { invoiceId: invoice, deviceId: device, commandId: uid() }, ownerToken);
      assert.equal(pending.status, 'processing');
      const r = { deviceId: device, expectedRevision: 1, commandId: uid() };
      err(await query(ownerToken, revoke, { input: r }), 'CONFLICT');
      err(
        await query(ownerToken, save, { input: { ...i, expectedRevision: 1, commandId: uid() } }),
        'CONFLICT',
      );
      await assert.rejects(
        fixture.query(
          'UPDATE field_terminal_devices SET approved=false WHERE tenant_id=$1 AND device_id=$2',
          [tenant, device],
        ),
        /pending terminal/,
      );
      await fixture.query(
        "UPDATE terminal_sim_intents SET settles_at=now()-interval '1 minute' WHERE tenant_id=$1",
        [tenant],
      );
      const collected = await post(path + '/' + pending.id + '/refresh', {}, ownerToken);
      assert.equal(collected.status, 'succeeded');
      const response = data(await query(ownerToken, revoke, { input: r })).revokeTerminalEnrollment;
      assert.equal(response.approved, false);
      assert.equal(response.revision, 2);
      assert.deepEqual(
        data(await query(ownerToken, revoke, { input: r })).revokeTerminalEnrollment,
        response,
      );
      const eligible = await fetch(
        origin + '/v1/field/visits/' + f.today.id + '/collectible-invoices?deviceId=' + device,
        { headers: { authorization: 'Bearer ' + ownerToken } },
      );
      assert.equal(((await eligible.json()) as { eligible: boolean }).eligible, false);
      const reason = (
        await fixture.query(
          "SELECT count(*)::int c FROM audit_events WHERE tenant_id=$1 AND event_type='terminal.revoked'",
          [tenant],
        )
      ).rows[0];
      assert.equal(reason.c, 1);
    },
  );
  await t.test(
    'production merchant verification rechecks the merchant at commit and rejects disabled devices',
    async () => {
      const old = globalThis.fetch,
        secret = 'FSM_STRIPE_SECRET_KEY_ENROLL_TEST';
      process.env[secret] = 'test-only';
      await fixture.query('UPDATE payment_gateways SET credential_ref=$2 WHERE tenant_id=$1', [
        tenant,
        'env:' + secret,
      ]);
      const calls: string[] = [];
      globalThis.fetch = async (url, init) => {
        const target = new URL(url instanceof Request ? url.url : url.toString());
        if (target.hostname !== 'api.stripe.com') return old(url, init);
        const h = new Headers(init?.headers);
        assert.equal(h.get('Stripe-Account'), 'acct_Enroll');
        assert.equal(h.get('Authorization'), 'Bearer test-only');
        calls.push(target.pathname);
        if (target.pathname === '/v1/terminal/locations/tml_A') return Response.json({ id: 'tml_A' });
        if (target.pathname === '/v1/terminal/readers/tmr_A')
          return Response.json({ id: 'tmr_A', location: 'tml_A' });
        if (target.pathname === '/v1/terminal/readers/tmr_B')
          return Response.json({ id: 'tmr_B', location: 'tml_Foreign' });
        if (target.pathname === '/v1/terminal/locations/tml_C') {
          await fixture.query('UPDATE payment_gateways SET enabled=false WHERE tenant_id=$1 AND id=$2', [
            tenant,
            gid,
          ]);
          return Response.json({ id: 'tml_C' });
        }
        throw new Error('Unexpected external terminal call');
      };
      try {
        const prod = {
          ...i,
          expectedRevision: 2,
          commandId: uid(),
          locationRef: 'tml_A',
          readerRef: 'tmr_B',
        };
        err(await query(ownerToken, save, { input: prod }), 'UNAVAILABLE');
        assert(
          data(await query(ownerToken, save, { input: { ...prod, readerRef: 'tmr_A' } }))
            .saveTerminalEnrollment.approved,
        );
        assert.ok(calls.includes('/v1/terminal/readers/tmr_A'));
        const race = {
          ...i,
          mode: 'tap',
          readerRef: null,
          locationRef: 'tml_C',
          expectedRevision: 3,
          commandId: uid(),
        };
        err(await query(ownerToken, save, { input: race }), 'CONFLICT');
        const eligibility = async () => {
          const r = await old(
            origin + '/v1/field/visits/' + f.today.id + '/collectible-invoices?deviceId=' + device,
            { headers: { authorization: 'Bearer ' + ownerToken } },
          );
          assert.equal(r.status, 200);
          return ((await r.json()) as { eligible: boolean }).eligible;
        };
        assert.equal(await eligibility(), false);
        const newGateway = uid();
        await fixture.query(
          "INSERT INTO payment_gateways(id,tenant_id,provider,country,merchant_ref,credential_ref,enabled) VALUES($1,$2,'stripe_connect','US','acct_Replacement','simulator:replacement',true)",
          [newGateway, tenant],
        );
        assert.equal(await eligibility(), false, 'A replacement merchant must verify the device afresh.');
        await fixture.query('UPDATE payment_gateways SET enabled=false WHERE tenant_id=$1 AND id=$2', [
          tenant,
          newGateway,
        ]);
        await fixture.query('UPDATE payment_gateways SET enabled=true WHERE tenant_id=$1 AND id=$2', [
          tenant,
          gid,
        ]);
        assert.equal(await eligibility(), true);
        await fixture.query('UPDATE field_devices SET revoked_at=now() WHERE tenant_id=$1 AND id=$2', [
          tenant,
          device,
        ]);
        assert.equal(await eligibility(), false);
        err(await query(ownerToken, save, { input: race }), 'CONFLICT');
        await fixture.query('UPDATE field_devices SET revoked_at=NULL WHERE tenant_id=$1 AND id=$2', [
          tenant,
          device,
        ]);
        await fixture.query(
          "UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=$1 AND id=$2",
          [tenant, owner],
        );
        await fixture.query("UPDATE members SET role_key='owner' WHERE tenant_id=$1 AND id=$2", [
          tenant,
          admin,
        ]);
        const inactive = await old(origin + '/v1/field/visits/' + f.today.id + '/card-present', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
          body: JSON.stringify({ invoiceId: uid(), deviceId: device, commandId: uid() }),
        });
        assert.equal(inactive.status, 401);
      } finally {
        globalThis.fetch = old;
        delete process.env[secret];
      }
    },
  );
});
