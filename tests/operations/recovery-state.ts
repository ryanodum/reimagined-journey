/** Business data and real transport assertions for recovery-drill.py; requires its private fixture. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { issueInvoiceDocument } from '../../packages/domains/src/financial-invoices.ts';
import { reserveInvoiceCharge } from '../../packages/domains/src/financial-payments.ts';
import {
  loadInvoiceOrder,
  openHostedCheckout,
  refreshHostedCheckout,
} from '../../packages/domains/src/invoice-checkout.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { OutboxWorker, jobId, topic } from '../../services/worker/src/delivery.ts';
import { connectConsumer, connectRelay, enqueue } from '../../services/worker/src/queue.ts';
import { drainInvoiceCallback } from '../../services/worker/src/invoice-callbacks.ts';

function required(key: string) {
  const value = process.env[key];
  assert(value, 'Run the private operational recovery drill');
  return value;
}
const path = required('FSM_DRILL_STATE');
const operation = process.argv[2];
const appPool = new Pool({ connectionString: required('FSM_DATABASE_URL') });
const identityPool = new Pool({ connectionString: required('FSM_IDENTITY_DATABASE_URL') });
const admin = new Pool({ connectionString: required('FSM_TEST_DATABASE_URL') });
const worker = new Pool({ connectionString: required('FSM_WORKER_DATABASE_URL') });
const redis = required('FSM_REDIS_URL');
const tenant = required('FSM_DRILL_TENANT');

interface State {
  invoiceId: string;
  payTenant: string;
  attempt: string;
  event: string;
  callback?: { body: string; signature: string };
}
async function prepare(): Promise<State> {
  const off = (
    await admin.query(
      "SELECT id FROM members WHERE tenant_id=$1 AND display_name='Original crew' AND state='active'",
      [tenant],
    )
  ).rows[0].id;
  const api = await buildServer({ appPool, identityPool });
  try {
    const login = await api.inject({
      method: 'POST',
      url: '/v1/session/login',
      payload: {
        tenantId: tenant,
        email: 'owner@fsm.test',
        password: required('FSM_DEMO_PASSWORD'),
      },
    });
    assert.equal(login.statusCode, 200);
    const result = await api.inject({
      method: 'POST',
      url: '/api/graphql/2026-11-01',
      headers: { authorization: 'Bearer ' + login.json().accessToken },
      payload: {
        query: 'mutation($i:TeamStateInput!){deactivateTeamMember(input:$i){id state}}',
        variables: { i: { memberId: off, requestId: randomUUID() } },
      },
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().data?.deactivateTeamMember.state, 'deactivated');
  } finally {
    await api.close();
  }
  const event = (
    await admin.query('SELECT id FROM outbox_events WHERE tenant_id=$1 AND topic=$2 AND aggregate_id=$3', [
      tenant,
      topic,
      off,
    ])
  ).rows[0].id;
  const outbox = new OutboxWorker(worker, new Set([tenant]));
  const queue = connectRelay(redis, tenant);
  try {
    assert.equal(await outbox.relay(tenant, (pointer) => enqueue(queue, pointer)), 1);
    assert.equal((await outbox.status(tenant)).publishedAwaitingReceipt, 1);
    assert.equal(await queue.getWaitingCount(), 1);
  } finally {
    await queue.close();
  }

  const {
    pay_tenant: payTenant,
    client_id,
    property_id,
    gateway,
    member_id,
  } = (
    await admin.query(
      `SELECT t.id pay_tenant,p.client_id,p.id property_id,g.id gateway,m.id member_id FROM tenants t
       JOIN properties p ON p.tenant_id=t.id JOIN payment_gateways g ON g.tenant_id=t.id AND g.enabled
       JOIN members m ON m.tenant_id=t.id AND m.role_key='owner'
       WHERE t.display_name='Orchard Services' ORDER BY p.id,g.id,m.id LIMIT 1`,
    )
  ).rows[0];
  const db = await appPool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [payTenant]);
    const day = new Date().toISOString().slice(0, 10);
    const invoice = await issueInvoiceDocument(db, {
      tenantId: payTenant,
      clientId: client_id,
      propertyId: property_id,
      memberId: member_id,
      sourceKey: 'restore/' + randomUUID(),
      issuedOn: day,
      dueOn: day,
      currency: 'USD',
      lines: [{ description: 'Pump inspection', quantity: '1', unitPriceMinor: '3750', taxable: false }],
    });
    const reservation = await reserveInvoiceCharge(db, {
      tenantId: payTenant,
      invoiceId: invoice.id,
      clientId: client_id,
      gatewayId: gateway,
      initiator: 'customer',
      channel: 'card',
      commandId: randomUUID(),
      amountMinor: '3750',
    });
    const order = await loadInvoiceOrder(db, payTenant, reservation.attemptId);
    await openHostedCheckout(db, order);
    assert.equal((await refreshHostedCheckout(db, order, 'delay')).status, 'processing');
    await db.query('COMMIT');
    // Advance only the independent simulator's settlement clock; the business payment remains outstanding.
    await admin.query(
      'UPDATE invoice_sim_intents SET settles_at=now() WHERE tenant_id=$1 AND attempt_id=$2',
      [payTenant, reservation.attemptId],
    );
    return { invoiceId: invoice.id, payTenant, attempt: reservation.attemptId, event };
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}

async function counts(state: State) {
  return (
    await admin.query(
      `SELECT (SELECT count(*)::int FROM payments WHERE tenant_id=$1 AND attempt_id=$2) payments,
      (SELECT count(*)::int FROM payment_receipts r JOIN payments p ON(p.tenant_id,p.id)=(r.tenant_id,r.payment_id)
       WHERE p.tenant_id=$1 AND p.attempt_id=$2) receipts,
      (SELECT count(*)::int FROM journal_entries WHERE tenant_id=$1 AND document_key='invoice/'||$3::text AND posted AND event_type='payment.settled') postings,
      (SELECT count(*)::int FROM consumer_receipts WHERE tenant_id=$4 AND event_id=$5) consumed`,
      [state.payTenant, state.attempt, state.invoiceId, tenant, state.event],
    )
  ).rows[0];
}

async function sendExternal(state: State, origin: string) {
  // This local boundary represents the provider: it retains the actual signed delivery beyond loss of the primary.
  let recorded: State['callback'];
  const relay = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/payments/callback/' + state.payTenant);
      const chunks = [];
      for await (const b of req) chunks.push(Buffer.from(b));
      const body = Buffer.concat(chunks).toString();
      const sig = req.headers['x-fsm-payment-signature'];
      assert.equal(typeof sig, 'string');
      assert.equal(JSON.parse(body).data.object.metadata.fsm_attempt, state.attempt);
      recorded = { body, signature: sig as string };
      const result = await fetch(origin + req.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-fsm-payment-signature': recorded.signature },
        body,
      });
      res.writeHead(result.status).end(await result.text());
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => relay.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    const bound = relay.address();
    assert(bound && typeof bound !== 'string');
    assert(await drainInvoiceCallback(worker, state.payTenant, 'http://127.0.0.1:' + bound.port));
    assert(recorded);
    await writeFile(path, JSON.stringify({ ...state, callback: recorded }), { mode: 0o600 });
  } finally {
    await new Promise<void>((resolve) => relay.close(() => resolve()));
  }
}

async function recover(state: State, origin: string) {
  assert(state.callback);
  assert.deepEqual(await counts(state), { payments: 0, receipts: 0, postings: 0, consumed: 0 });
  const db = await appPool.connect();
  try {
    await db.query('BEGIN');
    assert.equal(
      (await db.query('SELECT rolbypassrls OR rolsuper AS elevated FROM pg_roles WHERE rolname=current_user'))
        .rows[0].elevated,
      false,
    );
    for (const [scope, expected] of [
      [tenant, 0],
      [state.payTenant, 1],
    ] as const) {
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [scope]);
      assert.equal(
        (await db.query('SELECT 1 FROM invoices WHERE id=$1', [state.invoiceId])).rowCount,
        expected,
      );
    }
    await db.query('ROLLBACK');
  } finally {
    db.release();
  }
  const login = await fetch(origin + '/v1/session/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      tenantId: tenant,
      email: 'owner@fsm.test',
      password: required('FSM_DEMO_PASSWORD'),
    }),
  });
  assert.equal(login.status, 200);
  const me = await fetch(origin + '/v1/me', {
    headers: { authorization: 'Bearer ' + (await login.json()).accessToken },
  });
  assert.equal((await me.json()).tenantId, tenant);
  const replay = () =>
    fetch(origin + '/v1/payments/callback/' + state.payTenant, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fsm-payment-signature': state.callback!.signature },
      body: state.callback!.body,
    });
  for (const response of await Promise.all([replay(), replay()])) assert(response.ok);
  // The restored outbox independently retries the same outstanding payment delivery.
  assert(await drainInvoiceCallback(worker, state.payTenant, origin));
  assert.equal(await drainInvoiceCallback(worker, state.payTenant, origin), false);
  const outbox = new OutboxWorker(worker, new Set([tenant]));
  const queue = connectRelay(redis, tenant);
  const consumer = connectConsumer(redis, tenant, outbox);
  const pointer = { tenantId: tenant, eventId: state.event };
  try {
    assert.equal(await queue.getJob(jobId(pointer)), undefined);
    assert.equal((await outbox.status(tenant)).publishedAwaitingReceipt, 1);
    // Honor the live 30-second lease/republish deadline instead of resetting operational database timestamps.
    const timeout = Date.now() + 45000;
    while (!(await outbox.relay(tenant, (p) => enqueue(queue, p)))) {
      assert(Date.now() < timeout, 'Published outbox event did not become eligible');
      await delay(250);
    }
    const run = consumer.run();
    try {
      while ((await counts(state)).consumed === 0) {
        assert(Date.now() < timeout, 'Reconstructed job was not consumed');
        await delay(100);
      }
    } finally {
      await consumer.close();
      await run;
    }
    await outbox.consume(pointer);
    assert.equal((await outbox.status(tenant)).outstanding, 0);
  } finally {
    await consumer.close();
    await queue.close();
  }
  const final = await counts(state);
  assert.deepEqual(final, { payments: 1, receipts: 1, postings: 1, consumed: 1 });
  assert.equal(
    (
      await admin.query(
        `SELECT SUM(l.debit_minor)=SUM(l.credit_minor) AS balanced FROM journal_lines l
     JOIN journal_entries e ON(e.tenant_id,e.id)=(l.tenant_id,l.entry_id)
     WHERE e.tenant_id=$1 AND e.document_key='invoice/'||$2::text AND e.posted AND e.event_type='payment.settled'`,
        [state.payTenant, state.invoiceId],
      )
    ).rows[0].balanced,
    true,
  );
  assert.equal(
    (
      await admin.query(
        'SELECT principal_minor::int amount FROM payments WHERE tenant_id=$1 AND attempt_id=$2',
        [state.payTenant, state.attempt],
      )
    ).rows[0].amount,
    3750,
  );
  console.log(
    JSON.stringify({ ...final, settled_minor: 3750, balanced: true, restored_restricted_scope: true }),
  );
}

try {
  if (operation === 'prepare') {
    await writeFile(path, JSON.stringify(await prepare()), { mode: 0o600 });
  } else {
    const state: State = JSON.parse(await readFile(path, 'utf8'));
    const api = await buildServer({ appPool, identityPool });
    const origin = await api.listen({ host: '127.0.0.1', port: 0 });
    try {
      if (operation === 'deliver') {
        await sendExternal(state, origin);
        assert.deepEqual(await counts(state), { payments: 1, receipts: 1, postings: 1, consumed: 0 });
      } else {
        assert.equal(operation, 'verify');
        await recover(state, origin);
      }
    } finally {
      await api.close();
    }
  }
} finally {
  await Promise.all([appPool.end(), identityPool.end(), admin.end(), worker.end()]);
}
// Third-party API plugins can retain unreferenced-to-us process handles. This disposable one-shot
// harness exits only after closing the HTTP server, queue connections and all database pools.
process.stdout.write('', () => process.exit(0));
