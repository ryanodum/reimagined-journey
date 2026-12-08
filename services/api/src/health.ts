import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { Redis } from 'ioredis';

export function registerHealth(app: FastifyInstance, pool: Pool, redisUrl = process.env.FSM_REDIS_URL) {
  app.get('/health', async () => ({ status: 'ok' }));
  let pending: Promise<boolean> | undefined;
  async function check() {
    let redis: Redis | undefined;
    try {
      if (redisUrl) {
        redis = new Redis(redisUrl, {
          lazyConnect: true, connectTimeout: 1200, commandTimeout: 1200,
          maxRetriesPerRequest: 0, retryStrategy: () => null,
        });
        redis.on('error', () => {});
      }
      const query = {text:'SELECT 1',query_timeout:1500};
      const [database, cache] = await Promise.allSettled([
        pool.query(query),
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
