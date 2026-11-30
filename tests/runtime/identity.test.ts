import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import {
  authenticate, hashPassword, IdentityError, issuePasswordResetForDelivery, login, resetPassword, revokeSession,
} from '../../packages/domains/src/identity.ts';

function fixturePool(environmentKey: string): Pool {
  const connectionString = process.env[environmentKey];
  if (!connectionString) throw new Error('Use npm run test:core to start an isolated PostgreSQL cluster');
  return new Pool({ connectionString, max: 2 });
}

test('tenant-bound password sessions and single-use recovery under restricted database roles', async t => {
  const admin = fixturePool('FSM_TEST_DATABASE_URL');
  const identity = fixturePool('FSM_IDENTITY_DATABASE_URL');
  const app = fixturePool('FSM_DATABASE_URL');
  t.after(async () => { await Promise.all([admin.end(), identity.end(), app.end()]); });
  const account = randomUUID();
  const branch = randomUUID();
  const other = randomUUID();
  const subject = randomUUID();
  const email = subject + '@identity.test';
  const password = 'initial long passphrase for membership';
  const replacement = 'different long passphrase through recovery';
  await admin.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES ($1,'North','US','USD'),($2,'South','US','USD'),($3,'East','US','USD')",
    [account, branch, other],
  );
  const before = await hashPassword(password);
  assert.notEqual(before, await hashPassword(password));
  await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [subject, email, before]);
  await admin.query(
    `INSERT INTO members(tenant_id, identity_id, display_name, role_key, state)
     VALUES ($1,$3,'Lee','admin','active'),($2,$3,'Lee','manager','active')`, [account, branch, subject],
  );

  await t.test('password and membership errors share one result and the API role cannot read credentials', async () => {
    await assert.rejects(app.query('SELECT password_hash FROM identities LIMIT 1'), { code: '42501' });
    await assert.rejects(identity.query('SELECT * FROM quotes LIMIT 1'), { code: '42501' });
    await assert.rejects(login(identity, { tenantId: account, email, password: 'incorrect' }), IdentityError);
    await assert.rejects(login(identity, { tenantId: account, email: 'absent@identity.test', password }), IdentityError);
    await assert.rejects(login(identity, { tenantId: other, email, password }), IdentityError);
  });

  const signIn = (tenantId: string) => login(identity, { email: '  ' + email.toUpperCase(), password, tenantId });
  const a = await signIn(account);
  const b = await signIn(branch);
  await t.test('bearer digests bind tenant and expiry, while logout is idempotent', async () => {
    const principal = await authenticate(identity, a.accessToken);
    assert.equal(principal.identityId, subject);
    assert.equal(principal.tenantId, account);
    assert.equal(principal.roleKey, 'admin');
    assert.equal((await authenticate(identity, b.accessToken)).roleKey, 'manager');
    const row = await admin.query(
      'SELECT access_digest,expires_at FROM access_sessions WHERE tenant_id=$1 AND id=$2', [account, principal.sessionId],
    );
    assert.deepEqual(row.rows[0].access_digest, createHash('sha256').update(a.accessToken).digest());
    assert.equal(row.rows[0].expires_at.getTime(), a.expiresAt.getTime());
    await assert.rejects(authenticate(identity, a.accessToken.replace(account, branch)), IdentityError);
    await revokeSession(identity, a.accessToken);
    await revokeSession(identity, a.accessToken);
    await assert.rejects(authenticate(identity, a.accessToken), IdentityError);
    assert.equal((await authenticate(identity, b.accessToken)).tenantId, branch);

    const short = await signIn(account);
    const expiring = await authenticate(identity, short.accessToken);
    await admin.query(
      "UPDATE access_sessions SET authenticated_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' WHERE id=$1",
      [expiring.sessionId],
    );
    await assert.rejects(authenticate(identity, short.accessToken), IdentityError);
  });

  const beforeReset = await signIn(account);
  await t.test('concurrent recovery consumes one token and invalidates every tenant session', async () => {
    assert.equal(await issuePasswordResetForDelivery(identity, 'missing@identity.test'), null);
    const mail = await issuePasswordResetForDelivery(identity, email);
    assert.ok(mail);
    assert.equal(mail.recipient, email);
    assert.equal(await issuePasswordResetForDelivery(identity, email), null);
    await assert.rejects(authenticate(identity, mail.resetToken), IdentityError);
    const raced = await Promise.allSettled([
      resetPassword(identity, mail.resetToken, replacement),
      resetPassword(identity, mail.resetToken, replacement),
    ]);
    assert.equal(raced.filter(request => request.status === 'fulfilled').length, 1);
    assert.ok(raced.some(request => request.status === 'rejected' && request.reason instanceof IdentityError));
    await assert.rejects(resetPassword(identity, mail.resetToken, replacement), IdentityError);
    await assert.rejects(authenticate(identity, b.accessToken), IdentityError);
    await assert.rejects(authenticate(identity, beforeReset.accessToken), IdentityError);
    await assert.rejects(signIn(account), IdentityError);
    assert.equal((await admin.query('SELECT session_generation FROM identities WHERE id=$1', [subject])).rows[0].session_generation, '2');
  });

  await t.test('membership deactivation revokes the current session and expired recovery leaves the credential valid', async () => {
    const success = await login(identity, { email, password: replacement, tenantId: account });
    const delivery = await issuePasswordResetForDelivery(identity, email);
    assert.ok(delivery);
    await admin.query('UPDATE credential_recovery SET expires_at=now() WHERE identity_id=$1 AND used_at IS NULL', [subject]);
    await assert.rejects(resetPassword(identity, delivery.resetToken, password), IdentityError);
    const principal = await authenticate(identity, success.accessToken);
    await admin.query("UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=$1 AND id=$2",
      [account, principal.memberId]);
    await assert.rejects(authenticate(identity, success.accessToken), IdentityError);
    await assert.rejects(login(identity, { email, password: replacement, tenantId: account }), IdentityError);
    await admin.query("UPDATE members SET state='active',deactivated_at=NULL WHERE tenant_id=$1 AND id=$2",
      [account, principal.memberId]);
    await assert.rejects(authenticate(identity, success.accessToken), IdentityError);
    const restored = await login(identity, { email, password: replacement, tenantId: account });
    await admin.query("UPDATE tenants SET access_state='closed' WHERE id=$1", [account]);
    await assert.rejects(authenticate(identity, restored.accessToken), IdentityError);
  });
});
