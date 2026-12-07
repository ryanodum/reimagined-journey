import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {receiptSchema, sqliteReceipts, type ReceiptDatabase} from '../../apps/mobile/src/receipt-store.ts';

test('native receipt reservation survives reopen, serializes competing forms and accepts a separate identical payment', t => {
  const dir = mkdtempSync(join(tmpdir(), 'field-receipts-'));
  const connections = new Set<DatabaseSync>();
  t.after(() => { for (const db of connections) db.close(); rmSync(dir, {recursive:true, force:true}); });
  function partition(member: string) {
    const db = new DatabaseSync(join(dir, member + '.db'));
    connections.add(db);
    db.exec(receiptSchema);
    const sql: ReceiptDatabase = {
      async execAsync(query) { db.exec(query); },
      async getFirstAsync<T>(query:string, ...args:string[]) {return db.prepare(query).get(...args) as T ?? null;},
      async runAsync(query,...args) {return db.prepare(query).run(...args);}
    };
    return {db, store: sqliteReceipts(sql,randomUUID)};
  }
  async function check() {
    const {db,store} = partition('first');
    const i = {invoiceId:randomUUID(), method:'cash' as const, amountMinor:'3500', receivedOn:'2026-12-06',reference:'Cash desk 35'};
    const [first, other] = await Promise.all([store.begin(i,null), store.begin(i,null)]);
    assert.equal(first.created,true);
    assert.equal(await store.pendingCount(),1);
    assert.deepEqual(other,{created:false,slot:first.slot});
    db.close(); connections.delete(db);
    const reopened = partition('first').store;
    assert.deepEqual(await reopened.read(i.invoiceId),first.slot);
    assert.equal(await partition('another').store.read(i.invoiceId),null);
    const anotherInvoice = await reopened.begin({...i,invoiceId:randomUUID()},null);
    assert.notEqual(anotherInvoice.slot.commandId,first.slot.commandId);
    const done = await reopened.finish(i.invoiceId,first.slot.commandId);
    assert.deepEqual(done,{commandId:first.slot.commandId,input:null});
    assert.equal(await reopened.pendingCount(),1);
    assert.deepEqual(await reopened.begin(i,null),{slot:done,created:false});
    const repeat = await reopened.begin(i,first.slot.commandId);
    assert.equal(repeat.created,true);
    assert.notEqual(repeat.slot.commandId,first.slot.commandId);
    await reopened.finish(i.invoiceId,first.slot.commandId);
    assert.deepEqual(await reopened.read(i.invoiceId),repeat.slot);
  }
  return check();
});
