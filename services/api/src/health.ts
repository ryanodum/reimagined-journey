import type { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { Redis } from 'ioredis';

export function registerHealth(app: FastifyInstance, pool: Pool, redisUrl = process.env.FSM_REDIS_URL) {
  const checkRedis = process.env.FSM_READY_CHECK_REDIS === '1';
  app.get('/health', async () => ({ status: 'ok' }));
  const probe = new Pool({
    ...pool.options,
    password: pool.options.password,
    max: 1,
    connectionTimeoutMillis: 1200,
    idleTimeoutMillis: 1000,
  });
  probe.on('error',()=>{});
  app.addHook('onClose',async()=>{await probe.end();});
  let pending: Promise<boolean> | undefined;
  async function check() {
    let redis: Redis | undefined;
    try {
      if (checkRedis) {
        if (!redisUrl) return false;
        redis = new Redis(redisUrl, {
          lazyConnect: true, connectTimeout: 1200, commandTimeout: 1200,
          maxRetriesPerRequest: 0, retryStrategy: () => null,
        });
        redis.on('error', () => {});
      }
      const query = {text:'SELECT 1',query_timeout:1500};
      const [database, cache] = await Promise.allSettled([
        probe.query(query),
        redis ? redis.connect().then(() => redis!.ping()) : Promise.resolve('PONG'),
      ]);
      return database.status === 'fulfilled' && cache.status === 'fulfilled' && cache.value === 'PONG';
    } catch {
      return false;
    } finally {
      redis?.disconnect();
    }
  }
  app.get('/ready', async (_request, reply) => {
    pending ??= check().finally(() => { pending = undefined; });
    let timer: NodeJS.Timeout | undefined;
    const ready = await Promise.race([pending, new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), 2000);
    })]).finally(() => clearTimeout(timer));
    return reply.code(ready ? 200 : 503).header('cache-control','no-store')
      .send({ status: ready ? 'ready' : 'unavailable' });
  });
}
