import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { importClients, exportClients } from '../../packages/domains/src/crm-files.ts';
import { parseImport, csvFile, decodeSource } from '../../packages/domains/src/crm-file-formats.ts';
import type { Row } from '../../packages/domains/src/crm-file-formats.ts';

test('administrator client portability through real PostgreSQL roles', async (test) => {
  assert(process.env.FSM_DATABASE_URL && process.env.FSM_TEST_DATABASE_URL);
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  test.after(() => Promise.all([app.end(), fixture.end()]).then(() => undefined));
  async function seed(role: string) {
    const tenantId = randomUUID(),
      identity = randomUUID(),
      actor = { tenantId, memberId: randomUUID(), sessionId: randomUUID() };
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Portability','US','USD')",
      [tenantId]
    );
    await fixture.query(
      `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
      VALUES($1,'Connect',1,'paid','month_to_month',tstzrange(now()-interval '1 day',null),13900)`,
      [tenantId]
    );
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [identity, identity + '@example.test']);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Person',$4,'active')",
      [tenantId, actor.memberId, identity, role]
    );
    await fixture.query(
      `INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at)
      VALUES($1,$2,$3,$4,'test',1,now(),now()+interval '1 day')`,
      [tenantId, actor.sessionId, actor.memberId, randomBytes(32)]
    );
    return actor;
  }
  const owner = await seed('owner'),
    newOwner = await seed('admin'),
    field = await seed('field_crew');
  async function tx<T>(actor: typeof owner, operation: (db: PoolClient) => Promise<T>) {
    const db = await app.connect();
    try {
      await db.query('BEGIN');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [actor.tenantId]);
      const value = await operation(db);
      await db.query('COMMIT');
      return value;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }
  const encode = (s: string) => Buffer.from(s).toString('base64');
  const command = {
    requestId: randomUUID(),
    format: 'tsv' as const,
    mapping: [{ header: 'Customer', field: 'displayName' }],
    contentBase64: encode(
      'Customer\temail\taddressLine\tcity\tcountryCode\ttags\topeningBalanceMinor\n"Agave, Inc"\tAGAVE@example.test\tFirst Lane\tTroy\tUS\tgarden|priority\t9800\n"Agave, Inc"\tagave@example.test\tSecond Lane\tTroy\tUS\tgarden\t9800'
    )
  };
  await assert.rejects(
    tx(field, (db) => importClients(db, field, command)),
    { code: 'FORBIDDEN' }
  );
  const initial = await tx(owner, (db) => importClients(db, owner, command));
  const metadata = await fixture.query('SELECT content_sha256 FROM data_transfers WHERE tenant_id=$1 AND id=$2', [
    owner.tenantId,
    initial.transferId
  ]);
  assert.deepEqual(
    metadata.rows[0].content_sha256,
    createHash('sha256').update(Buffer.from(command.contentBase64, 'base64')).digest()
  );
  assert.equal(initial.clientCount, 1);
  assert.equal(initial.createdCount, 1);
  assert.equal(initial.updatedCount, 0);
  assert.deepEqual(await tx(owner, (db) => importClients(db, owner, command)), initial);
  const journals = await fixture.query<{ debit: string; credit: string; posted: boolean }>(
    `SELECT sum(l.debit_minor)::text debit,sum(l.credit_minor)::text credit,e.posted FROM journal_entries e
    JOIN journal_lines l ON(l.tenant_id,l.entry_id)=(e.tenant_id,e.id) WHERE e.tenant_id=$1 GROUP BY e.id,e.posted`,
    [owner.tenantId]
  );
  assert.deepEqual(journals.rows, [{ debit: '9800', credit: '9800', posted: true }]);
  const exported = await tx(owner, (db) =>
    exportClients(db, owner, { requestId: randomUUID(), format: 'csv', tag: 'garden' })
  );
  const [row] = parseImport(Buffer.from(exported.files[0].contentBase64, 'base64'), 'csv');
  assert.equal(row.displayName, 'Agave, Inc');
  assert.equal(row.email, 'agave@example.test');
  assert.equal(row.openingBalanceMinor, '9800');
  const contacts = JSON.parse(row.contacts),
    properties = JSON.parse(row.properties);
  assert.equal(contacts.length, 1);
  assert.equal(properties.length, 2);
  properties[0].contacts = [{ id: contacts[0].id, billingContact: true }];
  properties[0].customFields = [{ name: 'Garden size', type: 'area', areaUnit: 'sqm', value: '89.5' }];
  const rich: Row = {
    ...row,
    displayName: '=Agave notes\nsecond line',
    properties: JSON.stringify(properties),
    customFields: JSON.stringify([{ name: 'Pet on site', type: 'boolean', value: true }]),
    openingBalanceMinor: '-125'
  };
  const csv = csvFile([rich]);
  assert.match(csv.toString(), /"'=Agave/);
  const copy = await tx(newOwner, (db) =>
    importClients(db, newOwner, { requestId: randomUUID(), format: 'csv', contentBase64: csv.toString('base64') })
  );
  assert.equal(copy.createdCount, 1);
  const key = randomUUID();
  const card = await tx(newOwner, (db) =>
    exportClients(db, newOwner, { requestId: key, format: 'vcard', tag: 'priority' })
  );
  assert.deepEqual(
    await tx(newOwner, (db) => exportClients(db, newOwner, { requestId: key, format: 'vcard', tag: 'priority' })),
    card
  );
  assert.equal(card.clientCount, 1);
  const text = Buffer.from(card.files[0].contentBase64, 'base64').toString();
  assert(text.includes('BEGIN:VCARD'));
  assert(text.split('\r\n').every((line) => Buffer.byteLength(line) <= 75));
  const restored = parseImport(Buffer.from(text), 'vcard')[0];
  assert.equal(restored.openingBalanceMinor, '-125');
  assert.equal(restored.displayName, rich.displayName);
  assert.equal(JSON.parse(restored.customFields)[0].value, true);
  assert.equal(
    JSON.parse(restored.properties).filter((p: { contacts: unknown[] }) => p.contacts.length).length,
    1
  );
  assert.equal(
    JSON.parse(restored.properties).flatMap((p: { customFields: { value: string }[] }) => p.customFields)[0]
      .value,
    '89.5'
  );
  const replayCard = await tx(newOwner, (db) =>
    importClients(db, newOwner, {
      requestId: randomUUID(),
      format: 'vcard',
      contentBase64: card.files[0].contentBase64
    })
  );
  assert.equal(replayCard.updatedCount, 1);
  assert.equal(replayCard.createdCount, 0);
  await assert.rejects(
    tx(owner, (db) => importClients(db, owner, { ...command, contentBase64: encode('displayName\nOther') })),
    { code: 'CONFLICT' }
  );
  // Even if a caller catches the failure and commits, the own savepoint rolls back earlier rows and financial mutations.
  await tx(owner, async (db) => {
    await assert.rejects(
      importClients(db, owner, {
        format: 'psv',
        requestId: randomUUID(),
        contentBase64: encode(
          'displayName|email|openingBalanceMinor\nTransient|transient@example.test|1000\nBad|broken|0'
        )
      }),
      { code: 'INVALID_INPUT' }
    );
  });
  assert.equal(
    Number(
      (await fixture.query('SELECT count(*) FROM clients WHERE tenant_id=$1', [owner.tenantId])).rows[0].count
    ),
    1
  );
  assert.equal(
    Number(
      (await fixture.query('SELECT count(*) FROM journal_entries WHERE tenant_id=$1', [owner.tenantId])).rows[0]
        .count
    ),
    1
  );
  await fixture.query(
    `INSERT INTO clients(tenant_id,display_name,kind) SELECT $1,'Export client '||n,'person' FROM generate_series(1,1499)n`,
    [owner.tenantId]
  );
  const split = await tx(owner, (db) => exportClients(db, owner, { requestId: randomUUID(), format: 'csv' }));
  assert.equal(split.clientCount, 1500);
  assert.deepEqual(
    split.files.map((file) => parseImport(Buffer.from(file.contentBase64, 'base64'), 'csv').length),
    [1499, 1]
  );
  assert.equal(
    (await tx(newOwner, (db) => exportClients(db, newOwner, { requestId: randomUUID(), format: 'csv' })))
      .clientCount,
    1
  );
});

test('file parser enforces quoted rows, UTF-8, field mapping and 5,000-row ceiling', () => {
  assert.deepEqual(parseImport(Buffer.from('displayName|email\n"Quoted|Person"|q@example.test'), 'psv'), [
    { displayName: 'Quoted|Person', email: 'q@example.test' }
  ]);
  assert.throws(() => parseImport(Buffer.from('displayName\n"unfinished'), 'csv'), { code: 'INVALID_INPUT' });
  assert.throws(() => parseImport(Buffer.from('displayName\n' + 'Name\n'.repeat(5001)), 'csv'), {
    code: 'INVALID_INPUT'
  });
  assert.throws(() => parseImport(Buffer.from('displayName,leadSource\nA,Custom'), 'csv'), {
    code: 'INVALID_INPUT'
  });
  assert.throws(() => decodeSource(Buffer.alloc(12_000_001).toString('base64'), 12_000_000), { code: 'INVALID_INPUT' });
  assert.equal(decodeSource(Buffer.alloc(12_000_000).toString('base64'), 12_000_000).length, 12_000_000);
  assert.deepEqual(
    parseImport(Buffer.from('Customer,ignore\nJoe,X'), 'csv', [
      { header: 'Customer', field: 'displayName' },
      { header: 'ignore', field: '' }
    ]),
    [{ displayName: 'Joe' }]
  );
  const standard = parseImport(
    Buffer.from('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Garden\\, Shop\r\nEMAIL:hello@example.test\r\nEND:VCARD\r\n'),
    'vcard'
  );
  assert.equal(standard[0].displayName, 'Garden, Shop');
});
