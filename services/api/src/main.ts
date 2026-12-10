import { apiDatabasePool } from './database-pool.ts';
import { buildServer } from './server.ts';

import { requireProductionIngress } from '../../../packages/contracts/src/ingress.ts';
import { requireProductionRuntime } from '../../../packages/contracts/src/production-guards.ts';

requireProductionIngress(process.env);
requireProductionRuntime(process.env, { role: 'api' });
const appUrl = process.env.FSM_DATABASE_URL;
const identityUrl = process.env.FSM_IDENTITY_DATABASE_URL;
if (!appUrl || !identityUrl || appUrl === identityUrl) {
  throw new Error('Configure distinct FSM_DATABASE_URL and FSM_IDENTITY_DATABASE_URL credentials');
}
const port = Number(process.env.PORT ?? process.env.FSM_PORT ?? 4000);
if (!Number.isInteger(port) || port<1 || port>65535) throw new Error('Invalid API port');
const appPool = apiDatabasePool('application', appUrl, 12);
const publicPool = apiDatabasePool('public', appUrl, 4);
const identityPool = apiDatabasePool('identity', identityUrl, 6);
const host = process.env.FSM_HOST ?? '127.0.0.1';
try {
  const server = await buildServer({appPool,identityPool,publicPool,
    requireTls:process.env.NODE_ENV==='production' || !['127.0.0.1','::1','localhost'].includes(host),
    trustLoopbackTlsProxy:process.env.FSM_TRUST_LOOPBACK_TLS_PROXY==='true'});
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await server.close();
    await Promise.all([appPool.end(), identityPool.end(), publicPool.end()]);
  };
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
  const address=await server.listen({host,port});
  if (process.env.NODE_ENV !== 'production' && !process.env.FSM_LOG_LEVEL)
    console.log('Field service API listening at '+address);
} catch (error) {
  await Promise.allSettled([appPool.end(),identityPool.end(),publicPool.end()]);
  throw error;
}
