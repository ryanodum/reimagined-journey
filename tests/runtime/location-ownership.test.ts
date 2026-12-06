import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';

test('Separate operators transfer only the selected location after fresh verification; retries cannot transfer twice', async (t) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool, identityPool });
  t.after(async () => {
    await api.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end()]);
  });
  const old = randomUUID(),
    next = randomUUID(),
    different = randomUUID(),
    branch = randomUUID(),
    sister = randomUUID();
  const secret = randomUUID(),
    hash = await hashPassword(secret);
  for (const id of [old, next, different])
    await fixture.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      id,
      id + '@example.test',
      hash,
    ]);
  for (const tenant of [branch, sister]) {
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,channel) VALUES($1,$2,'US','USD','franchise')",
      [tenant, 'Branch ' + tenant],
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent) VALUES($1,'Plus','paid','month_to_month',tstzrange(now()-interval '1 day',NULL),5,49000)",
      [tenant],
    );
  }
  async function person(tenant: string, id: string, role: string) {
    return (
      await fixture.query(
        "INSERT INTO members(tenant_id,identity_id,role_key,state,display_name,activated_at) VALUES($1,$2,$3,'active',$3,now()) RETURNING id",
        [tenant, id, role],
      )
    ).rows[0].id as string;
  }
  const previous = await person(branch, old, 'owner'),
    successor = await person(branch, next, 'manager'),
    other = await person(branch, different, 'admin');
  await person(sister, old, 'owner');
  const sisterMember = await person(sister, next, 'manager');
  const post = (url: string, body: object, token?: string) =>
    api.inject({
      method: 'POST',
      url,
      headers: token ? { authorization: 'Bearer ' + token } : {},
      payload: body,
    });
  const sign = async (tenant: string, id: string) =>
    (
      await post('/v1/session/login', { tenantId: tenant, email: id + '@example.test', password: secret })
    ).json().accessToken as string;
  const role = async (token: string) =>
    (await api.inject({ url: '/v1/me', headers: { authorization: 'Bearer ' + token } })).json().roleKey;
  const start = (body: object, token: string) => post('/v1/team/ownership/begin', body, token);
  const finish = (body: object, token: string) => post('/v1/team/ownership/confirm', body, token);
  const original = await sign(branch, old),
    recipient = await sign(branch, next),
    sibling = await sign(sister, old),
    otherSession = await sign(branch, old);
  await fixture.query(
    `INSERT INTO payment_gateways(tenant_id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,'stripe_connect','US','simulator:wallet','acct_test_transfer',true)`,
    [branch],
  );
  const challenge = await post('/v1/security/enroll', { phone: '+15550101333', password: secret }, original);
  assert.equal(challenge.statusCode, 200, challenge.body);
  const g = async (token: string, query: string, variables: object = {}) =>
    (await post('/api/graphql/2026-11-01', { query, variables }, token)).json();
  const otp = async (handle: string) =>
    /\d{6}/.exec(
      (
        await fixture.query('SELECT body FROM security_sms_mailbox WHERE tenant_id=$1 AND id=$2', [
          branch,
          handle.split('.')[1],
        ])
      ).rows[0].body,
    )![0];
  const confirmFactor = 'mutation($i:OwnerVerificationInput!){verifyOwnerChallenge(input:$i)}';
  const enrollment = challenge.json().handle;
  assert.ok(
    (await g(original, confirmFactor, { i: { handle: enrollment, code: await otp(enrollment) } })).data
      .verifyOwnerChallenge.verified,
  );
  const pending = (await g(original, 'mutation{issuePayoutVerification(schedule:"weekly")}')).data
    .issuePayoutVerification.handle;
  const payoutCode = await otp(pending);
  const command = { requestId: randomUUID(), successorId: successor };
  assert.equal((await start({ ...command, password: 'wrong' }, original)).statusCode, 403);
  assert.equal((await start({ ...command, password: secret }, recipient)).statusCode, 403);
  assert.equal(
    (await start({ ...command, successorId: sisterMember, password: secret }, original)).statusCode,
    409,
  );
  const expired = { requestId: randomUUID(), successorId: successor };
  await fixture.query("UPDATE members SET preferred_locale='es' WHERE tenant_id=$1 AND id=$2", [
    branch,
    previous,
  ]);
  assert.equal((await start({ ...expired, password: secret }, original)).statusCode, 200);
  const expiredMail = (
    await fixture.query(
      'SELECT body_text FROM fsm_hub_mail.local_ownership_mailbox WHERE tenant_id=$1 AND transfer_id=$2',
      [branch, expired.requestId],
    )
  ).rows[0].body_text;
  const expiredCode = /Código de verificación: ([0-9A-F]{32})/.exec(expiredMail)![1];
  await fixture.query(
    "UPDATE location_ownership_transfers SET issued_at=now()-interval '15 minutes',expires_at=now()-interval '5 minutes' WHERE tenant_id=$1 AND id=$2",
    [branch, expired.requestId],
  );
  assert.equal((await finish({ ...expired, code: expiredCode }, original)).statusCode, 409);
  await fixture.query("UPDATE members SET preferred_locale='en' WHERE tenant_id=$1 AND id=$2", [
    branch,
    previous,
  ]);
  for (const response of await Promise.all([
    start({ ...command, password: secret }, original),
    start({ ...command, password: secret }, original),
  ]))
    assert.equal(response.statusCode, 200, response.body);
  const mail = await fixture.query(
    'SELECT recipient,body_text FROM fsm_hub_mail.local_ownership_mailbox WHERE tenant_id=$1 AND transfer_id=$2',
    [branch, command.requestId],
  );
  assert.equal(mail.rowCount, 1);
  assert.equal(mail.rows[0].recipient, old + '@example.test');
  const code = /Verification code: ([0-9A-F]{32})/.exec(mail.rows[0].body_text)![1]!;
  assert.equal((await finish({ ...command, code: 'invalid' }, original)).statusCode, 403);
  assert.equal((await finish({ ...command, code }, sibling)).statusCode, 403);
  assert.equal((await finish({ ...command, code }, otherSession)).statusCode, 403);
  assert.equal((await finish({ ...command, successorId: other, code }, original)).statusCode, 403);
  const alternate = { requestId: randomUUID(), successorId: other, password: secret };
  assert.equal((await start(alternate, original)).statusCode, 200);
  for (const res of await Promise.all([
    finish({ ...command, code }, original),
    finish({ ...command, code }, original),
  ])) {
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { previousOwnerId: previous, ownerId: successor });
  }
  const obsolete = await g(original, confirmFactor, {
    i: { handle: pending, code: payoutCode, schedule: 'weekly' },
  });
  assert.equal(obsolete.errors[0].extensions.code, 'FORBIDDEN');
  assert.equal(
    (
      await fixture.query(
        "SELECT count(*)::int n FROM owner_payout_settings WHERE tenant_id=$1 AND schedule='weekly'",
        [branch],
      )
    ).rows[0].n,
    0,
  );
  assert.equal(await role(original), 'admin');
  assert.equal(await role(recipient), 'owner');
  assert.equal(await role(sibling), 'owner');
  assert.equal(
    (await start({ requestId: randomUUID(), successorId: other, password: secret }, original)).statusCode,
    403,
  );
  const config = async (token: string) =>
    (await post('/api/graphql/2026-11-01', { query: '{commercialAccount}' }, token)).json();
  assert.equal((await config(original)).errors[0].extensions.code, 'FORBIDDEN');
  assert.ok((await config(recipient)).data.commercialAccount);
  assert.ok((await config(sibling)).data.commercialAccount);
  assert.equal(
    (
      await fixture.query(
        "SELECT count(*)::int n FROM audit_events WHERE tenant_id=$1 AND event_type='workspace.ownership_transferred'",
        [branch],
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (
      await fixture.query(
        "SELECT count(*)::int n FROM members WHERE tenant_id=$1 AND role_key='owner' AND state='active'",
        [branch],
      )
    ).rows[0].n,
    1,
  );
  assert.ok(
    (
      await fixture.query(
        'SELECT cancelled_at FROM location_ownership_transfers WHERE tenant_id=$1 AND id=$2',
        [branch, alternate.requestId],
      )
    ).rows[0].cancelled_at,
  );
});
