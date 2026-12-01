import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  inspectQuoteUpload,
  storeQuoteAsset,
  reuseCatalogQuoteAsset,
  readQuoteAsset
} from '../../packages/domains/src/quote-media.ts';
import { test, describe, it, before, after } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { priceQuote, priceAssembly } from '../../packages/domains/src/quote-pricing.ts';
import { snapshotCatalogItem, persistAssemblySnapshot } from '../../packages/domains/src/pricebook.ts';
import { setBookableService } from '../../packages/domains/src/booking.ts';
import { pricebookResolvers } from '../../services/api/src/pricebook-api.ts';
import type { ApiContext } from '../../services/api/src/staff-context.ts';

test('prices optional quote selections, discounts, tax, deposit, and margin using integer or scaled decimal arithmetic', () => {
  const values = [
    {
      id: 'required',
      quantity: '1.25',
      unitPriceMinor: '101',
      unitCostMinor: '32',
      discountBps: 1000,
      taxBps: 600
    },
    {
      id: 'recommended',
      quantity: '2',
      unitPriceMinor: '255',
      unitCostMinor: '100',
      isOptional: true,
      isPreselected: true
    },
    { id: 'optional', quantity: '1', unitPriceMinor: '199', isOptional: true }
  ];
  const p = priceQuote(values, { depositMode: 'percent', depositBps: 2500 });
  assert.deepEqual(
    [
      p.subtotalMinor,
      p.discountMinor,
      p.taxMinor,
      p.totalMinor,
      p.depositMinor,
      p.costMinor,
      p.profitMinor,
      p.marginBps
    ],
    ['636', '13', '7', '630', '158', '240', '383', 6148]
  );
  const deselected = priceQuote(values, {
    selectedOptionalIds: [],
    depositMode: 'fixed',
    depositAmountMinor: '99999'
  });
  assert.equal(deselected.totalMinor, '120');
  assert.equal(deselected.depositMinor, '120');
  assert.equal(deselected.lines[1].selected, false);
  assert.throws(() => priceQuote(values, { selectedOptionalIds: ['required'] }), /optional/);
  assert.equal(
    priceQuote([{ id: 'a', quantity: '1', unitPriceMinor: '9007199254740993' }]).totalMinor,
    '9007199254740993'
  );
  assert.throws(
    () => priceQuote([{ id: 'a', quantity: '2', unitPriceMinor: '9223372036854775807' }]),
    /ledger range/
  );
  assert.equal(
    priceQuote([{ id: 'a', quantity: '1', unitPriceMinor: '0', unitCostMinor: '10' }]).marginBps,
    null
  );
  assert.equal(
    priceQuote([{ id: 'a', quantity: '1', unitPriceMinor: '1000', discountBps: 1000 }], {
      globalDiscountBps: 1000
    }).discountMinor,
    '190'
  );
  assert.deepEqual(
    priceAssembly([
      { name: 'part', kind: 'material', unitCostMinor: '1000', quantity: '2', markupBps: 2000 },
      { name: 'work', kind: 'labor', unitCostMinor: '3000', quantity: '1', markupBps: 2000 }
    ]),
    { unitCostMinor: '5000', unitPriceMinor: '6000' }
  );
});

describe('Pricebook and historical quote CSV', () => {
  const { Mutation: mut, Query: query } = pricebookResolvers;
  const t = randomUUID(),
    owner = randomUUID(),
    user = randomUUID(),
    session = randomUUID(),
    client = randomUUID(),
    contact = randomUUID();
  let fixture: Pool, db: Pool, ctx: ApiContext;

  async function tx<T>(fn: (c: PoolClient) => Promise<T>) {
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
      const v = await fn(c);
      await c.query('COMMIT');
      return v;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
  before(async () => {
    assert(process.env.FSM_DATABASE_URL && process.env.FSM_TEST_DATABASE_URL);
    db = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    ctx = {
      appPool: db,
      transport: 'tls',
      actor: { tenantId: t, memberId: owner, identityId: user, sessionId: session, roleKey: 'owner' }
    };
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Price Test','US','USD')",
      [t]
    );
    await fixture.query(
      `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
    VALUES($1,'Grow',1,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),4900)`,
      [t]
    );
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [user, user + '@example.test']);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Office','owner','active')",
      [t, owner, user]
    );
    await fixture.query(
      `INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,$4,'test',1,now(),now()+interval '24 hours')`,
      [t, session, owner, randomBytes(32)]
    );
    await fixture.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Casey')",
      [t, client]
    );
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'Casey')",
      [t, contact, client]
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email','casey@example.test',true)",
      [t, contact]
    );
  });
  after(async () => {
    await Promise.all([db?.end(), fixture?.end()]);
  });
  const csv = (numbers: string[]) =>
    'quoteNumber,clientEmail,currency,itemName,quantity,unitPriceMinor\n' +
    numbers.map((n, i) => n + ',casey@example.test,USD,"Filter, oil",1,' + (1200 + i)).join('\n');
  const stage = (source: string) =>
    mut.stageQuoteCsv(null, { input: { commandId: randomUUID(), csv: source } }, ctx);
  it('a booking catalog price change rejects stale Pricebook edits, including an idempotent booking retry', async () => {
    const input = {commandId:randomUUID(),name:'Diagnostic visit',unitPriceMinor:'4500',durationMinutes:30,quantityAllowed:false,published:true};
    const service = await tx(c => setBookableService(c,t,input));
    const {catalog_item_id: catalogId} = (await fixture.query('SELECT catalog_item_id FROM services WHERE tenant_id=$1 AND id=$2',[t,service.id])).rows[0];
    const first = await tx(c => snapshotCatalogItem(c,t,catalogId,'USD'));
    const change = {...input,commandId:randomUUID(),serviceId:service.id,unitPriceMinor:'6000'};
    await tx(c => setBookableService(c,t,change));
    await tx(c => setBookableService(c,t,change));
    await assert.rejects(mut.savePricebookItem(null,{input:{commandId:randomUUID(),id:catalogId,expectedRevision:first.revision,
      name:first.name,kind:'service',currency:'USD',unitPriceMinor:first.unitPriceMinor}},ctx), /changed/);
    const current = await tx(c => snapshotCatalogItem(c,t,catalogId,'USD'));
    assert.equal(current.unitPriceMinor,'6000');
    assert.equal(current.revision, first.revision+1);
  });
  it('recalculates assembly prices when a component changes, retaining the exact accepted cost snapshot', async () => {
    const save = (input: Parameters<typeof mut.savePricebookItem>[1]['input']) =>
      mut.savePricebookItem(null, { input }, ctx);
    const material = await save({
      commandId: randomUUID(),
      kind: 'material',
      name: 'Fitting',
      currency: 'USD',
      unitCostMinor: '1000'
    });
    const labor = await save({
      commandId: randomUUID(),
      kind: 'labor',
      name: 'Install',
      currency: 'USD',
      unitCostMinor: '3000'
    });
    const command = {
      commandId: randomUUID(),
      kind: 'assembly' as const,
      name: 'Valve service',
      currency: 'USD',
      markupBps: 2000,
      components: [
        { itemId: material.id, quantity: '2' },
        { itemId: labor.id, quantity: '1' }
      ]
    };
    const assembly = await save(command);
    assert.deepEqual(assembly, await save(command));
    assert.equal(assembly.unitPriceMinor, '6000');
    assert.equal(assembly.unitCostMinor, '5000');
    const q = (
      await fixture.query(
        "INSERT INTO quotes(tenant_id,client_id,quote_number,currency,status) VALUES($1,$2,'A','USD','draft') RETURNING id",
        [t, client]
      )
    ).rows[0].id;
    const line = (
      await fixture.query(
        `INSERT INTO quote_lines(tenant_id,quote_id,catalog_item_id,name,position,quantity,unit_price_minor,unit_cost_minor,markup_rate) VALUES($1,$2,$3,'Valve service',1,1,6000,5000,.20) RETURNING id`,
        [t, q, assembly.id]
      )
    ).rows[0].id;
    await tx((c) => persistAssemblySnapshot(c, t, line, assembly.components));
    const updated = await save({
      commandId: randomUUID(),
      kind: 'material',
      id: material.id,
      expectedRevision: material.revision,
      name: 'Fitting',
      currency: 'USD',
      unitCostMinor: '1500'
    });
    assert.equal(updated.revision, 2);
    assert.equal((await tx((c) => snapshotCatalogItem(c, t, assembly.id, 'USD'))).unitPriceMinor, '7200');
    assert.deepEqual(
      (
        await fixture.query(
          'SELECT unit_cost_minor FROM quote_assembly_costs WHERE tenant_id=$1 AND quote_line_id=$2 ORDER BY unit_cost_minor',
          [t, line]
        )
      ).rows,
      [{ unit_cost_minor: '1000' }, { unit_cost_minor: '3000' }]
    );
    await assert.rejects(
      save({ ...command, id: assembly.id, expectedRevision: 1, commandId: randomUUID() }),
      /changed/
    );
    const path = fileURLToPath(new URL('./fixtures/inspection-flower.jpg', import.meta.url));
    const inspection = await inspectQuoteUpload(path, 'image/jpeg', 'line');
    const awaitedImage = await readFile(path);
    const asset = await tx((c) =>
      storeQuoteAsset(c, {
        tenant: t,
        quote: q,
        member: owner,
        command: randomUUID(),
        name: 'Valve.jpg',
        type: 'image/jpeg',
        kind: 'line',
        path,
        hash: createHash('sha256').update(awaitedImage).digest(),
        inspection
      })
    );
    await fixture.query(
      'UPDATE quote_lines SET image_asset_id=$3,image_bytes=$4 WHERE tenant_id=$1 AND id=$2',
      [t, line, asset.assetId, asset.byteCount]
    );
    const from = await mut.saveQuoteItemToCatalog(
      null,
      { input: { commandId: randomUUID(), quoteId: q, lineId: line } },
      ctx
    );
    assert.deepEqual([from.unitCostMinor, from.unitPriceMinor, from.markupBps], ['5000', '6000', 2000]);
    assert.equal(from.imageAssetId, asset.assetId);
    const otherQuote = (
      await fixture.query(
        "INSERT INTO quotes(tenant_id,client_id,quote_number,currency,status) VALUES($1,$2,'A-2','USD','draft') RETURNING id",
        [t, client]
      )
    ).rows[0].id;
    assert.equal(await tx((c) => readQuoteAsset(c, t, otherQuote, asset.assetId)), null);
    await tx((c) => reuseCatalogQuoteAsset(c, t, otherQuote, from.id, owner));
    assert.deepEqual(
      (await tx((c) => readQuoteAsset(c, t, otherQuote, asset.assetId)))?.bytes,
      inspection.preview
    );
    assert((await query.pricebookCatalog(null, null, ctx)).some((x) => x.id === from.id));
  });
  it('validates whole files, unambiguous customer matches and all size/line limits before writing a quote', async () => {
    const largest = await stage(csv(Array.from({ length: 5000 }, (_, i) => 'bulk-' + Math.floor(i / 100))));
    assert.equal(largest.quoteCount, 50);
    assert.equal(largest.rowCount, 5000);
    await mut.cancelQuoteCsv(null, { input: { transferId: largest.transferId } }, ctx);
    await assert.rejects(stage(csv(Array(101).fill('too-many'))), /100 line/);
    await assert.rejects(stage(csv(Array(5001).fill('too-many'))), /5,000|5000/);
    await assert.rejects(
      stage(csv(['unmatched']).replace('casey@example.test', 'missing@example.test')),
      /match/
    );
    await fixture.query("INSERT INTO clients(tenant_id,kind,display_name) VALUES($1,'person','Casey')", [t]);
    await assert.rejects(
      stage(csv(['ambiguous']).replace('clientEmail', 'clientName').replace('casey@example.test', 'Casey')),
      /ambiguous/
    );
    await assert.rejects(stage(csv(['flag']).replace('unitPriceMinor', 'unknownCustomField')), /unsupported/);
    const a = await stage(csv(['cancel']));
    assert.equal(a.status, 'validated');
    assert.equal(
      (await mut.cancelQuoteCsv(null, { input: { transferId: a.transferId } }, ctx)).status,
      'cancelled'
    );
    await assert.rejects(mut.commitQuoteCsv(null, { input: { transferId: a.transferId } }, ctx), /validated/);
  });
  it('commits once, reverts untouched quote batches atomically and permits reimporting the released number', async () => {
    const a = await stage(csv(['historical1', 'historical1', 'historical2']));
    const action = { input: { transferId: a.transferId } };
    const commits = await Promise.all([1, 2].map(() => mut.commitQuoteCsv(null, action, ctx)));
    assert.deepEqual(commits[0], commits[1]);
    assert.equal(commits[0].quoteCount, 2);
    assert.equal(
      (
        await fixture.query(
          'SELECT count(*)::int n FROM quote_lines l JOIN quotes q ON(q.tenant_id,q.id)=(l.tenant_id,l.quote_id) WHERE q.tenant_id=$1 AND q.import_id=$2',
          [t, a.transferId]
        )
      ).rows[0].n,
      3
    );
    await assert.rejects(stage(csv(['historical1'])), /already uses/);
    assert.equal((await mut.revertQuoteCsv(null, action, ctx)).status, 'reverted');
    assert.equal((await mut.revertQuoteCsv(null, action, ctx)).status, 'reverted');
    const b = await stage(csv(['historical1', 'historical2']));
    await mut.commitQuoteCsv(null, { input: { transferId: b.transferId } }, ctx);
    await fixture.query(
      "UPDATE quote_lines l SET name='Edited directly' FROM quotes q WHERE (q.tenant_id,q.id)=(l.tenant_id,l.quote_id) AND q.tenant_id=$1 AND q.import_id=$2 AND q.quote_number='historical2'",
      [t, b.transferId]
    );
    await assert.rejects(
      mut.revertQuoteCsv(null, { input: { transferId: b.transferId } }, ctx),
      /entire batch/
    );
    assert.equal(
      (
        await fixture.query(
          'SELECT count(*)::int n FROM quotes WHERE tenant_id=$1 AND import_id=$2 AND reverted_at IS NULL',
          [t, b.transferId]
        )
      ).rows[0].n,
      2
    );
    assert(
      (await query.quoteImportHistory(null, null, ctx)).some(
        (x) => x.transferId === a.transferId && x.status === 'reverted'
      )
    );
  });
  it('rejects revoked administrator sessions and hides protected costs from the customer quote picker', async () => {
    await fixture.query("UPDATE members SET role_key='manager' WHERE tenant_id=$1 AND id=$2", [t, owner]);
    await assert.rejects(query.pricebookCatalog(null, null, ctx), /unavailable/);
    const choices = await query.quoteCatalogChoices(null, { clientId: client }, ctx);
    assert(choices.length);
    assert(choices.every((x) => x.unitCostMinor === null && x.markupBps === null && !x.components.length));
    await assert.rejects(stage(csv(['denied'])), /unavailable/);
    await fixture.query('UPDATE access_sessions SET revoked_at=now() WHERE tenant_id=$1 AND id=$2', [
      t,
      session
    ]);
    await assert.rejects(query.quoteCatalogChoices(null, { clientId: client }, ctx), /session/);
  });
});

test('CSV parser accepts the full 5000 rows with long descriptions beyond the CRM import size', async () => {
  const { parseQuoteCsv } = await import('../../packages/domains/src/quote-csv.ts');
  const header = 'quoteNumber,clientName,currency,itemName,description,quantity,unitPriceMinor\n';
  const csv =
    header +
    Array.from({ length: 5000 }, (_, i) =>
      [String(i), 'Casey', 'USD', 'Paint', 'x'.repeat(650), '1', '10'].join(',')
    ).join('\n');
  assert(Buffer.byteLength(csv) > 2500000);
  assert.equal(parseQuoteCsv(csv).length, 5000);
});
