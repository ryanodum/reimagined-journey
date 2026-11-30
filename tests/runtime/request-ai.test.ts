import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { buildServer } from '../../services/api/src/server.ts';
import { drainRequestAi } from '../../services/worker/src/request-ai.ts';
import { drainQuoteDelivery } from '../../services/worker/src/quote-delivery.ts';
const id = randomUUID;
it('Request AI creates source-priced unsent drafts, suggests activation only after actual delivery, routes high-value alerts and archives eligible work by local date', async (test) => {
  const t = id(),
    m = id(),
    viewer = id(),
    client = id(),
    property = id(),
    contact = id(),
    fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    pool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_WORKER_DATABASE_URL ?? process.env.FSM_TEST_DATABASE_URL
    });
  const api = await buildServer({ appPool: pool, identityPool: identity });
  async function login(member: string, role: string) {
    const person = id(),
      token = 'fs1.' + t + '.' + randomBytes(32).toString('base64url');
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [person, person + '@example.test']);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,state,role_key) VALUES($1,$2,$3,$4,'active',$5)",
      [t, member, person, role, role]
    );
    await fixture.query(
      "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,access_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,gen_random_bytes(32),$4,'ai-drafting',1,now(),now()+interval '4 days')",
      [t, id(), member, createHash('sha256').update(token).digest()]
    );
    return token;
  }
  let owner = '';
  const request = (query: string, variables: object = {}, token = owner) =>
    api
      .inject({
        method: 'POST',
        url: '/api/graphql/2026-11-01',
        headers: { authorization: 'Bearer ' + token },
        payload: { query, variables }
      })
      .then((r) => r.json());
  const ok = async <T>(q: string, v: object = {}, token = owner): Promise<T> => {
    const r = await request(q, v, token);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    return r.data;
  };
  const mutate = async <T>(n: string, k: string, fields: string, i: object) =>
    (await ok<Record<string, T>>('mutation($i:' + k + '!){' + n + '(input:$i){' + fields + '}}', { i }))[n];
  const inquiry = async (summary: string, place: string | null = property) =>
    (
      await mutate<{ id: string }>('recordInquiry', 'RecordInquiryInput', 'id', {
        commandId: id(),
        clientId: client,
        propertyId: place,
        summary
      })
    ).id;
  const draft = async (r: string, templateId?: string) =>
    await mutate<{ id: string; quoteId: string; model: string; sources: { kind: string; id: string }[] }>(
      'draftQuoteFromRequest',
      'RequestAiDraftInput',
      'id quoteId model sources{kind id}',
      { requestId: r, commandId: id(), templateId }
    );
  const configure = async (rev: number, auto: boolean, threshold: string | null, days: number | null) =>
    mutate<{ revision: number }>('configureRequestAi', 'RequestAiSettingsInput', 'revision', {
      commandId: id(),
      expectedRevision: rev,
      autoDraft: auto,
      thresholdMinor: threshold,
      notifyMembers: threshold ? [viewer] : [],
      requestDays: days,
      quoteDays: days,
      approveChanges: true
    });
  async function time(at: string) {
    await fixture.query(
      'INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES($1,$2) ON CONFLICT(tenant_id) DO UPDATE SET as_of=excluded.as_of',
      [t, at]
    );
  }
  async function workerRun() {
    for (let n = 0; n < 15; n++) if (!(await drainRequestAi(worker, t))) break;
  }
  async function send(quoteId: string) {
    await mutate('sendQuote', 'SendQuoteInput', 'id', {
      quoteId,
      expectedRevision: 1,
      commandId: id(),
      contactId: contact,
      channel: 'email',
      includePdf: false,
      attachmentIds: [],
      reminderDays: []
    });
    for (let i = 0; i < 5; i++) if (!(await drainQuoteDelivery(worker, t))) break;
  }
  try {
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Request AI test','US','USD','America/Los_Angeles')",
      [t]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),4000)",
      [t]
    );
    owner = await login(m, 'owner');
    await fixture.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'person','Pam Rios',$3)",
      [t, client, m]
    );
    await fixture.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'21 Garden Street','Eugene','US')",
      [t, property, client]
    );
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access) VALUES($1,$2,$3,'Pam Rios',true)",
      [t, contact, client]
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
      [t, contact, client + '@example.test']
    );
    const start = new Date();
    const today = start.toISOString().slice(0, 10),
      asOf = (offset: number, hour: number) =>
        new Date(Date.parse(today + 'T00:00:00Z') + offset * 86400000 + hour * 3600000).toISOString();
    await time(asOf(0, 16));
    const unsourced = await inquiry('Spring pruning', null);
    assert.equal(
      (
        await request('mutation($i:RequestAiDraftInput!){draftQuoteFromRequest(input:$i){id}}', {
          i: { requestId: unsourced, commandId: id() }
        })
      ).errors[0].extensions.code,
      'FORBIDDEN'
    );
    await fixture.query("UPDATE subscriptions SET plan='Connect',included_seats=5 WHERE tenant_id=$1", [t]);
    const connectDraft = await draft(await inquiry('Repair an unfamiliar device'));
    assert.ok(connectDraft.quoteId);
    await fixture.query("UPDATE subscriptions SET plan='Plus',included_seats=5 WHERE tenant_id=$1", [t]);
    const manager = await login(viewer, 'manager');
    await assert.rejects(draft(unsourced), /INVALID_INPUT/);
    assert.equal(
      (await request('query{requestAiSetup{revision}}', {}, manager)).errors[0].extensions.code,
      'FORBIDDEN'
    );
    const base = await mutate<{ id: string; revision: number }>(
      'createQuote',
      'CreateQuoteInput',
      'id revision',
      {
        requestId: id(),
        clientId: client,
        propertyId: property,
        lines: [{ name: 'Pruning', quantity: '2', unitPriceMinor: '2500', unitCostMinor: '900' }]
      }
    );
    const template = await mutate<{ id: string }>('saveQuoteTemplate', 'SaveQuoteTemplateInput', 'id', {
      requestId: id(),
      quoteId: base.id,
      expectedRevision: base.revision,
      name: 'Pruning template'
    });
    const manual = [];
    for (let i = 0; i < 3; i++) {
      const r = await inquiry('Please arrange spring pruning'),
        proposal = await draft(r, template.id);
      manual.push(proposal.quoteId);
      assert.ok(proposal.sources.some((s) => s.kind === 'template' && s.id === template.id));
      assert.equal((await draft(r)).quoteId, proposal.quoteId);
      assert.equal(
        (
          await fixture.query('SELECT FROM quote_deliveries WHERE tenant_id=$1 AND quote_id=$2', [
            t,
            proposal.quoteId
          ])
        ).rowCount,
        0
      );
      await send(proposal.quoteId);
    }
    const setup = (
      await ok<{ requestAiSetup: { sentOneOff: number; suggestActivation: boolean } }>(
        'query{requestAiSetup{sentOneOff suggestActivation}}'
      )
    ).requestAiSetup;
    assert.deepEqual(setup, { sentOneOff: 3, suggestActivation: true });
    const oldProvider = process.env.FSM_REQUEST_AI_PROVIDER,
      oldKey = process.env.FSM_OPENAI_API_KEY;
    process.env.FSM_REQUEST_AI_PROVIDER = 'openai';
    process.env.FSM_OPENAI_API_KEY = 'local-contract-key';
    const r = await inquiry('Pruning template contract'),
      mock = test.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(String(url), 'https://api.openai.com/v1/chat/completions');
        assert.ok(init?.body);
        const payload = JSON.parse(String(init.body)),
          content = JSON.parse(payload.messages.at(-1).content);
        assert.equal(content.records[0].label, '0');
        assert.ok(content.records[0].value.includes('Pruning'));
        assert.ok(!content.records[0].value.includes('900'));
        assert.equal(payload.tools, undefined);
        return Response.json({
          choices: [
            { message: { content: JSON.stringify({ indexes: [0], message: 'Review the pruning scope.' }) } }
          ]
        });
      });
    try {
      const x = await draft(r, template.id);
      assert.match(x.model, /gpt/);
      assert.equal(
        (
          await fixture.query(
            'SELECT unit_price_minor::text amount FROM quote_lines WHERE tenant_id=$1 AND quote_id=$2',
            [t, x.quoteId]
          )
        ).rows[0].amount,
        '2500'
      );
    } finally {
      mock.mock.restore();
      if (oldProvider) process.env.FSM_REQUEST_AI_PROVIDER = oldProvider;
      else delete process.env.FSM_REQUEST_AI_PROVIDER;
      if (oldKey) process.env.FSM_OPENAI_API_KEY = oldKey;
      else delete process.env.FSM_OPENAI_API_KEY;
    }

    await configure(0, true, '5000', null);
    const equal = await inquiry('Pruning');
    await workerRun();
    assert.equal((await fixture.query('SELECT FROM quote_value_alerts WHERE tenant_id=$1', [t])).rowCount, 0);
    assert.equal(
      (
        await fixture.query(
          'SELECT count(*)::int n FROM ai_draft_proposals WHERE tenant_id=$1 AND request_id=$2',
          [t, equal]
        )
      ).rows[0].n,
      1
    );
    await configure(1, true, '4999', null);
    const valued = await inquiry('Pruning'),
      unpriced = await inquiry('Unrelated work');
    await workerRun();
    await workerRun();
    const notices = (
      await ok<{ myQuoteValueAlerts: { id: string; requestId: string; amount: string; read: boolean }[] }>(
        'query{myQuoteValueAlerts{id requestId amount read}}',
        {},
        manager
      )
    ).myQuoteValueAlerts;
    assert.equal(notices.length, 1);
    assert.equal(notices[0].requestId, valued);
    assert.equal(notices[0].amount, '5000');
    assert.equal(notices[0].read, false);
    await ok('mutation($id:ID!){markQuoteValueAlertRead(id:$id){id}}', { id: notices[0].id }, manager);
    assert.equal(
      (await ok<{ myQuoteValueAlerts: { read: boolean }[] }>('query{myQuoteValueAlerts{read}}', {}, manager))
        .myQuoteValueAlerts[0].read,
      true
    );
    assert.equal(
      (await ok<{ myQuoteValueAlerts: unknown[] }>('query{myQuoteValueAlerts{id}}')).myQuoteValueAlerts
        .length,
      0
    );
    const automatic = (
      await fixture.query(
        'SELECT p.quote_id,q.status,(SELECT count(*)::int FROM quote_lines l WHERE(l.tenant_id,l.quote_id)=(q.tenant_id,q.id)) lines FROM ai_draft_proposals p JOIN quotes q ON(q.tenant_id,q.id)=(p.tenant_id,p.quote_id) WHERE p.tenant_id=$1 AND p.request_id=$2',
        [t, unpriced]
      )
    ).rows[0];
    assert.equal(automatic.status, 'draft');
    assert.equal(automatic.lines, 0);
    const interrupted = await inquiry('Pruning after configuration is disabled');
    await configure(2, false, null, 2);
    assert.equal(
      (
        await fixture.query('SELECT state FROM request_ai_queue WHERE tenant_id=$1 AND request_id=$2', [
          t,
          interrupted
        ])
      ).rows[0].state,
      'skipped'
    );
    const stale = await inquiry('Old unconverted intake');
    await fixture.query(
      "UPDATE quotes SET status='approved',approved_at=now() WHERE tenant_id=$1 AND id=$2",
      [t, manual[1]]
    );
    await time(asOf(2, 2));
    await workerRun();
    assert.equal(
      (await fixture.query('SELECT status FROM requests WHERE tenant_id=$1 AND id=$2', [t, stale])).rows[0]
        .status,
      'new'
    );
    await time(asOf(2, 16));
    await workerRun();
    assert.equal(
      (await fixture.query('SELECT status FROM requests WHERE tenant_id=$1 AND id=$2', [t, stale])).rows[0]
        .status,
      'archived'
    );
    assert.equal(
      (await fixture.query('SELECT status FROM quotes WHERE tenant_id=$1 AND id=$2', [t, manual[1]])).rows[0]
        .status,
      'approved'
    );
    assert.equal(
      (await fixture.query('SELECT status FROM quotes WHERE tenant_id=$1 AND id=$2', [t, manual[0]])).rows[0]
        .status,
      'archived'
    );
    assert.equal(
      (await fixture.query('SELECT status FROM quotes WHERE tenant_id=$1 AND id=$2', [t, automatic.quote_id]))
        .rows[0].status,
      'draft'
    );
  } finally {
    await api.close();
    await Promise.all([fixture.end(), pool.end(), identity.end(), worker.end()]);
  }
});
