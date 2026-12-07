import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { HubError } from '../../../packages/domains/src/client-hub.ts';
import {
  completeHubWalletSetup,
  listHubWallet,
  removeHubWalletMethod,
  setHubWalletDefault,
  simulateHubWalletSetup,
  startHubWalletSetup
} from '../../../packages/domains/src/wallet.ts';
function bearer(req: FastifyRequest) {
  const token = /^Bearer ([A-Za-z0-9_.-]{1,512})$/.exec(req.headers.authorization ?? '')?.[1];
  if (!token) throw new HubError('UNAUTHORIZED', 'Sign in to Client Hub.');
  return token;
}
const uuid = { type: 'string', format: 'uuid' };
const body = (props: Record<string, unknown>, required = Object.keys(props)) => ({
  type: 'object',
  additionalProperties: false,
  properties: props,
  required
});
export function registerWalletRoutes(app: FastifyInstance, pool: Pool) {
  app.get('/hub/wallet', (req) => listHubWallet(pool, bearer(req)));
  app.post<{ Body: Parameters<typeof startHubWalletSetup>[2] }>(
    '/hub/wallet/setup',
    { schema: { body: body({ commandId: uuid, consent: { const: true } }) } },
    (req) => startHubWalletSetup(pool, bearer(req), req.body)
  );
  app.post<{ Body: Parameters<typeof completeHubWalletSetup>[2] }>(
    '/hub/wallet/complete',
    { schema: { body: body({ setupId: uuid }) } },
    (req) => completeHubWalletSetup(pool, bearer(req), req.body)
  );
  app.post<{ Body: Parameters<typeof setHubWalletDefault>[2] }>(
    '/hub/wallet/default',
    { schema: { body: body({ commandId: uuid, methodId: uuid, sourceMethodId: uuid, replaceAutopay: { type: 'boolean' } }, ['commandId','methodId','replaceAutopay']) } },
    (req) => setHubWalletDefault(pool, bearer(req), req.body)
  );
  app.post<{ Body: Parameters<typeof removeHubWalletMethod>[2] }>(
    '/hub/wallet/remove',
    { schema: { body: body({ commandId: uuid, methodId: uuid }) } },
    (req) => removeHubWalletMethod(pool, bearer(req), req.body)
  );
  app.post<{ Body: Parameters<typeof simulateHubWalletSetup>[2] }>(
    '/hub/wallet/simulate',
    {
      schema: {
        body: body({ setupId: uuid, outcome: { enum: ['visa', 'mastercard', 'decline', 'cancel'] } })
      }
    },
    (req) => simulateHubWalletSetup(pool, bearer(req), req.body)
  );
}
