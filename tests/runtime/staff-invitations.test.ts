import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';

test('EXT-010 bilingual staff invitation reserves a licensed seat and signs in only its intended membership', async (t) => {
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const server = await buildServer({ appPool, identityPool });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    await Promise.all([fixture.end(), appPool.end(), identityPool.end()]);
  });
  async function call(path: string, payload: unknown, access?: string) {
    const r = await fetch(origin + path, {
      method: payload === null ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        ...(access ? { authorization: 'Bearer ' + access } : {}),
      },
      body: payload === null ? undefined : JSON.stringify(payload),
    });
    return { status: r.status, json: await r.json() };
  }
  const sharedEmail = randomUUID() + '@example.test',
    ownerEmail = randomUUID() + '@example.test',
    ownerPw = 'Long owner invitation test secret',
    newPw = 'Nueva contraseña de prueba segura';
  const ownerId = (
    await fixture.query('INSERT INTO identities(email,password_hash) VALUES($1,$2) RETURNING id', [
      ownerEmail,
      await hashPassword(ownerPw),
    ])
  ).rows[0].id;
  async function account() {
    const id = randomUUID(),
      member = randomUUID();
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Acme Field Services','US','USD','UTC')",
      [id]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,1,'paid','month_to_month',tstzrange(now(),null,'[)'),9900)",
      [id]
    );
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Owner','owner','active',now())",
      [id, member, ownerId]
    );
    const response = await call('/v1/session/login', {
      tenantId: id,
      email: ownerEmail,
      password: ownerPw,
    });
    assert.equal(response.status, 200);
    return { id, access: response.json.accessToken as string };
  }
  const first = await account(),
    second = await account();
  const create = {
    commandId: randomUUID(),
    name: 'Rosa Vargas',
    email: sharedEmail,
    role: 'field_crew',
    locale: 'es',
  };
  async function mail(tenant: string, command: string) {
    const row = (
      await fixture.query(
        'SELECT subject,body_text FROM fsm_hub_mail.local_staff_mailbox WHERE tenant_id=$1 AND invitation_id=$2',
        [tenant, command]
      )
    ).rows[0];
    assert(row);
    return {
      subject: row.subject as string,
      token: row.body_text.match(/#[-a-f\d]{36}\.([A-Za-z0-9_-]{43})/)![1] as string,
    };
  }
  const issued = await call('/v1/team/invitations', create, first.access);
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  const roster=await call('/v1/team/invitations/list',{},first.access);
  assert.equal(roster.status,200);assert.equal(roster.json.total,2);assert.equal(roster.json.used,2);
  assert.equal(roster.json.invitations[0].email,sharedEmail);assert(!Object.hasOwn(roster.json.invitations[0],'token'));
  const replay = await call('/v1/team/invitations', create, first.access);
  assert.deepEqual(replay, issued);
  assert.equal(
    (await call('/v1/team/invitations', { ...create, locale: 'en' }, first.access)).status,
    409
  );
  const old = await mail(first.id, create.commandId);
  assert.match(old.subject, /Invitación al equipo/);
  assert.equal(
    (
      await call(
        '/v1/team/invitations',
        {
          ...create,
          commandId: randomUUID(),
          name: 'Extra',
          email: randomUUID() + '@example.test',
        },
        first.access
      )
    ).status,
    409
  );
  const resend = { ...create, commandId: randomUUID() };
  assert.equal((await call('/v1/team/invitations', resend, first.access)).status, 200);
  const latest = await mail(first.id, resend.commandId),
    claim = { tenantId: first.id, token: latest.token };
  assert.equal(
    (await call('/v1/team/invitations/preview', { ...claim, token: old.token })).status,
    404
  );
  assert.equal(
    (await call('/v1/team/invitations/preview', { ...claim, tenantId: second.id })).status,
    404
  );
  const preview = await call('/v1/team/invitations/preview', claim);
  assert.equal(preview.status, 200);
  assert.equal(preview.json.existingCredential, false);
  assert(!Object.hasOwn(preview.json, 'credential'));
  assert.equal(
    (await call('/v1/team/invitations/accept', { ...claim, password: 'short' })).status,
    400
  );
  const accepted = await call('/v1/team/invitations/accept', { ...claim, password: newPw });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(
    (await call('/v1/me', null, accepted.json.accessToken)).json.memberId,
    issued.json.memberId
  );
  assert.deepEqual(
    (await call('/v1/session/invited-language', null, accepted.json.accessToken)).json,
    { locale: 'es' }
  );
  assert.equal(
    (await call('/v1/team/invitations/accept', { ...claim, password: newPw })).status,
    404
  );
  assert.equal(
    (
      await call(
        '/v1/team/invitations',
        { ...create, commandId: randomUUID() },
        accepted.json.accessToken
      )
    ).status,
    403
  );
  const other = { ...create, commandId: randomUUID(), locale: 'en' };
  assert.equal((await call('/v1/team/invitations', other, second.access)).status, 200);
  const invitation = await mail(second.id, other.commandId);
  assert.match(invitation.subject, /Invitation to join/);
  const shared = { tenantId: second.id, token: invitation.token };
  assert.equal((await call('/v1/team/invitations/preview', shared)).json.existingCredential, true);
  assert.equal(
    (
      await call('/v1/team/invitations/accept', {
        ...shared,
        password: 'Other password attempting a reset',
      })
    ).status,
    403
  );
  const switched = await call('/v1/team/invitations/accept', { ...shared, password: newPw });
  assert.equal(switched.status, 200);
  assert.equal((await call('/v1/me', null, switched.json.accessToken)).json.tenantId, second.id);
  assert.equal((await call('/v1/me', null, accepted.json.accessToken)).json.tenantId, first.id);
  const revoke = await call(
    '/api/graphql/2026-11-01',
    {
      query: 'mutation($input:TeamStateInput!){deactivateTeamMember(input:$input){state}}',
      variables: { input: { memberId: issued.json.memberId, requestId: randomUUID() } },
    },
    first.access
  );
  assert.equal(revoke.json.data.deactivateTeamMember.state, 'deactivated');
  assert.equal((await call('/v1/me', null, accepted.json.accessToken)).status, 401);
  const again = {
    ...create,
    commandId: randomUUID(),
    email: randomUUID() + '@example.test',
    name: 'Fresh teammate',
  };
  const pending = await call('/v1/team/invitations', again, first.access);
  assert.equal(pending.status, 200);
  const pendingMail = await mail(first.id, again.commandId);
  await call(
    '/api/graphql/2026-11-01',
    {
      query: 'mutation($input:TeamStateInput!){deactivateTeamMember(input:$input){state}}',
      variables: { input: { memberId: pending.json.memberId, requestId: randomUUID() } },
    },
    first.access
  );
  assert.equal(
    (await call('/v1/team/invitations/preview', { tenantId: first.id, token: pendingMail.token }))
      .status,
    404
  );
  assert.deepEqual(
    (
      await fixture.query(
        'SELECT included_seats,extra_seats FROM subscriptions WHERE tenant_id=$1',
        [first.id]
      )
    ).rows,
    [{ included_seats: 1, extra_seats: 1 }]
  );
  assert.equal(
    (
      await fixture.query(
        "SELECT count(*)::int n FROM audit_events WHERE tenant_id=$1 AND event_type='member.invitation_accepted'",
        [first.id]
      )
    ).rows[0].n,
    1
  );
  const expiring={...create,commandId:randomUUID(),name:'Expired teammate',email:randomUUID()+'@example.test'};
  assert.equal((await call('/v1/team/invitations',expiring,first.access)).status,200);
  const stale=await mail(first.id,expiring.commandId);
  await fixture.query("UPDATE staff_invitations SET issued_at=now()-interval '8 days',expires_at=now()-interval '1 day' WHERE tenant_id=$1 AND id=$2",[first.id,expiring.commandId]);
  assert.equal((await call('/v1/team/invitations/preview',{tenantId:first.id,token:stale.token})).status,404);
  assert.equal((await call('/v1/team/invitations/list',{},first.access)).json.invitations[0].expired,true);
});
