import { Queue, Worker } from 'bullmq';
import type { ConnectionOptions } from 'bullmq';
import { jobId, topic } from './delivery.ts';
import type { EventPointer, OutboxWorker } from './delivery.ts';

const queueName = 'fsm-committed-events-v1';

function connectionOptions(redisUrl: string, blocking: boolean): ConnectionOptions {
  const url = new URL(redisUrl);
  if (!['redis:','rediss:'].includes(url.protocol)) throw new Error('Expected a Redis connection URL');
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

// Tenant-specific queues prevent workers on disjoint tenant assignments from
// stealing and discarding each other's event pointers.
export function connectRelay(redisUrl: string, tenantId: string) {
  return new Queue<EventPointer>(`${queueName}-${tenantId}`,{
    connection:connectionOptions(redisUrl,false),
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

export function connectConsumer(redisUrl: string, tenantId: string, runtime: OutboxWorker) {
  return new Worker<EventPointer>(`${queueName}-${tenantId}`,async job => {
    if (job.name!==topic || job.data?.tenantId!==tenantId || job.id!==jobId(job.data)) {
      throw new Error('Mismatched event pointer');
    }
    await runtime.consume(job.data);
  }, {connection:connectionOptions(redisUrl,true), concurrency:4, autorun:false});
}
