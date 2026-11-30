import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { priceQuote } from '../../packages/domains/src/quote-pricing.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { buildServer } from '../../services/api/src/server.ts';

test('AP-059–065 pipeline from live requests through stage workflows, scoped tasks, ownership and filtered outcomes', async (t) => {
  const uid = randomUUID,
    tenant = uid(),
    actor = uid(),
    identity = uid(),
    tech = uid(),
    client = uid(),
    req = uid(),
    other = uid(),
    outsider = uid(),
    contact = uid();
  const password = 'Pipeline ' + uid(),
    email = identity + '@example.test';
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    idp = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const server = await buildServer({ appPool: app, identityPool: idp });
  t.after(async () => {
    await server.close();
    await Promise.all([admin.end(), idp.end(), app.end()]);
  });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  await admin.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Sales','US','USD'),($2,'Elsewhere','CA','CAD')",
    [tenant, other],
  );
  await admin.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Connect',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),13900)",
    [tenant],
  );
  const identity2 = uid(),
    identity3 = uid();
  await admin.query(
    'INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3),($4,$5,null),($6,$7,null)',
    [
      identity,
      email,
      await hashPassword(password),
      identity2,
      identity2 + '@example.test',
      identity3,
      identity3 + '@example.test',
    ],
  );
  await admin.query(
    "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Sales owner','owner','active'),($1,$4,$5,'Other seller','manager','active'),($6,$7,$8,'Foreign seller','owner','active')",
    [tenant, actor, identity, tech, identity2, other, outsider, identity3],
  );
  await admin.query(
    "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Aster Garden')",
    [tenant, client],
  );
  await admin.query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access) VALUES($1,$2,$3,'Aster',true)",
    [tenant, contact, client],
  );
  await admin.query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email','customer@example.test',true)",
    [tenant, contact],
  );
  await admin.query(
    "INSERT INTO requests(tenant_id,id,client_id,origin,status,summary,submission_key) VALUES($1,$2,$3,'staff','new','Spring pruning',$4)",
    [tenant, req, client, uid()],
  );
  const token = (
    (await (
      await fetch(origin + '/v1/session/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId: tenant, email, password }),
      })
    ).json()) as { accessToken: string }
  ).accessToken;
  async function query(doc: string, variables: object = {}) {
    const res = await fetch(origin + GRAPHQL_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ query: doc, variables }),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  async function success(doc: string, vars: object = {}) {
    const data = await query(doc, vars);
    assert.equal(data.errors, undefined, JSON.stringify(data.errors));
    return data.data;
  }
  const change = (name: string, type: string) =>
    'mutation C($x:' + type + '!){' + name + '(input:$x){id revision}}';
  const config = change('configurePipelineStages', 'ConfigurePipelineStagesInput'),
    own = change('assignOpportunityOwner', 'AssignOpportunityOwnerInput'),
    move = change('moveOpportunity', 'MoveOpportunityInput'),
    task = change('updateOpportunityTask', 'UpdateOpportunityTaskInput');
  const board =
    'query{pipelineBoard{stages{id label systemKey position} configurationRevision canConfigure items{id title revision workflowStage stageId quoteId quoteRevision requestId ownerId valueMinor} members{id}}}';
  const brief =
    'query($id:ID!){opportunityBrief(id:$id){id stageId quoteId quoteRevision workflowStage ownerId valueMinor revision tasks{id title completed ownerId dueAt} events{id stage source}}}';
  const outcomes =
    'query($f:PipelineFilter){pipelineOutcomes(filter:$f){won lost winRateBps totals{currency wonMinor lostMinor} losses{reason count}}}';
  const list =
    'query($f:PipelineFilter!){filterOpportunities(filter:$f){items{id title ageDays} nextOffset}}';
  assert.equal((await success('query{pipelineAccess}')).pipelineAccess, false);
  assert.equal((await query(board)).errors[0].extensions.code, 'FORBIDDEN');
  await admin.query(
    "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'sales_pipeline',tstzrange(now()-interval '1 hour',null,'[)'),4900)",
    [tenant],
  );
  const first = (await success(board)).pipelineBoard;
  assert(first.canConfigure);
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].requestId, req);
  assert.deepEqual(
    first.stages.map((s: { systemKey: string }) => s.systemKey),
    ['request', 'draft', 'sent', 'won', 'lost'],
  );
  const stage = Object.fromEntries(
    first.stages.map((s: { id: string; systemKey: string }) => [s.systemKey, s.id]),
  );
  const cardId = first.items[0].id;
  const get = async () => (await success(brief, { id: cardId })).opportunityBrief;
  const stages = Array.from({ length: 25 }, (_, i) => ({ label: 'Review ' + i }));
  const setup = { commandId: uid(), expectedRevision: 1, stages };
  await success(config, { x: setup });
  await success(config, { x: setup });
  const view = (await success(board)).pipelineBoard;
  const custom = view.stages
    .filter((s: { systemKey: string | null }) => s.systemKey === null)
    .map((s: { id: string; label: string }) => ({ id: s.id, label: s.label }));
  assert.equal(custom.length, 25);
  const reordered = custom.toReversed();
  reordered[0] = { ...reordered[0], label: 'Call back' };
  await success(config, { x: { commandId: uid(), expectedRevision: 2, stages: reordered } });
  const configured = (await success(board)).pipelineBoard;
  assert.deepEqual(
    configured.stages.slice(5).map((s: { id: string }) => s.id),
    reordered.map((s: { id: string }) => s.id),
  );
  assert.equal(
    (
      await query(config, {
        x: { commandId: uid(), expectedRevision: 3, stages: [...reordered, { label: 'Excess' }] },
      })
    ).errors[0].extensions.code,
    'INVALID_INPUT',
  );
  const ticket = async () => ({
    commandId: uid(),
    opportunityId: cardId,
    expectedRevision: (await get()).revision,
  });
  const customMove = { ...(await ticket()), stageId: custom[0].id };
  const eventCount = async () =>
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND topic='pipeline.stage.changed'",
        [tenant, cardId],
      )
    ).rows[0].n;
  const before = await eventCount();
  const both = await Promise.all([1, 2].map(() => success(move, { x: customMove })));
  assert.deepEqual(both[0], both[1]);
  assert.equal(await eventCount(), before);
  assert.equal((await get()).stageId, custom[0].id);
  const draftMove = { ...(await ticket()), stageId: stage.draft };
  await success(move, { x: draftMove });
  await success(move, { x: draftMove });
  const draft = await get();
  assert.equal(draft.workflowStage, 'draft');
  assert(draft.quoteId);
  assert.equal((await success(board)).pipelineBoard.items.length, 1);
  assert.equal(await eventCount(), before + 1);
  assert.equal(
    (await query(move, { x: { ...(await ticket()), stageId: stage.request } })).errors[0].extensions.code,
    'CONFLICT',
  );
  await success(own, { x: { ...(await ticket()), ownerId: tech } });
  assert.equal((await get()).ownerId, tech);
  assert.equal(
    (await query(own, { x: { ...(await ticket()), ownerId: outsider } })).errors[0].extensions.code,
    'INVALID_INPUT',
  );
  const line = uid();
  await admin.query(
    "INSERT INTO quote_lines(tenant_id,id,quote_id,position,name,quantity,unit_price_minor,unit_cost_minor,discount_bps,tax_bps) VALUES($1,$2,$3,1,'Prune',2.125,1575,600,800,725)",
    [tenant, line, draft.quoteId],
  );
  await admin.query('UPDATE quotes SET global_discount_bps=500 WHERE tenant_id=$1 AND id=$2', [
    tenant,
    draft.quoteId,
  ]);
  const expected = priceQuote(
    [{ id: line, quantity: '2.125', unitPriceMinor: '1575', discountBps: 800, taxBps: 725 }],
    { globalDiscountBps: 500 },
  ).totalMinor;
  assert.equal((await get()).valueMinor, expected);
  assert.equal((await get()).ownerId, tech);
  assert.equal(
    (await success(list, { f: { search: 'ASTEr', ownerId: tech } })).filterOpportunities.items.length,
    1,
  );
  assert.equal((await success(list, { f: { unassigned: true } })).filterOpportunities.items.length, 0);
  await admin.query("UPDATE tenants SET timezone='America/New_York' WHERE id=$1", [tenant]);
  await admin.query(
    "UPDATE pipeline_opportunities SET created_at='2026-11-06T02:30:00Z' WHERE tenant_id=$1 AND id=$2",
    [tenant, cardId],
  );
  assert.equal(
    (await success(list, { f: { from: '2026-11-05', until: '2026-11-06' } })).filterOpportunities.items[0].id,
    cardId,
  );
  assert.deepEqual(
    (await success(list, { f: { from: '2026-11-06', until: '2026-11-07' } })).filterOpportunities.items,
    [],
  );
  const storedField = uid();
  await admin.query(
    "INSERT INTO custom_field_definitions(tenant_id,id,entity_kind,name,field_type) VALUES($1,$2,'client','Internal code','text')",
    [tenant, storedField],
  );
  await admin.query(
    "INSERT INTO custom_field_values(tenant_id,definition_id,entity_kind,entity_id,field_type,text_value) VALUES($1,$2,'client',$3,'text','custom-field-only')",
    [tenant, storedField, client],
  );
  await admin.query(
    "UPDATE pipeline_opportunities SET last_activity_at=statement_timestamp()-interval '17 days' WHERE tenant_id=$1 AND id=$2",
    [tenant, cardId],
  );
  assert.equal(
    (await success(list, { f: { ownerId: tech, sort: 'oldest' } })).filterOpportunities.items[0].ageDays,
    17,
  );
  assert.deepEqual(
    (await success(list, { f: { search: 'custom-field-only' } })).filterOpportunities.items,
    [],
  );
  for (const done of [false, true])
    for (let n = 0; n < 5; n++) {
      await success(task, {
        x: {
          ...(await ticket()),
          title: (done ? 'Done ' : 'Next ') + n,
          ownerId: tech,
          dueAt: '2027-12-06T12:00:00Z',
          completed: done,
        },
      });
    }
  assert.equal((await get()).tasks.length, 10);
  for (const done of [true, false])
    assert.equal(
      (await query(task, { x: { ...(await ticket()), title: 'Extra', completed: done } })).errors[0]
        .extensions.code,
      'CONFLICT',
    );
  const editing = (await get()).tasks[0];
  assert.equal(
    (
      await query(task, {
        x: { ...(await ticket()), taskId: editing.id, title: 'Complete', completed: true },
      })
    ).errors[0].extensions.code,
    'CONFLICT',
  );
  const completed = (await get()).tasks.find((r: { completed: boolean }) => r.completed);
  await success(task, {
    x: { ...(await ticket()), taskId: completed.id, title: completed.title, completed: true, remove: true },
  });
  await success(task, {
    x: { ...(await ticket()), taskId: editing.id, title: 'Follow-up complete', completed: true },
  });
  const sentArgs = {
    ...(await ticket()),
    stageId: stage.sent,
    quoteRevision: (await get()).quoteRevision,
    contactId: contact,
    channel: 'email',
  };
  await success(move, { x: sentArgs });
  await success(move, { x: sentArgs });
  assert.equal((await get()).workflowStage, 'sent');
  assert.equal(
    (
      await admin.query(
        'SELECT count(*)::int AS n FROM quote_deliveries WHERE tenant_id=$1 AND quote_id=$2',
        [tenant, draft.quoteId],
      )
    ).rows[0].n,
    1,
  );
  const approved = {
    ...(await ticket()),
    stageId: stage.won,
    quoteRevision: (await get()).quoteRevision,
    customerApprovalConfirmed: true,
  };
  assert.equal(
    (await query(move, { x: { ...approved, customerApprovalConfirmed: false } })).errors[0].extensions.code,
    'INVALID_INPUT',
  );
  await success(move, { x: approved });
  assert.equal((await get()).workflowStage, 'won');
  assert.equal(
    (await admin.query('SELECT status FROM quotes WHERE tenant_id=$1 AND id=$2', [tenant, draft.quoteId]))
      .rows[0].status,
    'approved',
  );
  for (const [i, phase] of ['approved', 'archived', 'draft'].entries()) {
    await admin.query(
      'INSERT INTO quotes(tenant_id,client_id,quote_number,currency,status,loss_reason) VALUES($1,$2,$3,$4,$5,$6)',
      [tenant, client, 'Other-' + i, i === 1 ? 'CAD' : 'USD', phase, i === 1 ? 'price' : null],
    );
  }
  await success(own, { x: { ...(await ticket()), ownerId: null } });
  assert.equal((await get()).ownerId, null);
  await success(own, { x: { ...(await ticket()), ownerId: tech } });
  const prohibited = uid();
  await admin.query(
    "INSERT INTO quotes(tenant_id,id,client_id,quote_number,currency,status,signature_required) VALUES($1,$2,$3,'Requires-signature','USD','draft',true)",
    [tenant, prohibited, client],
  );
  await admin.query(
    "INSERT INTO quote_lines(tenant_id,quote_id,position,name,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,1,'Extra visit',1,500,200)",
    [tenant, prohibited],
  );
  const restricted = (await success(board)).pipelineBoard.items.find(
    (c: { quoteId: string }) => c.quoteId === prohibited,
  );
  const attempt = await query(move, {
    x: {
      commandId: uid(),
      opportunityId: restricted.id,
      expectedRevision: restricted.revision,
      stageId: stage.won,
      quoteRevision: restricted.quoteRevision,
      customerApprovalConfirmed: true,
    },
  });
  assert.equal(attempt.errors[0].extensions.code, 'INVALID_INPUT');
  assert.equal(
    (await admin.query('SELECT status FROM quotes WHERE tenant_id=$1 AND id=$2', [tenant, prohibited]))
      .rows[0].status,
    'draft',
  );
  const result = (await success(outcomes, { f: { search: 'Aster' } })).pipelineOutcomes;
  assert.equal(result.won, 2);
  assert.equal(result.lost, 1);
  assert.equal(result.winRateBps, 6667);
  assert.deepEqual(result.losses, [{ reason: 'price', count: 1 }]);
  assert.equal(result.totals.length, 2);
  assert.equal((await success(outcomes, { f: { ownerId: tech } })).pipelineOutcomes.won, 1);
  assert.equal((await success(outcomes, { f: { from: '2100-01-01' } })).pipelineOutcomes.winRateBps, null);
  await admin.query("UPDATE members SET role_key='manager' WHERE tenant_id=$1 AND id=$2", [tenant, actor]);
  const grants = [
    ['pipeline', 'read'],
    ['schedule', 'edit'],
    ['requests', 'read'],
    ['requests', 'create'],
    ['requests', 'edit'],
    ['quotes', 'read'],
    ['quotes', 'create'],
    ['quotes', 'edit'],
    ['pricing', 'read'],
    ['reports', 'read'],
  ];
  for (const [resource, action] of grants)
    await admin.query(
      "INSERT INTO member_permissions(tenant_id,member_id,capability,action,effect,scope,changed_by) VALUES($1,$2,$3,$4,'allow','all',$2)",
      [tenant, actor, resource, action],
    );
  assert.equal((await success('query{pipelineAccess}')).pipelineAccess, true);
  for (const [resource, action] of grants) {
    await admin.query(
      "UPDATE member_permissions SET effect='deny' WHERE tenant_id=$1 AND member_id=$2 AND capability=$3 AND action=$4",
      [tenant, actor, resource, action],
    );
    assert.equal((await query(board)).errors[0].extensions.code, 'FORBIDDEN');
    await admin.query(
      "UPDATE member_permissions SET effect='allow' WHERE tenant_id=$1 AND member_id=$2 AND capability=$3 AND action=$4",
      [tenant, actor, resource, action],
    );
  }
  await admin.query(
    "UPDATE member_permissions SET scope='own' WHERE tenant_id=$1 AND member_id=$2 AND capability='pipeline' AND action='read'",
    [tenant, actor],
  );
  assert.deepEqual((await success(board)).pipelineBoard.items, []);
  assert.equal((await query(brief, { id: cardId })).errors[0].extensions.code, 'FORBIDDEN');
  const crewId = uid();
  await admin.query(
    "UPDATE member_permissions SET scope='crew' WHERE tenant_id=$1 AND member_id=$2 AND capability='pipeline' AND action='read'",
    [tenant, actor],
  );
  await admin.query("INSERT INTO crews(tenant_id,id,name) VALUES($1,$2,'Sales team')", [tenant, crewId]);
  await admin.query(
    "INSERT INTO crew_memberships(tenant_id,crew_id,member_id,joined_at,left_at) VALUES($1,$2,$3,now()-interval '1 day',now()+interval '1 day'),($1,$2,$4,now()+interval '2 days',null)",
    [tenant, crewId, actor, tech],
  );
  assert.deepEqual((await success(board)).pipelineBoard.items, []);
  assert.equal((await query(brief, { id: cardId })).errors[0].extensions.code, 'FORBIDDEN');
  await admin.query(
    "UPDATE crew_memberships SET joined_at=now()-interval '1 day',left_at=now()+interval '2 days' WHERE tenant_id=$1 AND member_id=$2",
    [tenant, tech],
  );
  assert.equal((await success(board)).pipelineBoard.items[0].id, cardId);
  assert.equal((await success(brief, { id: cardId })).opportunityBrief.id, cardId);
  await admin.query(
    "UPDATE crew_memberships SET left_at=now()-interval '1 hour' WHERE tenant_id=$1 AND member_id=$2",
    [tenant, actor],
  );
  assert.deepEqual((await success(board)).pipelineBoard.items, []);
  assert.equal((await query(brief, { id: cardId })).errors[0].extensions.code, 'FORBIDDEN');
});
