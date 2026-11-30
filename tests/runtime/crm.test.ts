import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import * as crm from '../../packages/domains/src/crm.ts';

test('CRM operations in real tenant transactions', async (t) => {
  assert(process.env.FSM_DATABASE_URL && process.env.FSM_TEST_DATABASE_URL);
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  t.after(() => Promise.all([admin.end(), app.end()]).then(() => undefined));
  const tenantId = randomUUID(),
    foreign = randomUUID();
  const owner = { tenantId, memberId: randomUUID(), sessionId: randomUUID() };
  const tech = { tenantId, memberId: randomUUID(), sessionId: randomUUID() };
  type Actor = typeof owner;
  async function run<T>(actor: Actor, cmd: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await app.connect();
    try {
      await db.query('BEGIN');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [actor.tenantId]);
      const result = await cmd(db);
      await db.query('COMMIT');
      return result;
    } catch (e) {
      await db.query('ROLLBACK');
      throw e;
    } finally {
      db.release();
    }
  }
  await admin.query(
    "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'CRM','US','USD'),($2,'Outside','US','USD')",
    [tenantId, foreign],
  );
  await admin.query(
    `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
   VALUES($1,'Connect',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),19900)`,
    [tenantId],
  );
  for (const [actor, role] of [
    [owner, 'owner'],
    [tech, 'field_crew'],
  ] as const) {
    const who = randomUUID();
    await admin.query('INSERT INTO identities(id,email) VALUES($1,$2)', [who, who + '@example.test']);
    await admin.query(
      `INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state)
      VALUES($1,$2,$3,'CRM staff',$4,'active')`,
      [tenantId, actor.memberId, who, role],
    );
    await admin.query(
      `INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at)
      VALUES($1,$2,$3,$4,'fixture',1,now(),now()+interval '1 hour')`,
      [tenantId, actor.sessionId, actor.memberId, randomBytes(32)],
    );
  }
  const source = await run(owner, (db) =>
    crm.saveLeadSource(db, owner, { requestId: randomUUID(), name: 'Trade fair' }),
  );
  const create: crm.CreateClientInput = {
    requestId: randomUUID(),
    kind: 'company',
    displayName: 'Bright House',
    leadSourceId: source.id,
    attribution: { source: 's', medium: 'm', campaign: 'c', term: 't', content: 'v' },
    contact: {
      displayName: 'Ian',
      methods: [
        { kind: 'email', value: ' IAN@EXAMPLE.TEST ', primary: true },
        { kind: 'phone', value: '+1 (503) 555-9876' },
      ],
    },
  };
  const [client, retry] = await Promise.all([
    run(owner, (d) => crm.createClient(d, owner, create)),
    run(owner, (d) => crm.createClient(d, owner, create)),
  ]);
  assert.deepEqual(client, retry);
  const id = client.id;
  const other = await run(owner, (d) =>
    crm.createClient(d, owner, { requestId: randomUUID(), displayName: 'Other', kind: 'person' }),
  );
  const foreignId = (
    await admin.query<{ id: string }>(
      "INSERT INTO clients(tenant_id,display_name,kind) VALUES($1,'Bright House','person') RETURNING id",
      [foreign],
    )
  ).rows[0].id;
  const error = (code: crm.CrmError['code']) => (e: unknown) => e instanceof crm.CrmError && e.code === code;
  await t.test(
    'idempotency, atomic rollback, literal directory search, attribution and limited duplicate matching',
    async () => {
      assert.equal(
        (await admin.query('SELECT count(*) n FROM audit_events WHERE request_id=$1', [create.requestId]))
          .rows[0].n,
        '1',
      );
      await assert.rejects(
        run(owner, (d) => crm.createClient(d, owner, { ...create, displayName: 'Different payload' })),
        error('CONFLICT'),
      );
      await assert.rejects(
        run(owner, (d) =>
          crm.createClient(d, owner, {
            ...create,
            requestId: randomUUID(),
            displayName: 'Rolled back',
            contact: { displayName: 'invalid', methods: [{ kind: 'email', value: 'not email' }] },
          }),
        ),
        error('INVALID_INPUT'),
      );
      assert.deepEqual(await run(owner, (d) => crm.clientDirectory(d, owner, { search: 'Rolled back' })), []);
      for (const search of ['bright house', 'ian@example.test', '+15035559876']) {
        assert.deepEqual(
          (await run(owner, (d) => crm.clientDirectory(d, owner, { search }))).map((c) => c.id),
          [id],
        );
      }
      assert.deepEqual(await run(owner, (d) => crm.clientDirectory(d, owner, { search: '%' })), []);
      assert.deepEqual(
        await run(owner, (d) => crm.findIntakeDuplicateIds(d, tenantId, { phone: '+1 (503) 555-9876' })),
        [id],
      );
      assert.deepEqual(
        await run(owner, (d) => crm.findIntakeDuplicateIds(d, foreign, { email: 'IAN@example.test' })),
        [],
      );
      assert.deepEqual(
        (await run(owner, (d) => crm.duplicateCandidates(d, owner, { email: 'Ian@example.test' }))).map(
          (c) => c.id,
        ),
        [id],
      );
      const record = await run(owner, (d) => crm.clientDetail(d, owner, { clientId: id }));
      assert.deepEqual(record.attributions, [
        { source: 's', medium: 'm', campaign: 'c', term: 't', content: 'v' },
      ]);
      assert.equal(record.contacts[0].methods.length, 2);
      await assert.rejects(
        run(owner, (d) => crm.clientDetail(d, owner, { clientId: foreignId })),
        error('NOT_FOUND'),
      );
    },
  );
  let propertyId: string;
  await t.test(
    'contacts, property pins, communication preferences, revision guards and cross-client billing assignments',
    async () => {
      const property = {
        requestId: randomUUID(),
        clientId: id,
        label: 'Home',
        addressLine: '1 Main',
        city: 'Medford',
        countryCode: 'US',
        latitude: 42.3,
        longitude: -122.8,
      };
      const first = await run(owner, (d) => crm.createProperty(d, owner, property));
      propertyId = first.id;
      const second = await run(owner, (d) =>
        crm.createProperty(d, owner, { ...property, requestId: randomUUID(), label: 'Office' }),
      );
      assert.equal(first.clientId, id);
      const changed = await run(owner, (d) =>
        crm.updateProperty(d, owner, {
          ...property,
          requestId: randomUUID(),
          propertyId: first.id,
          expectedRevision: first.revision,
          latitude: 42.31,
        }),
      );
      assert.equal(changed.latitude, 42.31);
      await assert.rejects(
        run(owner, (d) =>
          crm.updateProperty(d, owner, {
            ...property,
            requestId: randomUUID(),
            propertyId: first.id,
            expectedRevision: first.revision,
          }),
        ),
        error('CONFLICT'),
      );
      const contact = await run(owner, (d) =>
        crm.createClientContact(d, owner, {
          requestId: randomUUID(),
          clientId: id,
          displayName: 'Sue',
          roleLabel: 'Manager',
          billingContact: true,
          hubAccess: true,
          emailAllowed: true,
          smsAllowed: false,
          methods: [{ kind: 'email', value: 'sue@example.test', primary: true }],
        }),
      );
      const foreignContact = await run(owner, (d) =>
        crm.createClientContact(d, owner, {
          requestId: randomUUID(),
          clientId: other.id,
          displayName: 'Lee',
        }),
      );
      for (const p of [first, second])
        await run(owner, (d) =>
          crm.assignPropertyContact(d, owner, {
            requestId: randomUUID(),
            clientId: id,
            propertyId: p.id,
            contactId: contact.id,
            billingContact: true,
          }),
        );
      await assert.rejects(
        run(owner, (d) =>
          crm.assignPropertyContact(d, owner, {
            requestId: randomUUID(),
            clientId: id,
            propertyId: first.id,
            contactId: foreignContact.id,
          }),
        ),
        error('NOT_FOUND'),
      );
      const changedContact = await run(owner, (d) =>
        crm.updateClientContact(d, owner, {
          requestId: randomUUID(),
          expectedRevision: contact.revision,
          clientId: id,
          contactId: contact.id,
          displayName: 'Sue B.',
          billingContact: true,
          emailAllowed: false,
        }),
      );
      assert.equal(changedContact.emailAllowed, false);
      assert.equal(changedContact.methods[0].value, 'sue@example.test');
      const originalMethodId = changedContact.methods[0].id;
      await admin.query('UPDATE contact_methods SET verified_at=now() WHERE id=$1', [originalMethodId]);
      const updated = await run(owner, (d) =>
        crm.setContactMethods(d, owner, {
          requestId: randomUUID(),
          clientId: id,
          contactId: contact.id,
          methods: [
            { kind: 'email', value: 'sue@example.test' },
            { kind: 'email', value: 'private@example.test', primary: true },
          ],
        }),
      );
      assert.equal(updated.methods.find((m) => m.primary)?.value, 'private@example.test');
      assert.equal(updated.methods.find((m) => m.value === 'sue@example.test')?.id, originalMethodId);
      assert.ok(
        (await admin.query('SELECT verified_at FROM contact_methods WHERE id=$1', [originalMethodId])).rows[0]
          .verified_at,
      );
      assert.deepEqual(
        (await run(owner, (d) => crm.clientDetail(d, owner, { clientId: id }))).properties.map(
          (p) => p.contactIds,
        ),
        [[contact.id], [contact.id]],
      );
    },
  );
  await t.test(
    'scoped reads and bulk edits recheck every client and never expose out-of-scope candidates',
    async () => {
      await admin.query(
        `INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by)
      VALUES ($1,$2,'clients','read','assigned','allow',$3),($1,$2,'clients','edit','assigned','allow',$3)`,
        [tenantId, tech.memberId, owner.memberId],
      );
      assert.deepEqual(await run(tech, (d) => crm.clientDirectory(d, tech, {})), []);
      assert.deepEqual(
        await run(tech, (d) => crm.duplicateCandidates(d, tech, { email: 'ian@example.test' })),
        [],
      );
      const job = (
        await admin.query(
          `INSERT INTO jobs(tenant_id,client_id,property_id,job_number,kind,title,status,currency)
      VALUES ($1,$2,$3,15,'one_off','CRM work','active','USD') RETURNING id`,
          [tenantId, id, propertyId],
        )
      ).rows[0];
      const item = (
        await admin.query(
          `INSERT INTO schedule_items(tenant_id,title,kind,tzid,duration_minutes,state)
        VALUES($1,'Test','visit','UTC',30,'open') RETURNING id`,
          [tenantId],
        )
      ).rows[0];
      await admin.query(
        'INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES ($1,$2,$3,1)',
        [tenantId, job.id, item.id],
      );
      await admin.query(
        'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
        [tenantId, item.id, tech.memberId],
      );
      assert.deepEqual(
        (await run(tech, (d) => crm.clientDirectory(d, tech, {}))).map((r) => r.id),
        [id],
      );
      await assert.rejects(
        run(tech, (d) =>
          crm.bulkTagClients(d, tech, {
            requestId: randomUUID(),
            clientIds: [id, other.id],
            add: ['mailed'],
            remove: [],
          }),
        ),
        error('NOT_FOUND'),
      );
      assert.equal(
        await run(tech, (d) =>
          crm.bulkTagClients(d, tech, {
            requestId: randomUUID(),
            clientIds: [id],
            add: ['mailed', 'north'],
            remove: [],
          }),
        ),
        2,
      );
      assert.deepEqual(
        (await run(tech, (d) => crm.clientDirectory(d, tech, { tag: 'mailed' }))).map((r) => r.id),
        [id],
      );
      assert.equal(
        await run(tech, (d) =>
          crm.bulkTagClients(d, tech, {
            requestId: randomUUID(),
            clientIds: [id],
            add: ['north'],
            remove: ['mailed'],
          }),
        ),
        1,
      );
      assert.deepEqual((await run(owner, (d) => crm.clientDetail(d, owner, { clientId: id }))).tags, [
        'north',
      ]);
    },
  );
  await t.test(
    'protected lifecycle, optimistic updates, archive/restore, source locking and capacity',
    async () => {
      const earlier = (await admin.query('SELECT converted_at,revision FROM clients WHERE id=$1', [id]))
        .rows[0];
      assert.ok(earlier.converted_at);
      const converted = await run(owner, (d) =>
        crm.convertLead(d, owner, { requestId: randomUUID(), clientId: id }),
      );
      assert.equal(converted.lifecycle, 'client');
      assert.equal(converted.revision, Number(earlier.revision));
      const edit = {
        requestId: randomUUID(),
        clientId: id,
        displayName: 'Bright Renovations',
        kind: 'company' as const,
        expectedRevision: converted.revision,
      };
      const edited = await run(owner, (d) => crm.editClient(d, owner, edit));
      assert.equal(edited.displayName, edit.displayName);
      await assert.rejects(
        run(owner, (d) => crm.editClient(d, owner, { ...edit, requestId: randomUUID() })),
        error('CONFLICT'),
      );
      await admin.query(
        'UPDATE client_attributions SET source_locked=true WHERE tenant_id=$1 AND client_id=$2',
        [tenantId, id],
      );
      await assert.rejects(
        run(owner, (d) =>
          crm.editClient(d, owner, {
            ...edit,
            leadSourceId: null,
            expectedRevision: edited.revision,
            requestId: randomUUID(),
          }),
        ),
        error('CONFLICT'),
      );
      const archived = await run(owner, (d) =>
        crm.setClientArchived(d, owner, {
          requestId: randomUUID(),
          clientId: id,
          expectedRevision: edited.revision,
          archived: true,
        }),
      );
      assert.ok(archived.archived);
      assert.deepEqual(
        (await run(owner, (d) => crm.clientDirectory(d, owner, { archived: true }))).map((r) => r.id),
        [id],
      );
      const restored = await run(owner, (d) =>
        crm.setClientArchived(d, owner, {
          requestId: randomUUID(),
          clientId: id,
          expectedRevision: archived.revision,
          archived: false,
        }),
      );
      assert.equal(restored.archived, false);
      await admin.query(
        "INSERT INTO lead_sources(tenant_id,name,slot,origin) SELECT $1,'seed-'||n,n,'default' FROM generate_series(2,99)n",
        [tenantId],
      );
      const raced = await Promise.allSettled(
        ['First', 'Second'].map((name) =>
          run(owner, (d) => crm.saveLeadSource(d, owner, { requestId: randomUUID(), name })),
        ),
      );
      assert.equal(raced.filter((r) => r.status === 'fulfilled').length, 1);
      assert.equal((await run(owner, (d) => crm.leadSources(d, owner, {}))).length, 100);
    },
  );
});
