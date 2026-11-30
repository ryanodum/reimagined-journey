import { createHash } from 'node:crypto';
import { mkdtemp, rm, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { authorize } from '../../../packages/policy/src/index.ts';
import { decision, staffQuoteContext } from '../../../packages/domains/src/quotes-access.ts';
import type { TrustedPolicyContext } from '../../../packages/policy/src/types.ts';
import {
  inspectQuoteUpload,
  readQuoteAsset,
  storeQuoteAsset,
  quoteMediaLimits,
  MediaError
} from '../../../packages/domains/src/quote-media.ts';
import type { QuoteMediaKind } from '../../../packages/domains/src/quote-media.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { streamedUploadLimit } from './upload-limit.ts';

const uuid = { type: 'string', format: 'uuid' };
async function allowed(
  db: PoolClient,
  policy: TrustedPolicyContext,
  quote: string,
  kind?: QuoteMediaKind,
  lock = false
) {
  const auth = await staffQuoteContext(
    db,
    {
      actor: { tenantId: policy.account.id, memberId: policy.principal.id },
      policy: { ...policy, transaction: db }
    },
    quote,
    lock
  ).catch((error) => {
    if (error instanceof CrmError && error.code === 'NOT_FOUND')
      throw new MediaError(404, 'Quote unavailable.');
    throw error;
  });
  const read = decision(auth, 'FIN-013', 'read');
  if (!read.allowed) throw new MediaError(403, 'Access to this quote is restricted.');
  if (!kind) return;
  const result = await db.query<{ status: string }>(
    'SELECT status FROM quotes WHERE tenant_id=$1 AND id=$2',
    [policy.account.id, quote]
  );
  const status = result.rows[0]?.status;
  if (status !== 'draft' && status !== 'changes_requested')
    throw new MediaError(409, 'This quote revision is closed.');
  const evidence = {
    ...auth.policy.evidence,
    transition: { expected: status, current: status, permitted: true },
    requiredChecks: [{ kind: 'parent_media' as const, featureId: 'FIN-013', targetId: quote }],
    nestedChecks: [{ kind: 'parent_media' as const, decision: read }]
  };
  const feature = kind === 'line' ? 'FIN-018' : kind === 'intro' ? 'FIN-022' : 'FIN-023';
  if (!decision({ ...auth, policy: { ...auth.policy, evidence } }, feature).allowed)
    throw new MediaError(403, 'The current plan or permissions do not allow this upload.');
}
export function replyWithAsset(
  reply: FastifyReply,
  asset: { bytes: Buffer; mimeType: string; name: string } | null
) {
  if (!asset) throw new MediaError(404, 'File unavailable.');
  return reply
    .type(asset.mimeType)
    .header('Cache-Control', 'private, no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header(
      'Content-Disposition',
      (asset.mimeType.startsWith('image/') ? 'inline' : 'attachment') +
        "; filename*=UTF-8''" +
        encodeURIComponent(asset.name).replace(/'/g, '%27')
    )
    .send(asset.bytes);
}
export function registerQuoteMedia(
  app: FastifyInstance,
  session: (req: FastifyRequest) => Promise<ApiContext>
) {
  app.register(async (api) => {
    api.addContentTypeParser(
      ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
      (_req, stream, done) => done(null, stream)
    );
    api.get<{ Params: { quoteId: string; assetId: string } }>(
      '/v1/quotes/:quoteId/media/:assetId',
      {
        schema: {
          params: {
            type: 'object',
            required: ['quoteId', 'assetId'],
            properties: { quoteId: uuid, assetId: uuid }
          }
        }
      },
      async (req, reply) => {
        const ctx = await session(req);
        const asset = await withStaffContext(ctx, false, async (db, policy) => {
          await allowed(db, policy, req.params.quoteId);
          return readQuoteAsset(db, ctx.actor.tenantId, req.params.quoteId, req.params.assetId);
        });
        return replyWithAsset(reply, asset);
      }
    );
    api.get<{ Params: { jobId: string; lineId: string } }>(
      '/v1/jobs/:jobId/lines/:lineId/image',
      {
        schema: {
          params: { type: 'object', required: ['jobId', 'lineId'], properties: { jobId: uuid, lineId: uuid } }
        }
      },
      async (req, reply) => {
        const ctx = await session(req);
        const { jobId, lineId } = req.params,
          tenant = ctx.actor.tenantId;
        const asset = await withStaffContext(ctx, false, async (db, policy) => {
          const row = (
            await db.query<{
              quote_id: string;
              image_asset_id: string;
              owner_id: string | null;
              members: string[];
              crews: string[];
              current_crews: string[];
            }>(
              `
          SELECT j.quote_id,ql.image_asset_id,coalesce(j.salesperson_id,q.created_by,c.created_by) AS owner_id,
           ARRAY(SELECT DISTINCT a.member_id FROM visits v JOIN schedule_assignments a ON(a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
             WHERE v.tenant_id=j.tenant_id AND v.job_id=j.id) AS members,
           ARRAY(SELECT DISTINCT a.crew_id FROM visits v JOIN schedule_crews a ON(a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
             WHERE v.tenant_id=j.tenant_id AND v.job_id=j.id) AS crews,
           ARRAY(SELECT cm.crew_id FROM fsm.current_crew_memberships cm WHERE cm.tenant_id=j.tenant_id AND cm.member_id=$4) AS current_crews
           FROM jobs j JOIN job_lines jl ON(jl.tenant_id,jl.job_id)=(j.tenant_id,j.id)
           JOIN quotes q ON(q.tenant_id,q.id)=(j.tenant_id,j.quote_id)
           JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id)
           JOIN quote_lines ql ON (ql.tenant_id,ql.quote_id,ql.id)=(j.tenant_id,j.quote_id,jl.source_quote_line_id)
           WHERE j.tenant_id=$1 AND j.id=$2 AND jl.id=$3 AND ql.image_asset_id IS NOT NULL`,
              [tenant, jobId, lineId, ctx.actor.memberId]
            )
          ).rows[0];
          if (!row) return null;
          const access = authorize(
            { ...policy, transaction: db, principal: { ...policy.principal, crewIds: row.current_crews } },
            {
              featureId: 'OPS059',
              surface: 'api',
              operation: 'read',
              target: {
                id: jobId,
                tenantId: tenant,
                ownerId: row.owner_id ?? undefined,
                memberIds: row.members,
                crewIds: row.crews
              }
            }
          );
          if (!access.allowed) throw new MediaError(403, 'Access to this job is restricted.');
          return readQuoteAsset(db, tenant, row.quote_id, row.image_asset_id);
        });
        return replyWithAsset(reply, asset);
      }
    );
    api.post<{ Params: { quoteId: string; kind: QuoteMediaKind }; Body: Readable }>(
      '/v1/quotes/:quoteId/media/:kind',
      {
        bodyLimit: 100000000,
        schema: {
          params: {
            type: 'object',
            required: ['quoteId', 'kind'],
            properties: { quoteId: uuid, kind: { type: 'string', enum: Object.keys(quoteMediaLimits) } }
          },
          headers: {
            type: 'object',
            required: ['idempotency-key', 'x-file-name'],
            properties: { 'idempotency-key': uuid, 'x-file-name': { type: 'string', maxLength: 1200 } }
          }
        },
        preParsing: streamedUploadLimit(8_000_000, 2)
      },
      async (req, reply) => {
        const { quoteId, kind } = req.params,
          ctx = await session(req);
        await withStaffContext(ctx, false, (db, p) => allowed(db, p, quoteId, kind));
        const limit = quoteMediaLimits[kind];
        if (Number(req.headers['content-length'] ?? 0) > limit)
          throw new MediaError(413, 'The file exceeds the allowed size.');
        let name: string;
        try {
          name = decodeURIComponent(String(req.headers['x-file-name'])).normalize('NFC');
        } catch {
          throw new MediaError(400, 'Invalid file name.');
        }
        if (!name || name.length > 240 || /[\\/\u0000-\u001f\u007f]/.test(name))
          throw new MediaError(400, 'Invalid file name.');
        const type = String(req.headers['content-type']).split(';')[0];
        if (!['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(type))
          throw new MediaError(415, 'Unsupported file format.');
        const dir = await mkdtemp(join(tmpdir(), 'fsm-quote-')),
          path = join(dir, 'upload');
        try {
          const hash = createHash('sha256'),
            file = await open(path, 'wx', 0o600);
          let size = 0;
          try {
            for await (const chunk of req.body) {
              const bytes = Buffer.from(chunk);
              size += bytes.length;
              if (size > limit) throw new MediaError(413, 'The file exceeds the allowed size.');
              hash.update(bytes);
              await file.writeFile(bytes);
            }
          } finally {
            await file.close();
          }
          const inspection = await inspectQuoteUpload(path, type, kind);
          const digest = hash.digest();
          const asset = await withStaffContext(ctx, true, async (db, p) => {
            await allowed(db, p, quoteId, kind, true);
            return storeQuoteAsset(db, {
              tenant: ctx.actor.tenantId,
              member: ctx.actor.memberId,
              quote: quoteId,
              command: String(req.headers['idempotency-key']),
              type,
              kind,
              path,
              name,
              hash: digest,
              inspection
            });
          });
          return reply.code(201).send(asset);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    );
  });
}
