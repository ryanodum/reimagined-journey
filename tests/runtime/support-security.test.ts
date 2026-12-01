import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { availability } from '../../packages/domains/src/support-desk.ts';
import { drainSecurityRecovery } from '../../packages/domains/src/account-security.ts';
test('Case-scoped support preview, assisted import, verified owner payout, remembered login and single-use recovery', async (t) => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    pool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_TEST_DATABASE_URL,
      options: '-c role=fsm_worker_runtime',
    });
  const app = await buildServer({ appPool: pool, identityPool: identity }),
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await app.close();
    await Promise.all([admin.end(), pool.end(), identity.end(), worker.end()]);
  });
  const workspace = id(),
    other = id(),
    password = 'qa-' + id(),
    newPassword = 'new-' + id(),
    hash = await hashPassword(password),
    q = (sql: string, args: unknown[]) => admin.query(sql, args);
  async function http(path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) {
    const r = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await r.text();
    return { status: r.status, data: raw ? JSON.parse(raw) : null };
  }
  const accounts: Record<string, { id: string; ident: string; email: string; token: string }> = {};
  for (const tenant of [workspace, other]) {
    await q("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Support fixture','US','USD')", [
      tenant,
    ]);
    await q(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,0,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),44500)",
      [tenant],
    );
  }
  for (const [name, tenant, role] of [
    ['owner', workspace, 'owner'],
    ['admin', workspace, 'admin'],
    ['field_crew', workspace, 'field_crew'],
    ['other', other, 'owner'],
  ]) {
    const ident = id(),
      member = id(),
      email = ident + '@security.test';
    await q('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [ident, email, hash]);
    await q(
      "INSERT INTO members(tenant_id,id,identity_id,role_key,display_name,state) VALUES($1,$2,$3,$4,$4,'active')",
      [tenant, member, ident, role],
    );
    const r = await http('/v1/session/login', { tenantId: tenant, email, password });
    assert.equal(r.status, 200);
    accounts[name] = { id: member, email, ident, token: r.data.accessToken };
  }
  const g = async (query: string, variables = {}, name = 'owner', denied = false) => {
    const result = await http('/api/graphql/2026-11-01', { query, variables }, accounts[name].token);
    assert.equal(result.status, 200);
    if (denied) {
      assert.ok(result.data.errors, query);
      return null;
    }
    assert.equal(result.data.errors, undefined, JSON.stringify({ name, query, errors: result.data.errors }));
    return Object.values(result.data.data)[0] as any;
  };
  assert.equal(availability(new Date('2026-07-06T11:00:00Z')).live, true);
  assert.equal(availability(new Date('2026-12-07T11:00:00Z')).live, false);
  assert.equal(availability(new Date('2026-07-07T01:30:00Z')).live, false);
  const secure = await buildServer({ appPool: pool, identityPool: identity, requireTls: true });
  const refused = await secure.inject({
    method: 'POST',
    url: '/v1/credential/recover',
    headers: { 'x-forwarded-proto': 'https' },
    payload: { tenantId: workspace, email: accounts.owner.email },
  });
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.json().error.code, 'tls_required');
  await secure.close();
  const desk = await g('{supportAvailability}');
  assert.equal(desk.plan, 'Plus');
  assert.equal(desk.canGrant, true);
  assert.equal((await g('{supportAvailability}', {}, 'field_crew')).canGrant, false);
  const open = (queue: string, summary: string, role = 'owner') =>
    g(
      'mutation($i:SupportCaseInput!){openSupportCase(input:$i)}',
      { i: { queue, summary, channel: 'chat' } },
      role,
    );
  const priority = await open('priority', 'Priority assignment'),
    training = await open('onboarding', 'Train field crew'),
    migration = await open('migration', 'Map contacts'),
    tour = await open('api_specialist', 'Investigate schema');
  const operator = id(),
    operatorEmail = operator + '@security.test',
    second = id();
  for (const [ident, email] of [
    [operator, operatorEmail],
    [second, second + '@security.test'],
  ]) {
    await q('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [ident, email, hash]);
    await q(
      "INSERT INTO fsm.support_operators(identity_id,display_name,queues) VALUES($1,'Support specialist',ARRAY['priority','standard','onboarding','migration','api_specialist'])",
      [ident],
    );
  }
  const session = await http('/v1/support/login', { email: operatorEmail, password });
  assert.equal(session.status, 200);
  const operatorToken = session.data.accessToken,
    operator2 = (await http('/v1/support/login', { email: second + '@security.test', password })).data
      .accessToken;
  assert.equal((await http('/v1/support/login', { email: accounts.owner.email, password })).status, 401);
  for (let i = 0; i < 4; i++) {
    const claimed = await http('/v1/support/claim', {}, operatorToken);
    assert.equal(claimed.status, 200, JSON.stringify(claimed));
    if (!i) assert.equal(claimed.data.id, priority.id);
  }
  await q(`INSERT INTO support_cases(tenant_id,requester_id,channel,queue,summary,status,assigned_specialist,created_at)
    SELECT $1,$2,'chat','priority','Newer case','closed',$3,clock_timestamp()+n*interval '1 microsecond'
    FROM generate_series(1,500)n`, [workspace, accounts.owner.id, operator]);
  assert.equal((await http('/v1/support/cases/' + priority.id, undefined, operatorToken)).status, 200);
  const newest = (await http('/v1/support/cases', undefined, operatorToken)).data;
  assert.equal(newest.length, 500);
  const cursor = new URLSearchParams({ before: newest[499].sort_time, beforeId: newest[499].id });
  const older = (await http('/v1/support/cases?' + cursor, undefined, operatorToken)).data;
  assert.ok(older.some((item: {id:string}) => item.id === priority.id));
  assert.equal((await http('/v1/support/cases?limit=600', undefined, operatorToken)).status, 400);
  assert.equal((await http('/v1/support/cases/' + priority.id, undefined, operator2)).status, 404);
  assert.equal((await http('/v1/support/cases/' + priority.id, undefined, accounts.owner.token)).status, 401);
  const action = (c: string, op: string, body: unknown) =>
    http('/v1/support/cases/' + c + '/' + op, body, operatorToken);
  assert.equal((await action(priority.id, 'preview/start', { grantId: id() })).status, 403);
  const grant = (mins: number, role = 'admin', reject = false) =>
    g(
      'mutation($i:SupportAccessInput!){approveSupportAccess(input:$i)}',
      { i: { caseId: priority.id, actions: ['preview.account'], minutes: mins } },
      role,
      reject,
    );
  await grant(30, 'field_crew', true);
  await grant(30, 'other', true);
  const consent = await grant(30),
    preview = (await action(priority.id, 'preview/start', { grantId: consent.id })).data;
  assert.equal(
    (await action(priority.id, 'preview/read', { previewToken: preview.token, section: 'preview.account' }))
      .data.readOnly,
    true,
  );
  assert.equal(
    (await action(priority.id, 'preview/read', { previewToken: preview.token, section: 'preview.clients' }))
      .status,
    403,
  );
  assert.equal((await action(priority.id, 'delete-client', { id: id() })).status, 403);
  await g('mutation($c:ID!){revokeSupportAccess(caseId:$c)}', { c: priority.id });
  assert.equal(
    (await action(priority.id, 'preview/read', { previewToken: preview.token, section: 'preview.account' }))
      .status,
    403,
  );
  const expired = await grant(1);
  const old = (await action(priority.id, 'preview/start', { grantId: expired.id })).data;
  await q(
    "UPDATE support_grants SET issued_at=now()-interval '3 minutes',expires_at=now()-interval '1 minute' WHERE tenant_id=$1 AND id=$2",
    [workspace, expired.id],
  );
  assert.equal(
    (await action(priority.id, 'preview/read', { previewToken: old.token, section: 'preview.account' }))
      .status,
    403,
  );
  await g('mutation($c:ID!){messageSupportCase(id:$c,body:"Details supplied")}', $c(priority.id));
  assert.equal((await action(priority.id, 'message', { body: 'Investigating' })).status, 200);
  const caseDetail = await g('query($c:ID!){supportCase(id:$c)}', $c(priority.id));
  assert.equal(caseDetail.messages.length, 2);
  assert.equal(caseDetail.audit.filter((x: any) => x.outcome === 'allowed').length, 1);
  assert.ok(caseDetail.audit.filter((x: any) => x.outcome === 'denied').length >= 4);
  const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString();
  const firstSlot = day(1);
  const bookTraining = (caseId: string, startsAt: string) =>
    g('mutation($i:SupportTrainingInput!){scheduleDedicatedOnboarding(input:$i)}', {
      i: { caseId, startsAt, minutes: 60 },
    });
  const trainingIds: string[] = [];
  for (let n = 1; n <= 4; n++)
    trainingIds.push((await bookTraining(training.id, n === 1 ? firstSlot : day(n))).id);
  await q("UPDATE subscriptions SET plan='Connect' WHERE tenant_id=$1", [workspace]);
  await g(
    'mutation($i:SupportTrainingInput!){scheduleDedicatedOnboarding(input:$i)}',
    { i: { caseId: training.id, startsAt: day(5), minutes: 30 } },
    'owner',
    true,
  );
  await g('mutation{openPriorityCase(summary:"Restricted",channel:"phone")}', {}, 'owner', true);
  const completion = await action(training.id, 'training', { sessionId: trainingIds[3], status: 'completed' });
  assert.equal(completion.status, 200);
  const closed = await Promise.all([action(training.id, 'close', {}), action(training.id, 'close', {})]);
  const sessions = (await g('query($c:ID!){supportCase(id:$c)}', $c(training.id))).training;
  assert.deepEqual(
    sessions.map((session: { status: string }) => session.status).sort(),
    ['canceled', 'canceled', 'canceled', 'completed'],
  );
  assert.deepEqual(closed.map((response) => response.status), [200, 200]);
  const nextTraining = await open('onboarding', 'Remaining allowance');
  assert.equal((await http('/v1/support/claim', {}, operatorToken)).data.id, nextTraining.id);
  assert.ok((await bookTraining(nextTraining.id, firstSlot)).id);
  // Reconstruct a reservation left by the previous release and apply the forward repair.
  await q("UPDATE onboarding_sessions SET status='scheduled' WHERE tenant_id=$1 AND id=$2", [
    workspace, trainingIds[1],
  ]);
  const repair = await readFile(new URL('../../db/190-support-case-sessions.sql', import.meta.url), 'utf8');
  assert.equal((await admin.query(repair)).rowCount, 1);
  assert.equal((await admin.query(repair)).rowCount, 0);
  await q("UPDATE subscriptions SET plan='Plus' WHERE tenant_id=$1", [workspace]);
  const scheduled = await g('mutation($i:SupportTrainingInput!){bookApiSpecialistTour(input:$i)}', {
    i: { caseId: tour.id, startsAt: day(6), minutes: 30 },
  });
  assert.equal(
    (await action(tour.id, 'training', { sessionId: scheduled.id, status: 'completed' })).status,
    200,
  );
  assert.ok(
    (
      await g('mutation($c:ID!,$s:ID!){connectTourSandbox(caseId:$c,sessionId:$s)}', {
        c: tour.id,
        s: scheduled.id,
      })
    ).id,
  );
  const file = Buffer.from('Customer label\nCase import customer\n').toString('base64'),
    staged = await g('mutation($i:AssistedFile!){stageAssistedImport(input:$i)}', {
      i: { caseId: migration.id, format: 'csv', contentBase64: file },
    });
  assert.ok(staged.error);
  const map = await action(migration.id, 'map-import', {
    importId: staged.id,
    mapping: [{ header: 'Customer label', field: 'displayName' }],
  });
  assert.equal(map.data.staged, 1, JSON.stringify(map));
  assert.equal(map.data.rejected, 0);
  const approved = await g('mutation($c:ID!,$i:ID!){approveAssistedImport(caseId:$c,importId:$i)}', {
    c: migration.id,
    i: staged.id,
  });
  assert.equal(approved.createdCount, 1);
  const exp = 'mutation($c:ID!,$r:ID!){ownerSupportExport(caseId:$c,requestId:$r,format:"csv")}';
  await g(exp, { c: migration.id, r: id() }, 'admin', true);
  assert.match(
    Buffer.from((await g(exp, { c: migration.id, r: id() })).files[0].contentBase64, 'base64').toString(),
    /Case import customer/,
  );
  await q("UPDATE subscriptions SET plan='Connect' WHERE tenant_id=$1", [other]);
  const allowanceCase = await open('onboarding', 'Onboarding allowance', 'other');
  assert.equal((await http('/v1/support/claim', {}, operatorToken)).data.id, allowanceCase.id);
  const allowance = async (n: number, minutes: number, denied = false) =>
    g(
      'mutation($i:SupportTrainingInput!){reserveOnboardingAllowance(input:$i)}',
      { i: { caseId: allowanceCase.id, startsAt: day(n), minutes } },
      'other',
      denied,
    );
  assert.ok((await allowance(15, 90)).id);
  await allowance(16, 45, true);
  assert.ok((await allowance(16, 30)).id);
  await allowance(17, 15, true);
  await q("UPDATE subscriptions SET plan='Grow' WHERE tenant_id=$1", [other]);
  assert.ok((await allowance(17, 60)).id);
  await allowance(18, 15, true);
  await q("UPDATE subscriptions SET plan='Plus' WHERE tenant_id=$1", [other]);
  const gateway = id();
  await q(
    "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:wallet','acct_local',true)",
    [workspace, gateway],
  );
  assert.equal((await g('{securityStatus}')).phone, null);
  assert.equal((await http('/v1/security/enroll',{phone:'invalid',password},accounts.owner.token)).status,400);
  const priorMode=process.env.FSM_SECURITY_SMS_MODE;
  process.env.FSM_SECURITY_SMS_MODE='disabled-test-rail';
  try {assert.equal((await http('/v1/security/enroll',{phone:'+15550101999',password},accounts.owner.token)).status,503);}
  finally {if(priorMode===undefined)delete process.env.FSM_SECURITY_SMS_MODE;else process.env.FSM_SECURITY_SMS_MODE=priorMode;}
  for(let n=0;n<5;n++)assert.equal((await http('/v1/security/enroll',{phone:'+15550101111',password},accounts.owner.token)).status,200);
  assert.equal((await http('/v1/security/enroll',{phone:'+15550101111',password},accounts.owner.token)).status,429);
  await q("UPDATE auth_challenges SET expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND purpose='enroll'",[workspace]);
  const phone = '+15550101111',
    enroll = await http('/v1/security/enroll', { phone, password }, accounts.owner.token);
  assert.equal(enroll.status, 200, JSON.stringify(enroll));
  const otp = async (handle: string) => {
    const r = (
      await q('SELECT body FROM security_sms_mailbox WHERE tenant_id=$1 AND id=$2', [
        workspace,
        handle.split('.')[1],
      ])
    ).rows[0];
    assert.ok(r);
    return /\d{6}/.exec(r.body)![0];
  };
  const confirm = 'mutation($i:OwnerVerificationInput!){verifyOwnerChallenge(input:$i)}',
    code = await otp(enroll.data.handle);
  await g(confirm, { i: { handle: enroll.data.handle, code } }, 'admin', true);
  const initialBackup=(await g(confirm, { i: { handle: enroll.data.handle, code } })).recoveryCode;
  assert.equal(initialBackup.length,43);
  await g(confirm, { i: { handle: enroll.data.handle, code } }, 'owner', true);
  const encrypted = (
    await q('SELECT phone_ciphertext FROM security_factors WHERE tenant_id=$1 AND member_id=$2', [
      workspace,
      accounts.owner.id,
    ])
  ).rows[0].phone_ciphertext as Buffer;
  assert.equal(encrypted.includes(Buffer.from(phone)), false);
  const payout = await g('mutation{issuePayoutVerification(schedule:"weekly")}');
  const pcode = await otp(payout.handle);
  await g(confirm, { i: { handle: payout.handle, code: pcode, schedule: 'daily' } }, 'owner', true);
  assert.equal(
    (await g(confirm, { i: { handle: payout.handle, code: pcode, schedule: 'weekly' } })).verified,
    true,
  );
  const login = () =>
    http('/v1/session/login', { tenantId: workspace, email: accounts.owner.email, password });
  const expiredLogin=await login();
  const expiredCode=await otp(expiredLogin.data.handle);
  await q("UPDATE auth_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2",[workspace,expiredLogin.data.handle.split('.')[1]]);
  assert.equal((await http('/v1/security/confirm-login',{handle:expiredLogin.data.handle,code:expiredCode})).status,403);
  const exhausted=await login(),correct=await otp(exhausted.data.handle);
  for(let attempt=0;attempt<5;attempt++) {
    assert.equal((await http('/v1/security/confirm-login',{handle:exhausted.data.handle,code:correct==='000001'?'000002':'000001'})).status,403);
  }
  assert.equal((await http('/v1/security/confirm-login',{handle:exhausted.data.handle,code:correct})).status,403);
  const challenge = await login();
  assert.equal(challenge.status, 202);
  assert.equal(challenge.data.accessToken, undefined);
  const lc = await otp(challenge.data.handle);
  const invalid = lc === '000000' ? '000001' : '000000';
  assert.equal(
    (await http('/v1/security/confirm-login', { handle: challenge.data.handle, code: invalid })).status,
    403,
  );
  const trusted = await http('/v1/security/confirm-login', {
    handle: challenge.data.handle,
    code: lc,
    remember: true,
  });
  assert.equal(trusted.status, 200);
  assert.ok(trusted.data.deviceProof);
  assert.equal(
    (await http('/v1/security/confirm-login', { handle: challenge.data.handle, code: lc })).status,
    403,
  );
  assert.equal(
    (
      await http(
        '/v1/session/login',
        { tenantId: workspace, email: accounts.owner.email, password },
        undefined,
        { 'x-fieldwork-device-trust': trusted.data.deviceProof },
      )
    ).status,
    200,
  );
  const contract = id();
  for (const tenant of [workspace, other]) {
    await q(
      "INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during) VALUES($1,$2,'linked_accounts',tstzrange(now()-interval '1 day',NULL))",
      [tenant, contract],
    );
  }
  await q(
    "INSERT INTO members(tenant_id,id,identity_id,role_key,display_name,state) VALUES($1,$2,$3,'admin','Multi-location admin','active')",
    [other, id(), accounts.owner.ident],
  );
  const source = await http('/v1/session/switch-location', { tenantId: other }, accounts.owner.token);
  assert.equal(source.status, 200, JSON.stringify(source.data));
  assert.ok(source.data.accessToken);
  const location = await http(
    '/v1/session/switch-location',
    { tenantId: workspace },
    source.data.accessToken,
  );
  assert.equal(location.status, 202, JSON.stringify(location.data));
  assert.equal(location.data.accessToken, undefined);
  const switched = await http('/v1/security/confirm-login', {
    handle: location.data.handle,
    code: await otp(location.data.handle),
  });
  assert.equal((await http('/v1/me', undefined, switched.data.accessToken)).data.tenantId, workspace);
  const gqlSwitch = await http(
    '/api/graphql/2026-11-01',
    {
      query:
        'mutation($tenant:ID!){switchBusinessAccount(tenantId:$tenant){tenantId accessToken verificationRequired handle}}',
      variables: { tenant: workspace },
    },
    source.data.accessToken,
  );
  assert.ok(gqlSwitch.data.data?.switchBusinessAccount?.verificationRequired, JSON.stringify(gqlSwitch.data));
  assert.equal(gqlSwitch.data.data.switchBusinessAccount.accessToken, null);
  const rememberedSwitch = await http(
    '/v1/session/switch-location',
    { tenantId: workspace },
    source.data.accessToken,
    { 'x-fieldwork-device-trust': trusted.data.deviceProof },
  );
  assert.equal(rememberedSwitch.status, 200);
  const newPhone='+15550102222';
  const begin=await http('/v1/security/change-phone',{phone:newPhone,password},accounts.owner.token);
  assert.equal(begin.status,200);assert.equal(begin.data.maskedPhone,'•••1111');
  await g(confirm,{i:{handle:begin.data.handle,purpose:'phone_new',code:await otp(begin.data.handle)}},'owner',true);
  const next=await g(confirm,{i:{handle:begin.data.handle,purpose:'phone_old',code:await otp(begin.data.handle)}});
  assert.equal(next.maskedPhone,'•••2222');
  await g(confirm,{i:{handle:begin.data.handle,purpose:'phone_old',code:await otp(begin.data.handle)}},'owner',true);
  const rotated=await g(confirm,{i:{handle:next.handle,purpose:'phone_new',code:await otp(next.handle)}});
  assert(rotated.verified&&rotated.recoveryCode!==initialBackup);
  assert.equal((await http('/v1/me',undefined,trusted.data.accessToken)).status,401);
  await q("UPDATE auth_challenges SET expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND purpose='login'",[workspace]);
  const credentials={tenantId:workspace,email:accounts.owner.email,password};
  process.env.FSM_SECURITY_SMS_MODE='disabled-test-rail';
  try {assert.equal((await http('/v1/session/login',credentials)).status,503);}
  finally {if(priorMode===undefined)delete process.env.FSM_SECURITY_SMS_MODE;else process.env.FSM_SECURITY_SMS_MODE=priorMode;}
  const afterRotation=await http('/v1/session/login',credentials,undefined,{'x-fieldwork-device-trust':trusted.data.deviceProof});
  assert.equal(afterRotation.status,202);assert.equal(afterRotation.data.maskedPhone,'•••2222');
  const recovery={...credentials,phone:'+15550103333'};
  assert.equal((await http('/v1/security/recover-phone',{...recovery,recoveryCode:initialBackup})).status,403);
  const recovered=await http('/v1/security/recover-phone',{...recovery,recoveryCode:rotated.recoveryCode});
  assert.equal(recovered.status,200);assert.equal(recovered.data.maskedPhone,'•••3333');
  const proof={handle:recovered.data.handle,code:await otp(recovered.data.handle)};
  assert.equal((await http('/v1/security/confirm-recovered-phone',proof)).status,200);
  assert.equal((await http('/v1/security/confirm-recovered-phone',proof)).status,403);
  assert.equal((await http('/v1/security/recover-phone',{...recovery,phone:'+15550104444',recoveryCode:rotated.recoveryCode})).status,403);
  // Distinguish backing service unavailability from a rejected verification proof.
  const connect=pool.connect.bind(pool);pool.connect=(async()=>{throw new Error('Database unavailable');}) as typeof pool.connect;
  try {assert.equal((await http('/v1/security/confirm-login',{handle:afterRotation.data.handle,code:'123456'})).status,503);}
  finally {pool.connect=connect as typeof pool.connect;}
  const request = (email: string) => http('/v1/credential/recover', { tenantId: workspace, email });
  assert.deepEqual((await request('unknown@security.test')).data, (await request(accounts.owner.email)).data);
  assert.equal(await drainSecurityRecovery(worker, workspace), true);
  assert.equal(await drainSecurityRecovery(worker, workspace), true);
  const mailbox = (
    await q('SELECT recipient,body FROM security_recovery_mailbox WHERE tenant_id=$1', [workspace])
  ).rows;
  assert.equal(mailbox.length, 1);
  const token = new URLSearchParams(new URL(mailbox[0].body).hash.slice(1)).get('reset');
  assert.ok(token);
  const reset = await http('/api/identity/graphql/2026-11-01', {
    query: 'mutation($token:String!,$password:String!){resetPassword(token:$token,password:$password)}',
    variables: { token, password: newPassword },
  });
  assert.equal(reset.data.data?.resetPassword, true, JSON.stringify(reset.data));
  assert.equal((await http('/v1/credential/reset', { token, password: newPassword })).status, 400);
  assert.equal((await http('/v1/me', undefined, trusted.data.accessToken)).status, 401);
});
function $c(c: string) {
  return { c };
}
