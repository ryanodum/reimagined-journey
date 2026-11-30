import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { runPartnerWork } from '../../packages/domains/src/partner-work.ts';
test('Home Depot regional quote pricing and Ply booked reservations, partial receipts and consumption', async (t) => {
  const fixtures = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    apiPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    ident = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_WORKER_DATABASE_URL ?? process.env.FSM_TEST_DATABASE_URL,
      options: process.env.FSM_WORKER_DATABASE_URL ? undefined : '-c role=fsm_worker_runtime',
    });
  const api = await buildServer({ appPool: apiPool, identityPool: ident }),
    host = await api.listen({ host: '127.0.0.1', port: 0 });
  const prior = process.env.FSM_PARTNER_SIM_ORIGIN;
  process.env.FSM_PARTNER_SIM_ORIGIN = host;
  t.after(async () => {
    if (prior === undefined) delete process.env.FSM_PARTNER_SIM_ORIGIN;
    else process.env.FSM_PARTNER_SIM_ORIGIN = prior;
    await api.close();
    await Promise.all([fixtures.end(), apiPool.end(), worker.end(), ident.end()]);
  });
  const tenant = randomUUID();
  await fixtures.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Partner operations','US','USD')",
    [tenant],
  );
  await fixtures.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Core',1,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)",
    [tenant],
  );
  async function member(role: string) {
    const identity = randomUUID(),
      member = randomUUID(),
      email = identity + '@example.test',
      password = 'Marketplace test credential';
    await fixtures.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      identity,
      email,
      await hashPassword(password),
    ]);
    await fixtures.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Partner operator',$4,'active')",
      [tenant, member, identity, role],
    );
    const res = await fetch(host + '/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: tenant, email, password }),
    });
    assert.equal(res.status, 200);
    return { member, token: (await res.json()).accessToken as string };
  }
  const owner = await member('owner'),
    seed = await seedFieldDay(fixtures, tenant);
  async function graph(query: string, variables: Record<string, unknown> = {}, token = owner.token) {
    const res = await fetch(host + '/api/graphql/2026-11-01', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  }
  async function value(op: string, type: string, input: Record<string, unknown>, token = owner.token) {
    const out = await graph('mutation($input:' + type + '!){' + op + '(input:$input)}', { input }, token);
    assert.equal(out.errors, undefined, JSON.stringify(out.errors));
    return out.data[op];
  }
  for (const p of ['home_depot', 'ply']) {
    const a = await value('beginProviderConsent', 'ProviderConsentInput', { provider: p, mode: 'simulator' });
    await value('completeProviderConsent', 'ProviderInstallInput', { provider: p, state: a.state });
    await value('refreshSupplierCatalog', 'SupplyCatalogInput', { provider: p });
  }
  const loc = { address: 'West Austin, TX', latitude: 30.27, longitude: -97.81 };
  await value('setBuyingLocation', 'BuyingLocationInput', loc);
  const quoteId = randomUUID();
  await fixtures.query(
    "INSERT INTO quotes(tenant_id,id,client_id,property_id,quote_number,currency,status,signature_required) VALUES($1,$2,$3,$4,$5,'USD','draft',true)",
    [tenant, quoteId, seed.client, seed.property, randomUUID()],
  );
  async function products(p: string, search = '') {
    const k = p === 'ply' ? 'plyProducts' : 'homeDepotProducts',
      z = await graph('query($s:String,$q:ID){' + k + '(search:$s,quoteId:$q)}', { s: search, q: quoteId });
    assert.equal(z.errors, undefined, JSON.stringify(z.errors));
    return z.data[k].offers as {
      id: string;
      location: string;
      kind: string;
      unitPriceMinor: string;
      sku: string;
      available: string;
      specifications: Record<string, string>;
    }[];
  }
  const [hd] = await products('home_depot', 'PVC');
  assert.equal(hd?.location, 'West Austin');
  assert.equal(hd.specifications.Material, 'PVC');
  assert.equal((await products('home_depot', 'VALVE'))[0]?.kind, 'online');
  await value('setBuyingLocation', 'BuyingLocationInput', { ...loc, latitude: 40.7, longitude: -74 });
  assert.equal((await products('home_depot', 'PVC'))[0]?.kind, 'online');
  await value('setBuyingLocation', 'BuyingLocationInput', loc);
  const hdInput = {
    commandId: randomUUID(),
    offerId: hd.id,
    quoteId,
    revision: 1,
    quantity: '2',
    unitPriceMinor: hd.unitPriceMinor,
  };
  await fixtures.query(
    "INSERT INTO accounting_connections(tenant_id,provider,account_ref,credential_ref,country,profile,sync_on) VALUES($1,'qbo','old','simulator:qbo','US','legacy','sent')",
    [tenant],
  );
  const failed = await graph('mutation($i:AddMaterialInput!){addHomeDepotMaterial(input:$i)}', {
    i: hdInput,
  });
  assert.equal(failed.errors?.[0].extensions.code, 'FORBIDDEN', JSON.stringify(failed));
  await fixtures.query('UPDATE accounting_connections SET active=false WHERE tenant_id=$1', [tenant]);
  const added = await value('addHomeDepotMaterial', 'AddMaterialInput', hdInput);
  assert.equal(added.revision, 2);
  assert.deepEqual(await value('addHomeDepotMaterial', 'AddMaterialInput', hdInput), added);
  const truck = (await products('ply', 'PVC')).find((o) => o.kind === 'truck')!;
  const plyInput = {
    commandId: randomUUID(),
    offerId: truck.id,
    quoteId,
    revision: 2,
    quantity: '2',
    unitPriceMinor: truck.unitPriceMinor,
  };
  const stale = await graph('mutation($i:AddMaterialInput!){addPlyMaterial(input:$i)}', {
    i: { ...plyInput, unitPriceMinor: '111' },
  });
  assert.equal(stale.errors?.[0].extensions.code, 'CONFLICT');
  const addedPly = await value('addPlyMaterial', 'AddMaterialInput', plyInput);
  const approval = await graph(
    'mutation($i:ApproveQuoteInput!){captureOnsiteApproval(input:$i){id revision status}}',
    {
      i: {
        requestId: randomUUID(),
        quoteId,
        expectedRevision: addedPly.revision,
        selectedIds: [],
        signature: { method: 'typed', name: 'Supply Customer', consent: true },
      },
    },
  );
  assert.equal(approval.errors, undefined, JSON.stringify(approval.errors));
  const conv = await graph('mutation($i:ConvertQuoteInput!){convertQuoteToJob(input:$i){jobId}}', {
    i: { requestId: randomUUID(), quoteId, expectedRevision: approval.data.captureOnsiteApproval.revision },
  });
  assert.equal(conv.errors, undefined, JSON.stringify(conv.errors));
  const jobId = conv.data.convertQuoteToJob.jobId;
  const pending = (
    await fixtures.query(
      'SELECT r.id,r.state FROM material_reservations r WHERE tenant_id=$1 AND job_id=$2',
      [tenant, jobId],
    )
  ).rows;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].state, 'pending');
  assert.equal(await runPartnerWork(worker, tenant), true);
  const jobResult = await graph('query($job:ID!){jobMaterialReservations(jobId:$job)}', { job: jobId });
  assert.equal(jobResult.errors, undefined, JSON.stringify(jobResult.errors));
  assert.equal(
    jobResult.data.jobMaterialReservations[0].state,
    'reserved',
    JSON.stringify(
      (
        await fixtures.query('SELECT status,last_error_detail FROM connector_jobs WHERE tenant_id=$1', [
          tenant,
        ])
      ).rows,
    ),
  );
  assert.equal(Number((await products('ply', 'PVC')).find((o) => o.id === truck.id)?.available), 1);
  const low = await value('reservePlyMaterials', 'ReserveMaterialsInput', {
    jobId,
    commandId: randomUUID(),
    quantity: '2',
    offerId: truck.id,
  });
  assert.equal(low.state, 'unavailable');
  const close = { jobId, reservationId: pending[0].id, commandId: randomUUID(), action: 'release' };
  assert.equal((await value('closePlyReservation', 'CloseReservationInput', close)).state, 'released');
  await value('closePlyReservation', 'CloseReservationInput', close);
  const pick = { jobId, offerId: truck.id, quantity: '2', commandId: randomUUID() };
  assert.equal((await value('reservePlyMaterials', 'ReserveMaterialsInput', pick)).state, 'reserved');
  await value('closePlyReservation', 'CloseReservationInput', {
    jobId,
    reservationId: pick.commandId,
    commandId: randomUUID(),
    action: 'consume',
  });
  const po = await value('createStockOrder', 'StockOrderInput', {
    commandId: randomUUID(),
    jobId,
    lines: [{ offerId: truck.id, quantity: '4' }],
  });
  assert.equal(po.status, 'draft');
  await value('issueStockOrder', 'IssueStockOrderInput', { commandId: randomUUID(), orderId: po.id });
  const partial = { commandId: randomUUID(), orderId: po.id, lineId: po.lines[0].id, quantity: '1.5' };
  assert.equal((await value('receiveStockOrder', 'ReceiveStockInput', partial)).status, 'partially_received');
  await value('receiveStockOrder', 'ReceiveStockInput', partial);
  const over = await graph('mutation($i:ReceiveStockInput!){receiveStockOrder(input:$i)}', {
    i: { ...partial, commandId: randomUUID(), quantity: '3' },
  });
  assert.equal(over.errors?.[0].extensions.code, 'CONFLICT');
  assert.equal(
    (
      await value('receiveStockOrder', 'ReceiveStockInput', {
        ...partial,
        commandId: randomUUID(),
        quantity: '2.5',
      })
    ).status,
    'received',
  );
  await value('refreshSupplierCatalog', 'SupplyCatalogInput', { provider: 'ply' });
  assert.equal(Number((await products('ply', 'PVC')).find((o) => o.id === truck.id)?.available), 5);
  await graph('mutation{disconnectProvider(provider:"ply")}');
  assert.equal((await graph('{plyProducts}')).errors?.[0].extensions.code, 'NOT_FOUND');
});
