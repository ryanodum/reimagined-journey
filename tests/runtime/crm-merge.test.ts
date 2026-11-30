import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { CrmError, clientDetail, clientDirectory } from '../../packages/domains/src/crm.ts';
import { clientTimeline, mergeClients, mergeProperties } from '../../packages/domains/src/crm-transfer.ts';

test('merge customers and properties without rebinding credentials or rewriting historical documents', async (t) => {
  assert(process.env.FSM_DATABASE_URL && process.env.FSM_TEST_DATABASE_URL);
  const fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  t.after(async () => {
    await Promise.all([fixture.end(), app.end()]);
  });
  const tenantId = randomUUID(),
    who = randomUUID(),
    memberId = randomUUID(),
    sessionId = randomUUID(),
    actor = { tenantId, memberId, sessionId };
  const primary = randomUUID(),
    source = randomUUID(),
    contact = randomUUID(),
    keep = randomUUID(),
    duplicate = randomUUID(),
    job = randomUUID(),
    invoice = randomUUID();
  const gateway = randomUUID(),
    method = randomUUID(),
    mandate = randomUUID(),
    instruction = randomUUID(),
    portalGrant = randomUUID(),
    portalSession = randomUUID();
  async function tx<T>(fn: (db: PoolClient) => Promise<T>) {
    const db = await app.connect();
    try {
      await db.query('BEGIN');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
      const value = await fn(db);
      await db.query('COMMIT');
      return value;
    } catch (e) {
      await db.query('ROLLBACK');
      throw e;
    } finally {
      db.release();
    }
  }
  const seed = await fixture.connect();
  try {
    await seed.query('BEGIN');
    await seed.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Merge fixture','US','USD')",
      [tenantId],
    );
    await seed.query('INSERT INTO identities(id,email) VALUES($1,$2)', [who, who + '@example.test']);
    await seed.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Sue','owner','active')",
      [tenantId, memberId, who],
    );
    await seed.query(
      "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,$4,'test',1,now(),now()+interval '1 hour')",
      [tenantId, sessionId, memberId, randomBytes(32)],
    );
    await seed.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Connect',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),19900)",
      [tenantId],
    );
    await seed.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Survivor'),($1,$3,'person','Secondary')",
      [tenantId, primary, source],
    );
    await seed.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name,billing_contact,hub_access) VALUES($1,$2,$3,'Sue',true,true)",
      [tenantId, contact, source],
    );
    await seed.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email','sue@example.test',true)",
      [tenantId, contact],
    );
    await seed.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$4,'27 Oak','Medford','US'),($1,$3,$4,'27 Oak Drive','Medford','US')",
      [tenantId, keep, duplicate, source],
    );
    await seed.query(
      'INSERT INTO property_contacts(tenant_id,client_id,contact_id,property_id,billing_contact) VALUES ($1,$2,$3,$4,true)',
      [tenantId, source, contact, duplicate],
    );
    await seed.query(
      `INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency)
      VALUES($1,$2,$3,$4,902,'recurring','Maintenance','active','USD')`,
      [tenantId, job, source, duplicate],
    );
    await seed.query(
      "INSERT INTO invoices(tenant_id,id,client_id,property_id,number,state,currency,subtotal_minor,issued_on) VALUES($1,$2,$3,$4,'I-417','issued','USD',4200,current_date)",
      [tenantId, invoice, source, duplicate],
    );
    await seed.query(
      "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref) VALUES($1,$2,'stripe_connect','US','vault','test')",
      [tenantId, gateway],
    );
    await seed.query(
      "INSERT INTO payment_methods(tenant_id,id,client_id,gateway_id,type,provider_token,consented_at) VALUES($1,$2,$3,$4,'us_bank_account','opaque-method',now())",
      [tenantId, method, source, gateway],
    );
    await seed.query(
      "INSERT INTO bank_authorizations(tenant_id,id,client_id,method_id,entry_mode,mandate_ref,verification_state,authorized_at) VALUES($1,$2,$3,$4,'manual','mandate','verified',now())",
      [tenantId, mandate, source, method],
    );
    await seed.query(
      "INSERT INTO autopay_instructions(tenant_id,id,job_id,client_id,payment_method_id,state,consent_ref) VALUES($1,$2,$3,$4,$5,'active','consent')",
      [tenantId, instruction, job, source, method],
    );
    await seed.query(
      'INSERT INTO portal_grants(tenant_id,id,client_id,contact_id,token_digest) VALUES($1,$2,$3,$4,$5)',
      [tenantId, portalGrant, source, contact, randomBytes(32)],
    );
    await seed.query(
      "INSERT INTO portal_sessions(tenant_id,id,client_id,grant_id,contact_id,session_digest,verified_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,now(),now()+interval '1 hour')",
      [tenantId, portalSession, source, portalGrant, contact, randomBytes(32)],
    );
    const thread = await seed.query(
      "INSERT INTO communication_threads(tenant_id,client_id,remote_address) VALUES($1,$2,'sue@example.test') RETURNING id",
      [tenantId, source],
    );
    await seed.query(
      "INSERT INTO communication_messages(tenant_id,thread_id,source,channel,direction,body_ciphertext,command_key,sent_at) VALUES($1,$2,'manual','email','outbound',$3,'merge-test',now())",
      [tenantId, thread.rows[0].id, randomBytes(16)],
    );
    const chart = await seed.query(
      "INSERT INTO chart_accounts(tenant_id,code,name,kind) VALUES($1,'1100','Accounts receivable','asset'),($1,'4000','Income','income') RETURNING id,code",
      [tenantId],
    );
    const ledger = await seed.query(
      "INSERT INTO journal_entries(tenant_id,document_key,event_type,idempotency_key,effective_on,currency,memo) VALUES($1,'I-417','invoice.issued','invoice-merge',current_date,'USD','Issued invoice') RETURNING id",
      [tenantId],
    );
    await seed.query(
      'INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,debit_minor,credit_minor) VALUES($1,$2,1,$3,$5,4200,0),($1,$2,2,$4,$5,0,4200)',
      [
        tenantId,
        ledger.rows[0].id,
        chart.rows.find((a) => a.code === '1100').id,
        chart.rows.find((a) => a.code === '4000').id,
        source,
      ],
    );
    await seed.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [
      tenantId,
      ledger.rows[0].id,
    ]);
    await seed.query('COMMIT');
  } catch (e) {
    await seed.query('ROLLBACK');
    throw e;
  } finally {
    seed.release();
  }

  const propInput = {
    clientId: source,
    primaryPropertyId: keep,
    secondaryPropertyId: duplicate,
    expectedPrimaryRevision: 1,
    expectedSecondaryRevision: 1,
    requestId: randomUUID(),
  };
  const prop = await tx((db) => mergeProperties(db, actor, propInput));
  assert.deepEqual(await tx((db) => mergeProperties(db, actor, propInput)), prop);
  const current = await tx((db) => clientDetail(db, actor, { clientId: source }));
  assert.equal(current.properties.length, 1);
  assert.deepEqual(current.properties[0].contactIds, [contact]);
  const input = {
    primaryClientId: primary,
    secondaryClientId: source,
    expectedPrimaryRevision: 1,
    expectedSecondaryRevision: current.revision,
    requestId: randomUUID(),
  };
  const attempt = await fixture.query(
    "INSERT INTO payment_attempts(tenant_id,client_id,gateway_id,method_id,currency,principal_minor,channel,state,idempotency_key) VALUES($1,$2,$3,$4,'USD',4200,'ach','processing','pending-fixture') RETURNING id",
    [tenantId, source, gateway, method],
  );
  await assert.rejects(
    tx((db) => mergeClients(db, actor, input)),
    (e) => e instanceof CrmError && e.code === 'CONFLICT',
  );
  assert.equal(
    (
      await fixture.query(
        "SELECT count(*) AS n FROM crm_merges WHERE tenant_id=$1 AND entity_kind='client'",
        [tenantId],
      )
    ).rows[0].n,
    '0',
  );
  await fixture.query("UPDATE payment_attempts SET state='failed' WHERE id=$1", [attempt.rows[0].id]);
  const [a, b] = await Promise.all([
    tx((db) => mergeClients(db, actor, input)),
    tx((db) => mergeClients(db, actor, input)),
  ]);
  assert.deepEqual(a, b);
  assert.equal(a.contactsCopied, 1);
  assert.equal(a.propertiesCopied, 1);
  assert.equal(a.disabledPaymentMethods, 1);
  assert.equal(a.revokedBankAuthorizations, 1);
  assert.equal(a.pausedAutopayInstructions, 1);
  const combined = await tx((db) => clientDetail(db, actor, { clientId: primary }));
  assert.deepEqual(
    (await tx((db) => clientDirectory(db, actor, { search: 'sue@example.test' }))).map((c) => c.id),
    [primary],
  );
  assert.equal(combined.contacts[0].hubAccess, false);
  assert.equal(combined.lifecycle, 'client');
  assert.deepEqual(combined.properties[0].contactIds, [combined.contacts[0].id]);
  const path = await fixture.query(
    'SELECT canonical_id FROM crm_property_families WHERE tenant_id=$1 AND property_id=$2',
    [tenantId, duplicate],
  );
  assert.equal(path.rows[0].canonical_id, combined.properties[0].id);
  assert.ok(
    (await tx((db) => clientTimeline(db, actor, { clientId: primary }))).some(
      (row) => row.id === invoice && row.sourceClientId === source,
    ),
  );
  assert.ok(
    (await tx((db) => clientTimeline(db, actor, { clientId: primary }, true))).some(
      (row) => row.kind === 'message' && row.sourceClientId === source,
    ),
  );
  for (const row of (
    await fixture.query('SELECT client_id FROM journal_lines WHERE tenant_id=$1', [tenantId])
  ).rows)
    assert.equal(row.client_id, source);
  assert.equal(
    (await fixture.query('SELECT client_id FROM invoices WHERE id=$1', [invoice])).rows[0].client_id,
    source,
  );
  assert.equal(
    (
      await fixture.query('SELECT count(*) AS n FROM payment_methods WHERE tenant_id=$1 AND client_id=$2', [
        tenantId,
        primary,
      ])
    ).rows[0].n,
    '0',
  );
  assert.equal(
    (await fixture.query('SELECT state FROM autopay_instructions WHERE id=$1', [instruction])).rows[0].state,
    'paused',
  );
  assert.equal(
    (await fixture.query('SELECT verification_state FROM bank_authorizations WHERE id=$1', [mandate])).rows[0]
      .verification_state,
    'revoked',
  );
  for (const [table, key] of [
    ['portal_sessions', portalSession],
    ['portal_grants', portalGrant],
  ]) {
    assert.ok(
      (await fixture.query('SELECT revoked_at FROM ' + table + ' WHERE id=$1', [key])).rows[0].revoked_at,
    );
  }
  await assert.rejects(
    fixture.query(
      "INSERT INTO payment_attempts(tenant_id,client_id,gateway_id,method_id,currency,principal_minor,channel,state,idempotency_key) VALUES($1,$2,$3,$4,'USD',4200,'ach','created','after-merge')",
      [tenantId, source, gateway, method],
    ),
    { code: '23514' },
  );
  assert.equal(
    (
      await fixture.query(
        "SELECT count(*) n FROM outbox_events WHERE tenant_id=$1 AND topic='client.merged'",
        [tenantId],
      )
    ).rows[0].n,
    '1',
  );
});
