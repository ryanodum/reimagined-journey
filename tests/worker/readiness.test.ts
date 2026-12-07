import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Pool } from 'pg';
import { batchReady } from '../../services/worker/src/readiness.ts';

test(
  'idle preflights preserve delayed work, recover interrupted sends, and isolate assigned tenants',
  { timeout: 45000 },
  async (t) => {
    const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    const worker = new Pool({ connectionString: process.env.FSM_WORKER_DATABASE_URL, max: 1 });
    t.after(async () => {
      await worker.end();
      await fixture.end();
    });
    const tenant = randomUUID(),
      other = randomUUID();
    await fixture.query(
      `INSERT INTO tenants(id,display_name,country,currency)
    VALUES($1,'Scheduled services','US','USD'),($2,'Independent services','US','USD')`,
      [tenant, other]
    );
    const batches = ['messages', 'engagement', 'integrations', 'finance'] as const;
    for (const batch of batches) assert.equal(await batchReady(worker, tenant, batch), false, batch);

    const identity = randomUUID(),
      member = randomUUID(),
      number = randomUUID(),
      thread = randomUUID(),
      message = randomUUID();
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      identity,
      identity + '@example.invalid',
    ]);
    await fixture.query(
      `INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,deactivated_at)
    VALUES($1,$2,$3,'Former technician','field_crew','deactivated',now())`,
      [tenant, member, identity]
    );
    await fixture.query(
      `INSERT INTO phone_numbers(tenant_id,id,e164,provider,provider_number_id,country,registration_state,inbound_target,provisioned_for)
    VALUES($1,$2,$3,'simulator',$2::uuid::text,'US','released','disabled','human')`,
      [tenant, number, '+1202555' + randomInt(1000, 9999)]
    );
    await fixture.query(
      `INSERT INTO communication_threads(tenant_id,id,local_number_id,remote_address)
    VALUES($1,$2,$3,'+12025550123')`,
      [tenant, thread, number]
    );
    await fixture.query(
      `INSERT INTO communication_messages(tenant_id,id,thread_id,source,channel,direction,body_ciphertext,command_key)
    VALUES($1,$2,$3,'manual','sms','outbound','x',$2::uuid::text)`,
      [tenant, message, thread]
    );
    await fixture.query(
      `INSERT INTO comms_sms_queue(tenant_id,message_id,local_number,remote_address,state,submitted_at,send_started_at)
    VALUES($1,$2,$3,'+12025550123','submitting',now()-interval '3 minutes',now()-interval '3 minutes')`,
      [tenant, message, number]
    );

    const account = randomUUID(),
      post = randomUUID();
    await fixture.query(
      `INSERT INTO social_accounts(tenant_id,id,channel,provider_object_id,credential_vault_ref)
    VALUES($1,$2,'facebook','isolated-page','simulator')`,
      [tenant, account]
    );
    await fixture.query(
      `INSERT INTO social_posts(tenant_id,id,account_id,author_id,body,status,claim_expires_at)
    VALUES($1,$2,$3,$4,'Already in flight','sending',now()-interval '2 minutes')`,
      [tenant, post, account, member]
    );
    for (const id of [tenant, other]) {
      await fixture.query(
        `INSERT INTO service_notice_events(tenant_id,kind,target_id,record_version)
       VALUES($1,'rules',$2,1)`,
        [id, randomUUID()]
      );
    }

    const client = randomUUID(),
      contact = randomUUID(),
      file = randomUUID();
    await fixture.query(
      "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Property owner','person')",
      [tenant, client]
    );
    await fixture.query('INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,$4)', [
      tenant,
      contact,
      client,
      'Owner',
    ]);
    await fixture.query(
      `INSERT INTO field_share_deliveries(tenant_id,id,requested_by,client_id,contact_id,parent_kind,parent_id,kind,document_id,destination,subject,body,attachments,next_attempt)
     VALUES($1,$2,$3,$4,$5,'client',$4,'note',gen_random_uuid(),'owner@example.invalid','Visit notes','Notes','[]',now()+interval '1 day')`,
      [tenant, file, member, client, contact]
    );
    assert.equal(await batchReady(worker, tenant, 'finance'), false, 'a future timer does not need a claim');
    assert.equal(
      await batchReady(worker, other, 'engagement'),
      false,
      'another tenant cannot supply pending work'
    );
    for (const batch of ['messages', 'engagement', 'integrations'] as const)
      assert.equal(await batchReady(worker, tenant, batch), true, batch);
    const scope = await worker.connect();
    try {
      await scope.query('BEGIN');
      await scope.query("SELECT set_config('fsm.tenant_id',$1,true)", [other]);
      await scope.query("SELECT fsm.worker_batch_ready($1,'messages')", [tenant]);
      assert.equal((await scope.query('SELECT fsm.tenant_id() id')).rows[0].id, other);
    } finally {
      await scope.query('ROLLBACK');
      scope.release();
    }

    const processWorker = spawn(process.execPath, ['services/worker/src/main.ts'], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        FSM_MONEY_SIM_SECRET: randomUUID(),
        FSM_WORKER_TENANTS: tenant,
        FSM_API_ORIGIN: 'http://127.0.0.1:1',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const exits = new Promise((resolve) => processWorker.once('exit', resolve));
    let stderr = '';
    processWorker.stderr.on('data', (b: Buffer) => {
      stderr = (stderr + b.toString()).slice(-4000);
    });
    t.after(async () => {
      processWorker.kill('SIGTERM');
      await exits;
    });
    const waitFor = async (query: string, value: unknown, id = tenant) => {
      const deadline = Date.now() + 18000;
      do {
        const record = await fixture.query(query, [id]);
        if (record.rows[0]?.value === value) return;
        await delay(40);
      } while (Date.now() < deadline && processWorker.exitCode === null);
      assert.fail('Worker did not reach expected state ' + String(value) + ' ' + stderr);
    };
    await waitFor('SELECT state AS value FROM comms_sms_queue WHERE tenant_id=$1', 'uncertain');
    await waitFor('SELECT status AS value FROM social_posts WHERE tenant_id=$1', 'missed');
    await waitFor(
      'SELECT processed_at IS NOT NULL AS value FROM service_notice_events WHERE tenant_id=$1',
      true
    );
    assert.equal(
      (await fixture.query('SELECT processed_at FROM service_notice_events WHERE tenant_id=$1', [other]))
        .rows[0].processed_at,
      null
    );
    assert.equal(
      (await fixture.query('SELECT state FROM field_share_deliveries WHERE tenant_id=$1', [tenant])).rows[0]
        .state,
      'pending'
    );
    await fixture.query(
      "UPDATE field_share_deliveries SET next_attempt=now()+interval '830 milliseconds' WHERE tenant_id=$1",
      [tenant]
    );
    await waitFor('SELECT state AS value FROM field_share_deliveries WHERE tenant_id=$1', 'cancelled');
    for (const batch of batches)
      assert.equal(await batchReady(worker, tenant, batch), false, batch + ' returns to idle');
    // A funded loan generates its first collection from its agreement and due
    // cycle, before there are any simulator callbacks in the queue.
    await fixture.query(
      `INSERT INTO financial_service_agreements(tenant_id,product,mode,partner,external_account,credential_ref,agreement_ref,effective_at)
    VALUES($1,'capital','simulator','lender','account','simulator','local agreement',now()-interval '30 days')`,
      [tenant]
    );
    assert.equal(await batchReady(worker, tenant, 'integrations'), false);
    await fixture.query(
      `INSERT INTO funding_offers(tenant_id,provider,provider_ref,currency,principal_minor,fee_minor,
    repayment_mode,fixed_minor,status,accepted_at)
    VALUES($1,'capital','funded-loan','USD',10000,400,'biweekly',500,'funded',now()-interval '15 days')`,
      [tenant]
    );
    assert.equal(await batchReady(worker, tenant, 'integrations'), true);
    await waitFor(
      "SELECT event->>'amountMinor' AS value FROM financial_service_sim_queue WHERE tenant_id=$1 AND event->>'type'='repayment'",
      '500'
    );
    assert.equal(
      (
        await fixture.query('SELECT count(*)::int n FROM capital_collection_cycles WHERE tenant_id=$1', [
          tenant,
        ])
      ).rows[0].n,
      1
    );
    assert.equal(stderr, '');
  }
);

test('an unavailable preflight executes the original claim path', async (t) => {
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const warning = t.mock.method(console, 'error', () => {});
  try {
    assert.equal(await batchReady(app, randomUUID(), 'messages'), true);
    assert.equal(warning.mock.callCount(), 1);
  } finally {
    await app.end();
  }
});
