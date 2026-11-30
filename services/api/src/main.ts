import { Pool } from 'pg';
import { buildServer } from './server.ts';

const appUrl = process.env.FSM_DATABASE_URL;
const identityUrl = process.env.FSM_IDENTITY_DATABASE_URL;
if (!appUrl || !identityUrl || appUrl === identityUrl) {
  throw new Error('Configure distinct FSM_DATABASE_URL and FSM_IDENTITY_DATABASE_URL credentials');
}
const port = Number(process.env.PORT ?? process.env.FSM_PORT ?? 4000);
if (!Number.isInteger(port) || port<1 || port>65535) throw new Error('Invalid API port');
const appPool = new Pool({connectionString:appUrl,max:12,connectionTimeoutMillis:5000});
const identityPool = new Pool({connectionString:identityUrl,max:6,connectionTimeoutMillis:5000});
const host = process.env.FSM_HOST ?? '127.0.0.1';
try {
  const server = await buildServer({appPool,identityPool,
    requireTls:process.env.NODE_ENV==='production' || !['127.0.0.1','::1','localhost'].includes(host),
    trustLoopbackTlsProxy:process.env.FSM_TRUST_LOOPBACK_TLS_PROXY==='true'});
  const stop = async () => { await server.close(); await Promise.all([appPool.end(),identityPool.end()]); };
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
  const address=await server.listen({host,port});
  console.log('Field service API listening at '+address);
} catch (error) {
  await Promise.allSettled([appPool.end(),identityPool.end()]);
  throw error;
}
