import test from 'node:test';
import assert from 'node:assert/strict';
import {
  exchangeMarketing,
  marketingConsent,
  niceRefresh,
  ProductionMarketing,
  type MarketingDispatch,
} from '../../packages/connectors/src/partner-marketing-rails.ts';
test('NiceJob authorized company binding, person mapping and explicit campaign requests; SendJim Zapier handoff stays vendor-bound and never claims printed mail', async (t) => {
  const original = globalThis.fetch,
    priorKey = process.env.FSM_NICEJOB_CLIENT_ID,
    priorSecret = process.env.FSM_NICEJOB_CLIENT_SECRET;
  process.env.FSM_NICEJOB_CLIENT_ID = 'contract-client';
  process.env.FSM_NICEJOB_CLIENT_SECRET = 'contract-secret';
  t.after(() => {
    globalThis.fetch = original;
    for (const [k, v] of [
      ['FSM_NICEJOB_CLIENT_ID', priorKey],
      ['FSM_NICEJOB_CLIENT_SECRET', priorSecret],
    ])
      if (v === undefined) delete process.env[k!];
      else process.env[k!] = v;
  });
  const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  let reject = false;
  globalThis.fetch = async (url, opts = {}) => {
    assert.equal(opts.redirect, 'error');
    const u = String(url),
      body = opts.body ? JSON.parse(String(opts.body)) : {},
      headers = new Headers(opts.headers);
    calls.push({ url: u, body, headers });
    if (u === 'https://api.nicejob.com/oauth/token') {
      assert.equal(body.client_id, 'contract-client');
      assert.equal(body.client_secret, 'contract-secret');
      return Response.json(
        body.grant_type === 'authorization_code'
          ? { refresh_token: 'refresh-smoke' }
          : { access_token: 'company-token', expires_in: 86400 },
      );
    }
    if (u === 'https://hooks.zapier.com/hooks/catch/12456/test-hook/')
      return Response.json({ status: 'success', id: 'accepted-34' });
    assert.equal(headers.get('authorization'), 'Bearer company-token');
    if (reject) return Response.json({ data: null, error: { message: 'campaign is unavailable' } });
    const refs: Record<string, string> = {
      '/v2/company': 'company-scope-1',
      '/v2/people': 'person-mapped',
      '/v2/people/person-mapped': 'person-mapped',
      '/v2/campaign_enrollments': 'enrollment-51',
    };
    const ref = refs[new URL(u).pathname];
    assert.ok(ref);
    return Response.json({ data: { id: ref }, error: null });
  };
  const uri = 'https://staff.example.test/integrations/nicejob';
  const consent = new URL(marketingConsent('nicejob', uri, 'tenant-state')!);
  assert.equal(consent.origin, 'https://api.nicejob.com');
  assert.equal(consent.searchParams.get('state'), 'tenant-state');
  const cred = await exchangeMarketing(
    'nicejob',
    { code: 'authorized-code', account: 'different-user-input' },
    uri,
  );
  assert.equal(cred.account, 'company-scope-1');
  assert.equal(calls[0].body.code, 'authorized-code');
  assert.equal(calls[1].body.refresh_token, 'refresh-smoke');
  assert.equal((await niceRefresh('renew')).access, 'company-token');
  const rail = new ProductionMarketing('nicejob', cred);
  const payload: MarketingDispatch = {
    key: 'one-job',
    action: 'review',
    sourceId: 'job-source',
    template: 'campaign-selected',
    count: 1,
    person: {
      clientId: 'the-client',
      contactId: 'primary',
      name: 'Taylor Chen',
      email: 'taylor@example.test',
      phone: null,
      address: { line: '601 Cedar Lane', city: 'Austin', region: 'TX', postal: '78703', country: 'US' },
    },
  };
  const out = await rail.dispatch(payload);
  assert.equal(out.state, 'enrolled');
  assert.equal(calls.at(-1)?.body.campaign_id, 'campaign-selected');
  assert.equal(calls.at(-1)?.body.person_id, 'person-mapped');
  await rail.dispatch({ ...payload, key: 'later-job' }, out.personId);
  assert.ok(calls.some((c) => c.url.endsWith('/v2/people/person-mapped')));
  reject = true;
  await assert.rejects(rail.dispatch(payload), /rejected/);
  await assert.rejects(
    exchangeMarketing(
      'sendjim',
      { account: 'US office', secret: 'https://example.test/hooks/catch/12456/test' },
      uri,
    ),
  );
  const sj = await exchangeMarketing(
    'sendjim',
    { account: 'US office', secret: 'https://hooks.zapier.com/hooks/catch/12456/test-hook/' },
    uri,
  );
  const result = await new ProductionMarketing('sendjim', sj).dispatch({
    ...payload,
    action: 'neighbor_mail',
    count: 5,
    template: 'spring-card',
  });
  assert.equal(result.state, 'accepted');
  assert.equal(result.reference, 'accepted-34');
  assert.equal(calls.at(-1)?.body.neighbor_count, 5);
  assert.equal(calls.at(-1)?.body.event_id, 'one-job');
});
