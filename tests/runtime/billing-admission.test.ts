import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { admitLegacyBilling } from '../../services/api/src/financial-admission.ts';
import type { ApiContext } from '../../services/api/src/staff-context.ts';

test('legacy billing admission reserves room for a different small tenant and reclaims failed permits', async () => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL, max: 6 });
  const ids = Array.from({ length: 3 }, () => randomUUID());
  const ctx = (tenantId: string): ApiContext => ({
    appPool: app,
    actor: {
      tenantId,
      sessionId: randomUUID(),
      identityId: randomUUID(),
      memberId: randomUUID(),
      roleKey: 'owner',
    },
    transport: 'authenticated_service',
  });
  const run = (tenantId: string, call: (db: PoolClient) => Promise<void>) =>
    admitLegacyBilling(ctx(tenantId), async (reserve) => {
      const db = await app.connect();
      try {
        await db.query('BEGIN');
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
        await reserve(db);
        await call(db);
      } finally {
        await db.query('ROLLBACK');
        db.release();
      }
    });
  const barrier = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((next) => {
      resolve = next;
    });
    return { promise, resolve };
  };
  const released = barrier(),
    ready = barrier();
  let held = 0;
  const pause = async () => {
    if (++held === 2) ready.resolve();
    await released.promise;
  };
  const busy = (error: unknown) =>
    error instanceof Error && 'extensions' in error && isBusy(error.extensions);
  function isBusy(ext: unknown) {
    return (
      !!ext &&
      typeof ext === 'object' &&
      'code' in ext &&
      'retryAfterSeconds' in ext &&
      ext.code === 'BILLING_BUSY' &&
      ext.retryAfterSeconds === 1
    );
  }
  try {
    for (const [i, t] of ids.entries()) {
      await admin.query(
        "INSERT INTO tenants(id,display_name,country,currency)VALUES($1,'Admission test','US','USD')",
        [t],
      );
      await admin.query(
        "INSERT INTO clients(tenant_id,display_name,kind) SELECT $1,'Client '||n,'person' FROM generate_series(1,$2::int)n",
        [t, i === 2 ? 2 : 252],
      );
    }
    const heldReads = [run(ids[0]!, pause), run(ids[0]!, pause)];
    try {
      await ready.promise;
      // Queued legacy reads consume neither an app checkout nor another tenant's capacity.
      await assert.rejects(() => run(ids[0]!, async () => assert.fail()), busy);
      await assert.rejects(() => run(ids[1]!, async () => assert.fail()), busy);
      await run(ids[2]!, async () => {});
      assert.equal(app.waitingCount, 0);
    } finally {
      released.resolve();
      await Promise.all(heldReads);
    }
    await assert.rejects(
      () =>
        run(ids[0]!, async () => {
          throw Error('rollback');
        }),
      /rollback/,
    );
    await run(ids[1]!, async () => {});
  } finally {
    released.resolve();
    await Promise.all([admin.end(), app.end()]);
  }
});

test('staff billing cost reflects the requested page, totals, and legacy full workload', async () => {
  const { documentCost } = await import('../../services/api/src/budget.ts');
  assert.equal(documentCost({ query: '{financialWorkspace}' }), 64);
  assert.equal(documentCost({ query: '{billingBatchWorkspace}' }), 64);
  assert.equal(documentCost({ query: '{financialInvoiceTotals(input:{})}' }), 16);
  assert.equal(
    documentCost({ query: 'query($n:Int=80){financialChoices(input:{kind:"clients",first:$n})}' }),
    9,
  );
  assert.equal(
    documentCost({
      query: 'query($p:BillingInvoicePageInput!){financialInvoicePage(input:$p)}',
      variables: { p: { first: 20 } },
    }),
    3,
  );
  assert.equal(
    documentCost({ query: 'query($p:BillingInvoicePageInput={first:37}){financialInvoicePage(input:$p)}' }),
    5,
  );
  assert.equal(documentCost({ query: '{a:financialWorkspace b:financialWorkspace}' }), 128);
});
