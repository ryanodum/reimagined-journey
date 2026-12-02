import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { drainInvoiceCallback } from '../../../services/worker/src/invoice-callbacks.ts';

export async function verifyQuoteDeposit(i: {
  fixture: Pool;
  worker: Pool;
  origin: string;
  tenant: string;
  quote: string;
  contact: string;
  session: string;
  foreignSession: string;
  preview: string;
  deposit: string;
  channel: 'card' | 'ach';
}) {
  const { fixture, worker, tenant, quote, contact, deposit, channel } = i;
  const call = async (action: string, body?: unknown, token = i.session) => {
    const r = await fetch(i.origin + '/hub/quotes/' + quote + '/deposit-' + action, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };
  const before = (await fixture.query('SELECT count(*)::int n FROM invoices WHERE tenant_id=$1', [tenant]))
    .rows[0].n;
  if (channel === 'ach') {
    const enabled = await fixture.query(
      `UPDATE payment_gateways SET ach_transaction_limit_minor=10000000,
        ach_day_limit_minor=20000000,ach_30_day_limit_minor=30000000 WHERE tenant_id=$1 AND enabled
        AND provider='stripe_connect' AND credential_ref LIKE 'simulator:%'`,
      [tenant],
    );
    assert.equal(enabled.rowCount, 1);
  }
  assert.equal((await call('options', undefined, i.foreignSession)).status, 404);
  assert.equal((await call('options', undefined, i.preview)).status, 403);
  const options = await call('options');
  assert.equal(options.status, 200, JSON.stringify(options.data));
  assert.equal(options.data.remainingMinor, deposit);
  assert.equal(options.data.allowCard, channel === 'card');
  assert.equal(options.data.allowAch, channel === 'ach');
  assert.equal(
    (await call('checkout', { commandId: randomUUID(), channel: channel === 'ach' ? 'card' : 'ach' })).status,
    409,
  );
  const command = { commandId: randomUUID(), channel };
  const starts = await Promise.all([call('checkout', command), call('checkout', command)]);
  for (const r of starts) {
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.simulator, true);
  }
  const attempt = starts[0].data.attemptId;
  assert.equal(starts[1].data.attemptId, attempt);
  assert.equal((await call('checkout', { ...command, commandId: randomUUID() })).status, 409);
  await fixture.query('UPDATE contacts SET billing_contact=false WHERE tenant_id=$1 AND id=$2', [
    tenant,
    contact,
  ]);
  assert.equal((await call('simulate', { attemptId: attempt, choice: 'approve' })).status, 404);
  await fixture.query('UPDATE contacts SET billing_contact=true WHERE tenant_id=$1 AND id=$2', [
    tenant,
    contact,
  ]);
  const presented = await call('simulate', { attemptId: attempt, choice: 'approve' });
  assert.equal(presented.status, 200, JSON.stringify(presented.data));
  assert.equal(presented.data.status, channel === 'ach' ? 'processing' : 'succeeded');
  if (channel === 'ach') {
    assert.equal(
      (await fixture.query('SELECT FROM payments WHERE tenant_id=$1 AND attempt_id=$2', [tenant, attempt]))
        .rowCount,
      0,
    );
    await fixture.query(
      "UPDATE invoice_sim_intents SET settles_at=now()-interval '1 second' WHERE tenant_id=$1 AND attempt_id=$2",
      [tenant, attempt],
    );
  }
  await drainInvoiceCallback(worker, tenant, i.origin);
  // Redeliver the authenticated callback, then repeat the client reconciliation.
  await fixture.query(
    'UPDATE invoice_sim_intents SET callback_at=NULL WHERE tenant_id=$1 AND attempt_id=$2',
    [tenant, attempt],
  );
  await drainInvoiceCallback(worker, tenant, i.origin);
  assert.equal((await call('refresh', { attemptId: attempt })).data.status, 'succeeded');
  assert.equal((await call('checkout', command)).data.attemptId, attempt);
  assert.equal((await call('options')).data.remainingMinor, '0');
  assert.equal((await call('checkout', { ...command, commandId: randomUUID() })).status, 409);
  assert.equal(
    (await fixture.query('SELECT count(*)::int n FROM invoices WHERE tenant_id=$1', [tenant])).rows[0].n,
    before,
  );
  const rows = await fixture.query(
    `SELECT a.invoice_id,a.quote_id,p.method,p.currency,p.principal_minor::text amount,c.original_minor::text credit,
    (SELECT count(*)::int FROM financial_receipt_files f WHERE f.tenant_id=p.tenant_id AND f.payment_id=p.id) receipts,
    (SELECT count(*)::int FROM payment_allocations al WHERE al.tenant_id=p.tenant_id AND al.payment_id=p.id) allocations,
    (SELECT sum(l.debit_minor-l.credit_minor)::text FROM journal_lines l JOIN chart_accounts ca
      ON (ca.tenant_id,ca.id)=(l.tenant_id,l.account_id) WHERE l.tenant_id=p.tenant_id AND l.entry_id=p.posted_entry_id AND ca.control_role='processor_clearing') clearing,
    (SELECT sum(l.credit_minor-l.debit_minor)::text FROM journal_lines l JOIN chart_accounts ca
      ON (ca.tenant_id,ca.id)=(l.tenant_id,l.account_id) WHERE l.tenant_id=p.tenant_id AND l.entry_id=p.posted_entry_id AND ca.control_role='client_credit_liability') liability
    FROM payment_attempts a JOIN payments p ON (p.tenant_id,p.attempt_id)=(a.tenant_id,a.id)
    JOIN client_credits c ON (c.tenant_id,c.payment_id,c.quote_id,c.client_id)=(p.tenant_id,p.id,a.quote_id,p.client_id)
    WHERE a.tenant_id=$1 AND a.quote_id=$2 AND a.invoice_id IS NULL`,
    [tenant, quote],
  );
  assert.deepEqual(rows.rows, [
    {
      invoice_id: null,
      quote_id: quote,
      method: channel,
      currency: 'USD',
      amount: deposit,
      credit: deposit,
      receipts: 1,
      allocations: 0,
      clearing: deposit,
      liability: deposit,
    },
  ]);
}
