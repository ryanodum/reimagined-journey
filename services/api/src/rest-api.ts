import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  withDelegation,
  checkMember,
  stop,
  DeveloperError,
} from '../../../packages/domains/src/developer-oauth.ts';
import { callMcpTool, searchRecords, isLookup } from '../../../packages/domains/src/assistant-tools.ts';
import { coerceInputValue, isInputObjectType, type GraphQLSchema } from 'graphql';
import { clientPolicyTarget, editClient, setClientArchived } from '../../../packages/domains/src/crm.ts';
import { authorize, authorizeNamed } from '../../../packages/policy/src/index.ts';
import { archiveQuote, saveQuoteDraft } from '../../../packages/domains/src/quotes.ts';
import { changeInvoiceStatus } from '../../../packages/domains/src/financial-lifecycle.ts';
import { createJob, reviseJob, setJobStatus } from '../../../packages/domains/src/jobs.ts';
import { staffIssueInvoice, financialViewer } from '../../../packages/domains/src/financial-staff.ts';
import { listStockLevels } from '../../../packages/domains/src/inventory.ts';
import { listClientMemberships, membershipAccess } from '../../../packages/domains/src/memberships.ts';
import { token, budget, denied } from './developer.ts';

const version = '2026-11-01';
export function registerRestApi(app: FastifyInstance, pool: Pool, schema: GraphQLSchema) {
  type Inputs = {
    SetClientArchivedInput: Parameters<typeof setClientArchived>[2];
    EditClientInput: Parameters<typeof editClient>[2];
    JobStatusInput: Parameters<typeof setJobStatus>[2];
    ReviseJobInput: Parameters<typeof reviseJob>[2];
    ArchiveQuoteInput: Parameters<typeof archiveQuote>[2];
    SaveQuoteDraftInput: Parameters<typeof saveQuoteDraft>[2];
    InvoiceStatusInput: Parameters<typeof changeInvoiceStatus>[2];
    CreateJobInput: Parameters<typeof createJob>[2];
    FinancialIssue: Parameters<typeof staffIssueInvoice>[2];
  };
  function input<K extends keyof Inputs>(name: K, body: Record<string, unknown>): Inputs[K] {
    const type = schema.getType(name);
    if (!isInputObjectType(type)) throw Error('Missing input definition for ' + name);
    return coerceInputValue(body, type, (_path, _value, error) =>
      stop('invalid_request', error.message),
    ) as Inputs[K];
  }
  for (const resource of ['clients', 'jobs', 'quotes', 'invoices', 'inventory', 'memberships'] as const) {
    const readOnly = resource === 'memberships' || resource === 'inventory';
    app.route<{
      Body: Record<string, unknown>;
      Params: { key?: string };
      Querystring: { id?: string; query?: string; limit?: string; clientId?: string };
    }>({
      method: readOnly ? ['GET'] : ['GET', 'POST', 'PATCH', 'DELETE'],
      url: '/api/v1/' + resource + (readOnly ? '' : '/:key?'),
      bodyLimit: 65536,
      schema: {
        params: { type: 'object', properties: { key: { type: 'string', format: 'uuid' } } },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', format: 'uuid' },
            clientId: { type: 'string', format: 'uuid' },
            query: { type: 'string', maxLength: 180 },
            limit: { type: 'string', pattern: '^(?:[1-9]|[1-4][0-9]|50)$' },
          },
        },
      },
      handler: async (req, reply) => {
        reply.header('API-Version', version).header('cache-control', 'private, no-store');
        try {
          if (req.headers['api-version'] && req.headers['api-version'] !== version)
            stop('invalid_request', 'Unsupported API version.');
          const credential = token(req),
            write = req.method !== 'GET',
            edit = req.method === 'PATCH' || req.method === 'DELETE',
            key = req.params.key;
          if ((edit && !key) || (req.method === 'POST' && key))
            stop('invalid_request', 'Use a record ID for updates and deletion.');
          await withDelegation(pool, credential, false, (db, d) => budget(db, d, write ? 10 : 3, reply));
          return await withDelegation(pool, credential, write, async (db, d) => {
            if (!d.scope.includes('api:read')) stop('forbidden', 'API access is outside this grant.');
            checkMember(d.policy, 'AP-137');
            const scope = edit
              ? 'manage_' + resource
              : write
                ? (
                    {
                      clients: 'upsert_client',
                      quotes: 'create_quote',
                      jobs: 'create_job',
                      invoices: 'issue_invoice',
                    } as Record<string, string>
                  )[resource]
                : resource === 'inventory'
                  ? 'read_inventory'
                  : resource === 'memberships'
                    ? 'read_memberships'
                    : 'search_' + resource;
            if (!d.scope.includes(scope)) stop('forbidden', 'Resource outside this grant.');
            const c = { actor: d.actor, policy: d.policy };
            if (!write) {
              if (resource === 'inventory') return { data: await listStockLevels(db, c) };
              if (resource === 'memberships') {
                membershipAccess(c, 'read');
                const rows = req.query.clientId
                  ? await listClientMemberships(db, c, req.query.clientId)
                  : (
                      await db.query(
                        'SELECT id,client_id,state,starts_on,renews_on FROM service_memberships WHERE tenant_id=$1 ORDER BY id LIMIT $2',
                        [d.actor.tenantId, req.query.limit ?? 100],
                      )
                    ).rows;
                return { data: rows };
              }
              if (!isLookup(scope) || !d.tools.includes(scope))
                return stop('forbidden', 'Unregistered search scope.');
              const { rows } = await searchRecords(
                db,
                d.policy,
                scope,
                key
                  ? { id: key, limit: 1 }
                  : { ...req.query, limit: req.query.limit ? Number(req.query.limit) : undefined },
              );
              if (!key) return { data: rows };
              if (!rows.length) return stop('not_found', 'Record unavailable.');
              const versionField = resource === 'jobs' ? 'version' : 'revision';
              const current = (
                await db.query(
                  'SELECT ' + versionField + ' FROM ' + resource + ' WHERE tenant_id=$1 AND id=$2',
                  [d.actor.tenantId, key],
                )
              ).rows[0];
              return { data: { ...rows[0], ...current } };
            }
            if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))
              stop('invalid_request', 'Send a JSON object.');
            if (edit && key) {
              const remove = req.method === 'DELETE';
              if (resource === 'clients') {
                const target = {
                  tenantId: d.actor.tenantId,
                  id: key,
                  ...(await clientPolicyTarget(db, d.actor, key)),
                };
                const request = {
                  featureId: remove ? 'OPS014' : 'OPS001',
                  surface: 'api' as const,
                  operation: 'write' as const,
                  target,
                };
                const policy = {
                  ...d.policy,
                  evidence: {
                    ...d.policy.evidence,
                    transition: { expected: key, current: key, permitted: true },
                  },
                };
                if (
                  !(remove ? authorize(policy, request) : authorizeNamed(policy, 'editClient', request))
                    .allowed
                )
                  stop('forbidden', 'Client update unavailable.');
                return {
                  data: remove
                    ? await setClientArchived(
                        db,
                        d.actor,
                        input('SetClientArchivedInput', { ...req.body, clientId: key, archived: true }),
                      )
                    : await editClient(db, d.actor, input('EditClientInput', { ...req.body, clientId: key })),
                };
              }
              if (resource === 'jobs') {
                const body = { ...req.body, jobId: key };
                return {
                  data:
                    remove || req.body.status
                      ? await setJobStatus(
                          db,
                          c,
                          input('JobStatusInput', remove ? { ...body, status: 'archived' } : body),
                        )
                      : await reviseJob(db, c, input('ReviseJobInput', body)),
                };
              }
              if (resource === 'quotes') {
                const body = { ...req.body, quoteId: key };
                return {
                  data: remove
                    ? await archiveQuote(db, c, input('ArchiveQuoteInput', body))
                    : await saveQuoteDraft(db, c, input('SaveQuoteDraftInput', body)),
                };
              }
              return {
                data: await changeInvoiceStatus(
                  db,
                  await financialViewer(db, c),
                  input('InvoiceStatusInput', {
                    ...req.body,
                    invoiceId: key,
                    ...(remove ? { action: 'void' } : {}),
                  }),
                ),
              };
            }
            const data =
              resource === 'jobs'
                ? await createJob(db, c, input('CreateJobInput', req.body))
                : resource === 'invoices'
                  ? await staffIssueInvoice(
                      db,
                      await financialViewer(db, c),
                      input('FinancialIssue', req.body),
                    )
                  : await callMcpTool(db, d, scope, req.body);
            reply.code(201);
            return { data };
          });
        } catch (e) {
          if (e instanceof DeveloperError && e.code === 'invalid_grant')
            return denied(reply, new DeveloperError('invalid_token', 'Invalid or expired bearer token.'));
          const code = (e as { code?: string }).code;
          if (code && ['FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'INVALID_INPUT'].includes(code))
            return denied(
              reply,
              new DeveloperError(
                code === 'INVALID_INPUT' ? 'invalid_request' : code.toLowerCase(),
                (e as Error).message,
              ),
            );
          return denied(reply, e);
        }
      },
    });
  }
}
