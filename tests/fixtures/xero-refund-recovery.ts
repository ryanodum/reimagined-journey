import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import type { Pool } from 'pg';
import { bookRail, type BookRail } from '../../packages/connectors/src/accounting.ts';

/** Exercise both remote commit boundaries while retaining the normal worker queue, policy and local ledger. */
export async function verifyXeroRefundRecovery(
  context: TestContext,
  fixture: Pool,
  tenant: string,
  connection: string,
  refund: string,
  pump: () => Promise<void>,
  retry: (itemId: string) => Promise<boolean>,
) {
  const native = bookRail(false),
    prototype = Object.getPrototypeOf(bookRail(true)) as BookRail;
  const localSend = prototype.send,
    originalFetch = globalThis.fetch;
  const reference = 'FW-R-' + refund;
  type Wire = Record<string, any>;
  const writes = { CreditNotes: [] as string[], Payments: [] as string[] };
  // Economic objects survive restart. The provider's six-minute request cache does not.
  const cache = new Map<string, Wire>();
  const credits: Wire[] = [],
    cash: Wire[] = [];
  let conflictingEvidence = false;
  const transport = context.mock.method(
    globalThis,
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname !== 'api.xero.com') {
        assert.equal(url.hostname, '127.0.0.1');
        return originalFetch(input, init);
      }
      const endpoint = url.pathname.split('/').at(-1);
      assert(endpoint === 'CreditNotes' || endpoint === 'Payments');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('Xero-tenant-id'), connection);
      if (init?.method === 'GET') {
        const query = url.searchParams.get('where');
        if (endpoint === 'Payments') {
          assert.equal(query, 'Reference==' + JSON.stringify(reference));
          return Response.json({
            Payments: cash.map((p) => (conflictingEvidence ? { ...p, Amount: 19 } : p)),
          });
        }
        assert(
          query === 'CreditNoteNumber==' + JSON.stringify(reference) ||
            query === 'Reference==' + JSON.stringify('Refund ' + refund.slice(0, 8)),
        );
        return Response.json({ CreditNotes: credits });
      }
      assert.equal(init?.method, 'PUT');
      const key = headers.get('Idempotency-Key');
      assert(key);
      writes[endpoint].push(key);
      if (cache.has(key)) return Response.json(cache.get(key));
      const doc = JSON.parse(String(init?.body))[endpoint][0];
      if (endpoint === 'CreditNotes') {
        assert.equal(doc.LineItems[0].UnitAmount, 20);
        assert.equal(doc.CreditNoteNumber, reference);
        assert.equal(doc.CurrencyCode, 'USD');
        assert(doc.Contact.ContactID);
        const credit = { ...doc, CreditNoteID: 'credit-20', Total: 20, RemainingCredit: 20 };
        credits.push(credit);
        cache.set(key, { CreditNotes: [credit] });
        throw new TypeError('Disconnected after credit note committed');
      }
      assert.equal(doc.Reference, reference);
      assert.deepEqual(doc.CreditNote, { CreditNoteID: 'credit-20' });
      assert.equal(doc.Amount, 20);
      assert(doc.Account.Code);
      if (writes.Payments.length === 1) return new Response('', { status: 503 });
      const payment = {
        ...doc,
        PaymentID: 'cash-refund-20',
        PaymentType: 'ARCREDITPAYMENT',
        Status: 'AUTHORISED',
      };
      cash.push(payment);
      credits[0].RemainingCredit = 0;
      credits[0].Status = 'PAID';
      cache.set(key, { Payments: [payment] });
      throw new TypeError('Disconnected after cash refund committed');
    },
  );

  const adapter = context.mock.method(
    prototype,
    'send',
    function (this: BookRail, ...args: Parameters<BookRail['send']>) {
      const [db, auth, doc, config, key, mapping] = args;
      if (auth.tenant !== tenant || doc.kind !== 'refund' || doc.id !== refund)
        return localSend.call(this, ...args);
      return native.send(
        db,
        { ...auth, access: 'test-wire', account: connection },
        doc,
        config,
        key,
        mapping,
      );
    },
  );
  try {
    for (const expected of ['retry', 'retry', 'retry', 'manual', 'sent']) {
      conflictingEvidence = expected === 'manual';
      await pump();
      const job = (
        await fixture.query(
          `SELECT s.state,s.external_ref,m.external_id,j.posted,
        (SELECT count(*)::int FROM financial_receipt_files f WHERE (f.tenant_id,f.refund_id)=(r.tenant_id,r.id)) receipts
        FROM accounting_sync_items s JOIN refunds r ON (r.tenant_id,r.id)=(s.tenant_id,s.local_id)
        JOIN journal_entries j ON(j.tenant_id,j.id)=(r.tenant_id,r.entry_id)
        LEFT JOIN accounting_mappings m ON(m.tenant_id,m.connection_id,m.entity_type,m.local_id)=(s.tenant_id,s.connection_id,s.entity_type,s.local_id)
        WHERE s.tenant_id=$1 AND s.connection_id=$2 AND s.entity_type='refund' AND s.local_id=$3`,
          [tenant, connection, refund],
        )
      ).rows;
      const stored = expected === 'sent' ? 'credit-20' : null;
      assert.deepEqual(job, [
        { state: expected, external_ref: stored, external_id: stored, posted: true, receipts: 1 },
      ]);
      cache.clear();
      if (expected === 'manual') {
        const issue = (
          await fixture.query(
            'SELECT id,message FROM accounting_sync_items WHERE tenant_id=$1 AND connection_id=$2 AND local_id=$3',
            [tenant, connection, refund],
          )
        ).rows[0];
        assert.match(issue.message, /Review the Xero refund payment/);
        assert.equal(await retry(issue.id), true);
      }
      // Advance the retry clock without altering either remote or local financial state.
      if (expected === 'retry')
        await fixture.query(
          "UPDATE accounting_sync_items SET retry_at=now() WHERE tenant_id=$1 AND connection_id=$2 AND local_id=$3 AND state='retry'",
          [tenant, connection, refund],
        );
    }
    await pump();
    assert.equal(credits.length, 1);
    assert.equal(cash.length, 1);
    assert.equal(writes.CreditNotes.length, 1);
    assert.deepEqual(writes.Payments, [writes.CreditNotes[0] + '-refund', writes.CreditNotes[0] + '-refund']);
  } finally {
    adapter.mock.restore();
    transport.mock.restore();
  }
}

/** Rehearse the cutover against the real queued refund before continuing the isolated wire fixture. */
export async function verifyLegacyXeroRefund(fixture:Pool, tenant:string, connection:string, refund:string,
   retryDenied:(item:string)=>Promise<unknown>) {
  const migration=await readFile(new URL('../../db/237-legacy-xero-refund-review.sql',import.meta.url),'utf8');
  const db=await fixture.connect();
  let item:string;
  try{
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[tenant]);
    await db.query('SET LOCAL ROLE fsm_app_runtime');
    await db.query(migration);
    const current=await db.query("SELECT id,state FROM accounting_sync_items WHERE tenant_id=$1 AND connection_id=$2 AND local_id=$3 AND entity_type='refund'",[tenant,connection,refund]);
    item=current.rows[0].id;
    assert.equal(current.rows[0].state,'queued');
    await db.query("UPDATE accounting_connections SET credential_ref='vault:oauth' WHERE tenant_id=$1 AND id=$2",[tenant,connection]);
    await db.query(migration);
    assert.deepEqual((await db.query("SELECT state,error_code FROM accounting_sync_items WHERE tenant_id=$1 AND id=$2",[tenant,item])).rows,
      [{state:'manual',error_code:'legacy_refund_review'}]);
    await db.query('COMMIT');
  }catch(e){ await db.query('ROLLBACK');throw e; }finally{db.release();}
  try{await retryDenied(item);}
  finally{
    // The following scenario uses this settled local refund as a newly queued, simulator-authenticated export.
    await fixture.query("UPDATE accounting_connections SET credential_ref='simulator:books' WHERE tenant_id=$1 AND id=$2",[tenant,connection]);
    await fixture.query("UPDATE accounting_sync_items SET state='queued',error_code=NULL,message=NULL WHERE tenant_id=$1 AND id=$2",[tenant,item]);
  }
}
