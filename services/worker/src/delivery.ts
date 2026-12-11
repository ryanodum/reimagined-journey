import type { Pool, PoolClient } from 'pg';

export const topic = 'identity.member.deactivated';
const consumer = 'connectors.cancelRevokedJobs.v1';
const maxAttempts = 8;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EventPointer { tenantId: string; eventId: string }
export interface Lease extends EventPointer { generation: string }
export interface OutboxStatus {
  outstanding: number;
  claimable: number;
  leased: number;
  publishedAwaitingReceipt: number;
  deadLetters: number;
  oldestOutstandingMs: number | null;
  oldestClaimableOverdueMs: number | null;
}
interface StoredEvent {
  aggregate_id: string; aggregate_type: string; event_version: number;
  payload: unknown;
}
interface Enqueue { (pointer: EventPointer): Promise<void> }

export async function activeWorkerTenants(pool: Pool): Promise<ReadonlySet<string>> {
  const {rows} = await pool.query<{id:string}>('SELECT fsm.list_active_worker_tenants() AS id');
  return new Set(rows.map(row => row.id));
}

export class TenantRoundRobin {
  private last: string | undefined;
  private readonly running = new Set<string>();
  readonly concurrency: number;
  constructor(concurrency = Number(process.env.FSM_WORKER_CONCURRENCY ?? 4)) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 128) {
      throw new Error('Invalid worker concurrency');
    }
    this.concurrency = concurrency;
  }
  async tick(assignments: ReadonlyMap<string, () => Promise<void>>) {
    const ids = Array.from(assignments.keys());
    const available = this.concurrency - this.running.size;
    if (!ids.length || available === 0) return;
    const start = this.last ? ids.indexOf(this.last) + 1 : 0;
    const batch: string[] = [];
    for (let offset = 0; offset < ids.length && batch.length < available; offset++) {
      const id = ids[(start + offset) % ids.length];
      if (!this.running.has(id)) batch.push(id);
    }
    if (batch.length) this.last = batch[batch.length - 1];
    await Promise.all(batch.map(async id => {
      this.running.add(id);
      try { await assignments.get(id)!(); }
      finally { this.running.delete(id); }
    }));
  }
}
export function readTenants(value: string): ReadonlySet<string> {
  const tenants = value.trim().split(/,|\r?\n/).map((x) => x.trim().toLowerCase());
  if (!tenants.every((id) => uuid.test(id))) throw new Error('FSM_WORKER_TENANTS requires a list of tenant UUIDs');
  return new Set(tenants);
}

export function jobId({ tenantId, eventId }: EventPointer): string {
  return `member-deactivated-${tenantId}-${eventId}`;
}

export class OutboxWorker {
  private pool: Pool;
  private tenants: ReadonlySet<string>;
  constructor(pool: Pool, tenants: ReadonlySet<string>) {
    this.pool = pool;
    this.tenants = tenants;
  }

  private async transaction<T>(tenantId: string, action: (db: PoolClient) => Promise<T>): Promise<T> {
    if (!this.tenants.has(tenantId)) throw new Error('Tenant outside worker assignment');
    const db = await this.pool.connect();
    let discard = false;
    try {
      await db.query('BEGIN');
      await db.query('SET LOCAL ROLE fsm_worker_runtime');
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
      const result = await action(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      try { await db.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally { db.release(discard); }
  }

  // This operator query runs on demand, once per assigned tenant. Work with a
  // live lease or a future retry is outstanding but cannot yet be reclaimed.
  async status(tenantId: string): Promise<OutboxStatus> {
    return this.transaction(tenantId, async db => {
      const result = await db.query<OutboxStatus>(`
        WITH unresolved AS (
          SELECT e.recorded_at,e.published_at,e.dead_at,e.lease_until,e.next_attempt_at,
            e.dead_at IS NULL AND e.next_attempt_at<=statement_timestamp()
              AND (e.lease_until IS NULL OR e.lease_until<=statement_timestamp()) AS claimable
          FROM outbox_events e
          WHERE e.tenant_id=$1 AND e.topic=$2 AND NOT EXISTS (
            SELECT FROM consumer_receipts r
            WHERE r.tenant_id=e.tenant_id AND r.event_id=e.id AND r.consumer=$3
          )
        )
        SELECT count(*) FILTER (WHERE dead_at IS NULL)::float8 AS outstanding,
          count(*) FILTER (WHERE claimable)::float8 AS claimable,
          count(*) FILTER (WHERE dead_at IS NULL AND lease_until>statement_timestamp())::float8 AS leased,
          count(*) FILTER (WHERE dead_at IS NULL AND published_at IS NOT NULL)::float8 AS "publishedAwaitingReceipt",
          count(*) FILTER (WHERE dead_at IS NOT NULL)::float8 AS "deadLetters",
          round(extract(epoch FROM (statement_timestamp() - min(recorded_at) FILTER (WHERE dead_at IS NULL)))*1000)::float8 AS "oldestOutstandingMs",
          round(extract(epoch FROM (statement_timestamp() - min(next_attempt_at) FILTER (WHERE claimable)))*1000)::float8 AS "oldestClaimableOverdueMs"
        FROM unresolved`, [tenantId, topic, consumer]);
      return result.rows[0]!;
    });
  }

  // Reconcile published pointers too, until the durable receipt exists. Redis can
  // lose an acknowledged enqueue without notifying the publisher.
  async claim(tenantId: string): Promise<Lease | undefined> {
    return this.transaction(tenantId, async (db) => {
      const next = await db.query<{id: string; relay_generation: string}>(`
        WITH due AS (
          SELECT e.id FROM outbox_events e
          WHERE e.tenant_id=$1 AND e.topic=$2 AND e.dead_at IS NULL
            AND e.next_attempt_at<=clock_timestamp() AND (e.lease_until IS NULL OR e.lease_until<=clock_timestamp())
            AND NOT EXISTS(SELECT FROM consumer_receipts r
              WHERE r.tenant_id=e.tenant_id AND r.event_id=e.id AND r.consumer=$3)
          ORDER BY e.next_attempt_at,e.recorded_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED
        ) UPDATE outbox_events e SET lease_until=clock_timestamp()+interval '30 seconds',relay_generation=relay_generation+1
          FROM due WHERE e.tenant_id=$1 AND e.id=due.id RETURNING e.id,e.relay_generation`,[tenantId,topic,consumer]);
      const row = next.rows[0];
      return row && {tenantId, eventId:row.id, generation:row.relay_generation};
    });
  }

  private async fail(pointer: EventPointer, code: string, generation?: string): Promise<void> {
    await this.transaction(pointer.tenantId, async (db) => {
      await db.query(`
        UPDATE outbox_events e SET attempt_count=attempt_count+1,last_error_code=$3,lease_until=NULL,
          invalid_delivery_attempts=invalid_delivery_attempts+CASE WHEN $3='unsupported_event' THEN 1 ELSE 0 END,
          relay_generation=relay_generation+1, next_attempt_at=clock_timestamp()+make_interval(secs=>power(2,least(attempt_count,8))::int),
          published_at=CASE WHEN $3='unsupported_event' AND invalid_delivery_attempts+1 >= $4 THEN NULL ELSE published_at END,
          dead_at=CASE WHEN $3='unsupported_event' AND invalid_delivery_attempts+1 >= $4 THEN clock_timestamp() ELSE NULL END
        WHERE e.tenant_id=$1 AND e.id=$2 AND e.topic=$5 AND e.dead_at IS NULL
          AND ($6::bigint IS NULL OR relay_generation=$6::bigint)
          AND NOT EXISTS(SELECT FROM consumer_receipts WHERE tenant_id=e.tenant_id AND event_id=e.id AND consumer=$7)`,
        [pointer.tenantId,pointer.eventId,code,maxAttempts,topic,generation ?? null,consumer]);
    });
  }

  async publish(lease: Lease, enqueue: Enqueue): Promise<void> {
    try { await enqueue({tenantId:lease.tenantId,eventId:lease.eventId}); }
    catch (err) {
      await this.fail(lease,'queue_unavailable',lease.generation);
      throw err;
    }
    await this.transaction(lease.tenantId, async (db) => {
      await db.query(`UPDATE outbox_events SET published_at=coalesce(published_at,clock_timestamp()),lease_until=NULL,
        next_attempt_at=clock_timestamp()+interval '30 seconds',last_error_code=NULL
        WHERE tenant_id=$1 AND id=$2 AND topic=$3 AND relay_generation=$4 AND dead_at IS NULL`,
        [lease.tenantId,lease.eventId,topic,lease.generation]);
    });
  }

  async relay(tenantId: string, enqueue: Enqueue, limit=64): Promise<number> {
    let published = 0;
    while (published < limit) {
      const lease = await this.claim(tenantId);
      if (!lease) break;
      await this.publish(lease,enqueue);
      published++;
    }
    return published;
  }

  async consume(pointer: EventPointer): Promise<void> {
    if (!pointer || !uuid.test(pointer.eventId) || !this.tenants.has(pointer.tenantId)) throw new Error('Invalid event pointer');
    try {
      await this.transaction(pointer.tenantId, async (db) => {
        const event = (await db.query<StoredEvent>(`
          SELECT aggregate_id,aggregate_type,event_version,payload FROM outbox_events
           WHERE tenant_id=$1 AND id=$2 AND topic=$3 AND dead_at IS NULL FOR UPDATE`,
          [pointer.tenantId,pointer.eventId,topic])).rows[0];
        if (!event) return;
        // Serializing on the event prevents duplicate work even if distinct BullMQ
        // workers received the same pointer. Re-read after taking the lock.
        const seen = await db.query('SELECT 1 FROM consumer_receipts WHERE tenant_id=$1 AND event_id=$2 AND consumer=$3',
          [pointer.tenantId,pointer.eventId,consumer]);
        if (seen.rowCount) return;
        const payload = event.payload as {memberId?: unknown; identityId?: unknown} | null;
        if (event.event_version !== 1 || event.aggregate_type !== 'member' || payload?.memberId !== event.aggregate_id ||
            typeof payload.identityId !== 'string' || !uuid.test(payload.identityId)) throw new Error('unsupported_event');

        // Redis carries no instructions. A disconnected, revoked grant is checked
        // against current relational evidence; a reconnected account keeps its jobs.
        await db.query(`UPDATE connector_jobs j
          SET status='dead',last_error_class='grant_revoked',last_error_detail='Authorizing member deactivated'
          FROM connector_connections c JOIN members m ON m.tenant_id=c.tenant_id AND m.id=c.member_id
          LEFT JOIN oauth_grants g ON g.tenant_id=c.tenant_id AND g.id=c.grant_id AND g.member_id=m.id
          WHERE j.tenant_id=$1 AND j.connection_id=c.id AND j.tenant_id=c.tenant_id AND c.member_id=$2
            AND m.identity_id=$3 AND c.status='disconnected' AND j.status IN ('ready','retry')
            AND ((g.revocation_reason='member_deactivated' AND g.revoked_at IS NOT NULL AND g.revoked_at<=(SELECT recorded_at FROM outbox_events WHERE tenant_id=$1 AND id=$4))
                 OR (c.grant_id IS NULL AND m.state='deactivated'))`,
          [pointer.tenantId,event.aggregate_id,payload.identityId,pointer.eventId]);
        await db.query('INSERT INTO consumer_receipts(tenant_id,event_id,consumer) VALUES($1,$2,$3)',
          [pointer.tenantId,pointer.eventId,consumer]);
        await db.query(`UPDATE outbox_events SET published_at=coalesce(published_at,clock_timestamp()),lease_until=NULL,
          relay_generation=relay_generation+1,last_error_code=NULL WHERE tenant_id=$1 AND id=$2`,
          [pointer.tenantId,pointer.eventId]);
      });
    } catch (err) {
      const code = err instanceof Error && err.message === 'unsupported_event' ? 'unsupported_event' : 'consumer_failed';
      await this.fail(pointer,code);
      throw err;
    }
  }
}
