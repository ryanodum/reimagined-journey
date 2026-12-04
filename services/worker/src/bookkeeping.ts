import type { Pool, PoolClient } from 'pg';
import { synchronizeBookItem } from '../../../packages/domains/src/bookkeeping-banks.ts';
import { quoteSenderAvailable } from '../../../packages/connectors/src/quote-messenger.ts';
import { configuredBookMessenger } from '../../../packages/connectors/src/book-messenger.ts';
const eligible = `EXISTS(SELECT FROM tenants t JOIN subscriptions s ON s.tenant_id=t.id JOIN addon_subscriptions a ON a.tenant_id=t.id
 WHERE t.id=$1 AND t.access_state='open' AND t.country='US' AND t.channel='direct' AND s.state='paid' AND s.valid_during @> statement_timestamp() AND a.addon='bookkeeping' AND a.effective_during @> statement_timestamp())`;
async function deliver(db: PoolClient, t: string) {
  const row = (
    await db.query(
      `SELECT d.*,m.body,b.operator_identity,m.author_operator,m.author_id FROM book_notice_deliveries d JOIN book_messages m ON(m.tenant_id,m.id)=(d.tenant_id,d.id) JOIN bookkeeping_engagements b ON(b.tenant_id,b.id)=(d.tenant_id,d.engagement_id)
 WHERE d.tenant_id=$1 AND d.due_at<=now() AND d.state IN('queued','retry') ORDER BY due_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`,
      [t]
    )
  ).rows[0];
  if (!row) return false;
  const current = (
    await db.query(
      `SELECT fsm.book_destination($1,$2,$3,$4) AS destination WHERE ${eligible}
 AND ($5::uuid IS NULL OR $5=$6::uuid) AND ($7::uuid IS NULL OR EXISTS(SELECT FROM members WHERE tenant_id=$1 AND id=$7 AND state='active'))`,
      [
        t,
        row.engagement_id,
        row.to_operator,
        row.channel,
        row.author_operator,
        row.operator_identity,
        row.author_id,
      ]
    )
  ).rows[0];
  if (!current || current.destination !== row.recipient) {
    await db.query("UPDATE book_notice_deliveries SET state='cancelled' WHERE tenant_id=$1 AND id=$2", [
      t,
      row.id,
    ]);
    return true;
  }
  const result = quoteSenderAvailable(t, row.channel)
    ? await configuredBookMessenger().send(db, {
        id: row.id,
        tenantId: t,
        callbackKind: 'books',
        channel: row.channel,
        recipient: row.recipient,
        subject: 'Managed bookkeeping · New message',
        body: row.body,
        files: [],
      })
    : { state: 'rejected' as const, code: 'sender_unavailable' };
  const state =
    result.state === 'sent' ? 'sent' : result.state === 'retryable' && row.attempts < 7 ? 'retry' : 'failed';
  await db.query(
    'UPDATE book_notice_deliveries SET state=$3,attempts=attempts+1,due_at=now()+make_interval(secs=>power(2,least(attempts+1,9))::int),provider_ref=$4 WHERE tenant_id=$1 AND id=$2',
    [t, row.id, state, result.state === 'sent' ? result.providerRef : null]
  );
  return true;
}
export async function drainManagedBooks(pool: Pool, tenant: string) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    let worked = await deliver(db, tenant);
    const item = (
      await db.query(
        `WITH ready AS MATERIALIZED (
        SELECT t.id FROM tenants t WHERE t.id=$1 AND ${eligible}
        AND EXISTS(SELECT FROM book_bank_items i WHERE i.tenant_id=t.id AND i.due_at<=now() AND i.disconnected_at IS NULL)
        FOR UPDATE OF t SKIP LOCKED
      )
      SELECT b.id FROM ready JOIN book_bank_items b ON b.tenant_id=ready.id JOIN bookkeeping_engagements e ON(e.tenant_id,e.id)=(b.tenant_id,b.engagement_id) AND e.setup_state<>'ended' WHERE b.tenant_id=$1 AND b.due_at<=now() AND b.disconnected_at IS NULL
 ORDER BY b.due_at,b.id LIMIT 1 FOR UPDATE OF b SKIP LOCKED`,
        [tenant]
      )
    ).rows[0];
    if (item) {
      await db.query('SAVEPOINT read_feed');
      try {
        await synchronizeBookItem(db, tenant, item.id);
        await db.query('RELEASE SAVEPOINT read_feed');
      } catch (e) {
        await db.query('ROLLBACK TO SAVEPOINT read_feed');
        await db.query(
          "UPDATE book_bank_items SET sync_error='Bank connection needs attention',due_at=now()+interval '15 minutes' WHERE tenant_id=$1 AND id=$2",
          [tenant, item.id]
        );
      }
      worked = true;
    }
    await db.query('COMMIT');
    return worked;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
