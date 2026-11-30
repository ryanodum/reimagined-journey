import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { streamedUploadLimit } from './upload-limit.ts';
import { verifiedIngressSource } from '../../../packages/contracts/src/ingress.ts';
import { HubError } from '../../../packages/domains/src/client-hub.ts';
import {
  bankOverview,
  beginBank,
  canScanCheck,
  reviewCheck,
  authorizeBank,
  verifyBank,
  revokeBank,
  simulatePlaid,
  type BankConfirm
} from '../../../packages/domains/src/customer-bank.ts';
import {
  savedOptions,
  chargeSavedInvoice,
  readSavedInvoice
} from '../../../packages/domains/src/saved-invoice.ts';
const id = { type: 'string', format: 'uuid' },
  amount = { type: 'string', pattern: '^[0-9]{1,18}$' };
const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required
});
const bearer = (r: FastifyRequest) => {
  const token = /^Bearer (hs1\.[a-z0-9_.-]{1,256})$/i.exec(r.headers.authorization ?? '')?.[1];
  if (!token) throw new HubError('UNAUTHORIZED', 'Verify your Client Hub link.');
  return token;
};
type Setup = { Params: { setup: string } };
type Invoice = { Params: { invoice: string } };
export function registerCustomerBanks(app: FastifyInstance, pool: Pool) {
  const params = obj({ setup: id }),
    invoice = obj({ invoice: id });
  app.get('/hub/wallet/banks', (r) => bankOverview(pool, bearer(r)));
  app.post<{ Body: { commandId: string; entry: 'manual' | 'plaid' | 'check_scan' } }>(
    '/hub/wallet/banks',
    { schema: { body: obj({ commandId: id, entry: { enum: ['manual', 'plaid', 'check_scan'] } }) } },
    (r) => beginBank(pool, bearer(r), r.body)
  );
  app.post<Setup & { Body: { choice: 'checking' | 'savings' | 'cancel' } }>(
    '/hub/wallet/banks/:setup/simulate',
    { schema: { params, body: obj({ choice: { enum: ['checking', 'savings', 'cancel'] } }) } },
    (r) => simulatePlaid(pool, bearer(r), r.params.setup, r.body.choice)
  );
  app.post<Setup & { Body: { photo: string } }>(
    '/hub/wallet/banks/:setup/scan',
    {
      bodyLimit: 6_700_000,
      preParsing: streamedUploadLimit(0, 2),
      onRequest: async (r) => {
        if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(r.params.setup))
          throw new HubError('NOT_FOUND', 'Bank authorization unavailable.');
        await canScanCheck(pool, bearer(r), r.params.setup);
      },
      schema: {
        params,
        body: obj({
          photo: { type: 'string', minLength: 20, maxLength: 6_666_672, pattern: '^[A-Za-z0-9+/]+={0,2}$' }
        })
      }
    },
    async (r) => {
      const data = Buffer.from(r.body.photo, 'base64');
      try {
        return await reviewCheck(pool, bearer(r), r.params.setup, data);
      } finally {
        data.fill(0);
      }
    }
  );
  app.post<Setup & { Body: BankConfirm }>(
    '/hub/wallet/banks/:setup/authorize',
    {
      schema: {
        params,
        body: obj(
          {
            consent: { type: 'boolean' },
            holder: { type: 'string', minLength: 1, maxLength: 150 },
            holderType: { enum: ['individual', 'company'] },
            publicToken: { type: 'string', maxLength: 300 },
            accountId: { type: 'string', maxLength: 160 },
            details: obj({
              routing: { type: 'string', pattern: '^[0-9]{9}$' },
              account: { type: 'string', pattern: '^[0-9]{4,17}$' },
              kind: { enum: ['checking', 'savings'] }
            })
          },
          ['consent', 'holder', 'holderType']
        )
      }
    },
    (r) =>
      authorizeBank(pool, bearer(r), r.params.setup, r.body, {
        ip: verifiedIngressSource(r.headers, r.ip, r.method, r.url.split('?')[0]),
        userAgent: String(r.headers['user-agent'] ?? '').slice(0, 500)
      })
  );
  app.post<Setup & { Body: { amounts?: number[]; descriptor?: string } }>(
    '/hub/wallet/banks/:setup/verify',
    {
      schema: {
        params,
        body: obj(
          {
            amounts: {
              type: 'array',
              items: { type: 'integer', minimum: 1, maximum: 99 },
              minItems: 2,
              maxItems: 2
            },
            descriptor: { type: 'string', pattern: '^SM[A-Z0-9]{4}$' }
          },
          []
        )
      }
    },
    (r) => verifyBank(pool, bearer(r), r.params.setup, r.body.descriptor ?? r.body.amounts)
  );
  app.post<Setup>('/hub/wallet/banks/:setup/revoke', { schema: { params, body: obj({}) } }, (r) =>
    revokeBank(pool, bearer(r), r.params.setup)
  );
  app.get<Invoice>('/hub/invoices/:invoice/saved-methods', { schema: { params: invoice } }, (r) =>
    savedOptions(pool, bearer(r), r.params.invoice)
  );
  app.post<Invoice & { Body: Parameters<typeof chargeSavedInvoice>[3] }>(
    '/hub/invoices/:invoice/pay-saved',
    {
      schema: {
        params: invoice,
        body: obj(
          {
            commandId: id,
            methodId: id,
            consent: { type: 'boolean' },
            amountMinor: amount,
            tipMinor: amount
          },
          ['commandId', 'methodId', 'amountMinor', 'consent']
        )
      }
    },
    (r) => chargeSavedInvoice(pool, bearer(r), r.params.invoice, r.body)
  );
  app.post<Invoice & { Body: { attemptId: string } }>(
    '/hub/invoices/:invoice/saved-status',
    { schema: { params: invoice, body: obj({ attemptId: id }) } },
    (r) => readSavedInvoice(pool, bearer(r), r.params.invoice, r.body.attemptId)
  );
}
