import { Queue, Worker } from 'bullmq';
import { Redis, type RedisOptions } from 'ioredis';
import { jobId, topic } from './delivery.ts';
import type { EventPointer, OutboxWorker } from './delivery.ts';
import { log } from './logger.ts';

const queueName = 'fsm-committed-events-v1';

function connectionOptions(redisUrl: string, blocking: boolean): RedisOptions {
  const url = URL.parse(redisUrl);
  if (!url || !['redis:','rediss:'].includes(url.protocol)) throw new Error('Expected a Redis connection URL');
  const db = url.pathname.replace(/^\//,'') || '0';
  if (!/^\d+$/.test(db)) throw new Error('Expected a numeric Redis DB');
  return {
    host:url.hostname.replace(/^\[|\]$/g,''), port:Number(url.port || 6379), db:Number(db),
    username:url.username ? decodeURIComponent(url.username) : undefined,
    password:url.password ? decodeURIComponent(url.password) : undefined,
    tls:url.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest:blocking ? null : 1, connectTimeout:5000,
  };
}

// Share the command transports across this process's tenant queues. BullMQ
// duplicates the consumer client for each blocking wait. Publishing keeps a
// separate, finite retry policy, so an offline relay cannot wait indefinitely.
export function openQueueConnections(redisUrl: string) {
  const relay = new Redis(connectionOptions(redisUrl, false));
  const consumer = new Redis(connectionOptions(redisUrl, true));
  // Transport errors may include credentials or connection URLs.
  relay.on('error', () => log.error({ connection: 'relay' }, 'Redis connection unavailable'));
  consumer.on('error', () => log.error({ connection: 'consumer' }, 'Redis connection unavailable'));
  return {
    relay, consumer,
    close() {
      relay.disconnect();
      consumer.disconnect();
    },
  };
}

// Tenant-specific queues prevent workers on disjoint tenant assignments from
// stealing and discarding each other's event pointers.
export function connectRelay(connection: string | Redis, tenantId: string) {
  return new Queue<EventPointer>(`${queueName}-${tenantId}`,{
    connection:typeof connection === 'string' ? connectionOptions(connection,false) : connection,
    defaultJobOptions:{ attempts:1, removeOnComplete:true, removeOnFail:true },
  });
}

export async function enqueue(queue: Queue<EventPointer>, pointer: EventPointer): Promise<void> {
  // A Redis outage before its first ready event can outlive ioredis command retries.
  // A late successful add after this deadline has the same durable pointer identity.
  let timeout: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<never>((_resolve,reject) => {
      timeout = setTimeout(() => reject(new Error('queue_deadline')),8000);
      timeout.unref();
    });
    await Promise.race([queue.add(topic,pointer,{jobId:jobId(pointer)}),deadline]);
  } finally { clearTimeout(timeout); }
}

export function connectConsumer(connection: string | Redis, tenantId: string, runtime: OutboxWorker) {
  return new Worker<EventPointer>(`${queueName}-${tenantId}`,async job => {
    if (job.name!==topic || job.data?.tenantId!==tenantId || job.id!==jobId(job.data)) {
      throw new Error('Mismatched event pointer');
    }
    await runtime.consume(job.data);
  }, {
    connection: typeof connection === 'string' ? connectionOptions(connection,true) : connection,
    concurrency: 4,
    autorun: false,
    // Look for expired locks promptly while keeping the full renewal window
    // for a healthy consumer waiting on a slow database transaction.
    lockDuration: 30_000,
    stalledInterval: 5_000,
  });
}
