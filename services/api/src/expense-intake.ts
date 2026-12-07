import { admit } from './budget.ts';
import { requestSource } from './source.ts';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { spoolUpload } from './field-upload-spool.ts';
import { streamedUploadLimit } from './upload-limit.ts';
import type { SubmitExpenses, ExpenseReview } from '../../../packages/contracts/src/expense-intake.ts';
import {
  beginExpenseBatch,
  expenseSlot,
  storeReceiptFile,
  sealExpenseBatch,
  expenseForwarding,
  forwardDomain,
  allowedExpense,
} from '../../../packages/domains/src/expense-upload.ts';
import {
  expenseWorkspace,
  reviewReceipt,
  editExpense,
} from '../../../packages/domains/src/expense-review.ts';
import {
  expenseCategory,
  logExpense,
  type ExpenseInput,
} from '../../../packages/domains/src/workforce-costs.ts';
import {
  access,
  bad,
  deny,
  id,
  lost,
  memberTarget,
  tenantTarget,
  type WorkContext,
} from '../../../packages/domains/src/workforce-access.ts';
import { delegatedExpenseAuthority } from '../../../packages/domains/src/expense-delegation.ts';
type Session = (req: FastifyRequest) => Promise<ApiContext>;
type Mail = {
  OriginalRecipient: string;
  MessageID: string;
  Attachments: { Name: string; ContentType: string; ContentLength: number; Content: string }[];
};
const uuid = { type: 'string', format: 'uuid' },
  str = (limit: number) => ({ type: 'string', maxLength: limit }),
  integer = { type: 'integer', minimum: 1, maximum: 2147483647 },
  bool = { type: 'boolean' };
const shape = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});
const nullableJob = { anyOf: [uuid, { type: 'null' }] },
  editFields = {
    revision: integer,
    categoryId: uuid,
    amountMinor: { type: 'string', pattern: '^-?[0-9]{1,18}$' },
    title: str(300),
    supplier: str(200),
    jobId: nullableJob,
    reimbursable: bool,
  };
const receipt = {
  ...editFields,
  commandId: uuid,
  expenseOn: { type: 'string', format: 'date' },
  receiptReference: str(200),
  receiptAssetId: uuid,
};
const required = ['commandId', 'categoryId', 'amountMinor', 'title', 'expenseOn', 'reimbursable'];
const mailShape = shape({
  OriginalRecipient: str(350),
  MessageID: str(300),
  Attachments: {
    type: 'array',
    minItems: 1,
    maxItems: 25,
    items: shape({ Name: str(180), ContentType: str(120), ContentLength: integer, Content: str(37000000) }),
  },
});
function authValue() {
  const user = process.env.FSM_POSTMARK_INBOUND_USER,
    pass = process.env.FSM_POSTMARK_INBOUND_PASSWORD;
  if (user && pass) return 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
  if (process.env.NODE_ENV === 'production') return null;
  return sandboxAuth;
}
const sandboxAuth = 'Basic ' + Buffer.from('simulator:' + randomBytes(32).toString('hex')).toString('base64');
const equal = (a: string, b: string) =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
function mailKey(s: string) {
  const buf = createHash('sha256').update(s).digest().subarray(0, 16);
  buf[6] = (buf[6] & 15) | 0x50;
  buf[8] = (buf[8] & 63) | 128;
  const h = buf.toString('hex');
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
}
async function result(reply: FastifyReply, fn: () => Promise<unknown>) {
  reply.header('Cache-Control', 'private, no-store');
  try {
    return await fn();
  } catch (e) {
    const err = e as { extensions?: { code?: string }; code?: string; message: string },
      code = err.extensions?.code ?? err.code ?? '';
    const status: Record<string, number> = {
      FORBIDDEN: 403,
      CONFLICT: 409,
      NOT_FOUND: 404,
      INVALID_INPUT: 422,
      UNAUTHENTICATED: 401,
    };
    if (!status[code]) throw e;
    return reply.code(status[code]).send({ error: { code, message: err.message } });
  }
}
async function acceptMail(pool: Pool, i: Mail) {
  const parts = i.OriginalRecipient.toLowerCase().split('@');
  if (parts.length !== 2 || parts[1] !== forwardDomain() || !/^receipts-[0-9a-f]{40}$/.test(parts[0]))
    return lost('Forwarding destination unavailable.');
  if (!i.MessageID.trim() || !i.Attachments.length || i.Attachments.length > 25)
    return bad('Invalid inbound message.');
  const target = (await pool.query('SELECT * FROM fsm.expense_forward_target($1)', [parts[0]])).rows[0];
  if (!target) return lost('Forwarding destination unavailable.');
  const dir = await mkdtemp(join(tmpdir(), 'fsm-receipt-mail-'));
  try {
    const data = [];
    for (const [index, a] of i.Attachments.entries()) {
      if (typeof a?.Content !== 'string' || !/^[a-zA-Z0-9+/]+={0,2}$/.test(a.Content))
        return bad('Invalid encoded attachment.');
      const bytes = Buffer.from(a.Content, 'base64');
      if (bytes.length !== a.ContentLength) return bad('Attachment size mismatch.');
      const path = join(dir, String(index));
      await writeFile(path, bytes, { mode: 0o600 });
      data.push({
        file: { name: a.Name, mime: a.ContentType, size: bytes.length },
        path,
        hash: createHash('sha256').update(bytes).digest()
      });
    }
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const t = target.tenant_id;
      await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
      await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [t]);
      if (
        !(
          await db.query(
            'SELECT FROM expense_dropboxes WHERE tenant_id=$1 AND id=$2 AND active AND owner_member_id=$3 AND address_key=$4',
            [t, target.box_id, target.owner_id, parts[0]]
          )
        ).rowCount
      )
        return lost('Forwarding destination unavailable.');
      const c = await delegatedExpenseAuthority(db, t, target.owner_id, target.box_id);
      access(c, 'EXT-002', tenantTarget(c));
      const key = 'mail:' + target.box_id + ':' + i.MessageID;
      const batch = await beginExpenseBatch(db, c, {
        commandId: mailKey(key),
        source: key,
        channel: 'email',
        dropbox: target.box_id,
        mode: 'auto',
        files: data.map((item) => item.file)
      });
      for (const [index, item] of data.entries()) {
        await storeReceiptFile(db, c, batch.batchId, index + 1, item.path, item.hash);
      }
      const sealed = await sealExpenseBatch(db, c, batch.batchId);
      await db.query('COMMIT');
      return sealed;
    } catch (e) {
      await db.query('ROLLBACK');
      throw e;
    } finally {
      db.release();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export function registerExpenseIntake(app: FastifyInstance, pool: Pool, session: Session) {
  const actor = async <T>(
    req: FastifyRequest,
    write: boolean,
    fn: (db: PoolClient, c: WorkContext) => Promise<T>,
  ) => {
    const ctx = await session(req);
    return withStaffContext(ctx, write, (db, policy) => fn(db, { actor: ctx.actor, policy }));
  };
  app.get('/v1/expenses/access', (req, rep) =>
    result(rep, () => actor(req, false, async (_db, c) => ({ available: allowedExpense(c, 'OPS098') }))),
  );
  app.get<{ Querystring: { q?: string; jobId?: string; offset?: number } }>(
    '/v1/expenses/workspace',
    {
      schema: {
        querystring: shape(
          { q: str(200), jobId: uuid, offset: { type: 'string', pattern: '^[0-9]{1,8}$' } },
          [],
        ),
      },
    },
    (req, rep) =>
      result(rep, () =>
        actor(req, true, (db, c) =>
          expenseWorkspace(db, c, req.query.q, req.query.jobId, Number(req.query.offset ?? 0)),
        ),
      ),
  );
  app.post<{ Body: SubmitExpenses }>(
    '/v1/expenses/uploads',
    {
      schema: {
        body: shape(
          {
            commandId: uuid,
            channel: { enum: ['supplier_upload', 'mobile', 'job'] },
            jobId: uuid,
            mode: { enum: ['auto', 'manual'] },
            files: {
              type: 'array',
              minItems: 1,
              maxItems: 25,
              items: shape({ name: str(180), mime: str(120), size: integer }),
            },
          },
          ['commandId', 'channel', 'mode', 'files'],
        ),
      },
    },
    (req, rep) => result(rep, () => actor(req, true, (db, c) => beginExpenseBatch(db, c, req.body))),
  );
  app.register(async (api) => {
    api.addContentTypeParser('application/octet-stream', (_req, stream, done) => done(null, stream));
    api.post<{ Params: { batchId: string; ordinal: number }; Body: Readable }>(
      '/v1/expenses/uploads/:batchId/files/:ordinal',
      {
        bodyLimit: 500000000,
        preParsing: streamedUploadLimit(8000000, 2),
        schema: {
          params: shape({ batchId: uuid, ordinal: { type: 'string', pattern: '^(?:[1-9]|1[0-9]|2[0-5])$' } }),
        },
      },
      (req, rep) =>
        result(rep, async () => {
          const { batchId } = req.params,
            ordinal = Number(req.params.ordinal),
            slot = await actor(req, true, (db, c) => expenseSlot(db, c, batchId, ordinal));
          if (req.headers['content-type']?.split(';')[0] !== 'application/octet-stream')
            return bad('Send the original file bytes.');
          return spoolUpload(rep, req.body, slot.size, (path, hash) =>
            actor(req, true, (db, c) => storeReceiptFile(db, c, batchId, ordinal, path, hash)),
          );
        }),
    );
  });
  app.post<{ Params: { batchId: string } }>('/v1/expenses/uploads/:batchId/submit', (req, rep) =>
    result(rep, () => actor(req, true, (db, c) => sealExpenseBatch(db, c, req.params.batchId))),
  );
  app.post<{ Body: ExpenseReview; Params: { doc: string } }>(
    '/v1/expenses/drafts/:doc',
    {
      schema: {
        body: shape(
          {
            ...editFields,
            commandId: uuid,
            action: { enum: ['save', 'approve', 'reject'] },
            reference: str(200),
            date: { type: 'string', format: 'date' },
          },
          ['revision', 'commandId', 'action'],
        ),
      },
    },
    (req, rep) =>
      result(rep, () => actor(req, true, (db, c) => reviewReceipt(db, c, req.params.doc, req.body))),
  );
  app.post<{ Body: ExpenseInput }>(
    '/v1/expenses/records',
    { schema: { body: shape(receipt, required) } },
    (req, rep) =>
      result(rep, () =>
        actor(req, true, (db, c) => logExpense(db, c, { ...req.body, workerId: c.actor.memberId })),
      ),
  );
  app.patch<{ Body: ExpenseInput & { revision: number }; Params: { expense: string } }>(
    '/v1/expenses/records/:expense',
    { schema: { body: shape({ ...receipt, workerId: uuid }, [...required, 'revision', 'workerId']) } },
    (req, rep) =>
      result(rep, () => actor(req, true, (db, c) => editExpense(db, c, req.params.expense, req.body))),
  );
  app.post<{ Body: { commandId: string; code: string; name: string } }>(
    '/v1/expenses/categories',
    { schema: { body: shape({ commandId: uuid, code: str(60), name: str(100) }) } },
    (req, rep) => result(rep, () => actor(req, true, (db, c) => expenseCategory(db, c, req.body))),
  );
  app.post<{ Body: { action: 'enable' | 'rotate' | 'disable' } }>(
    '/v1/expenses/forwarding',
    { schema: { body: shape({ action: { enum: ['enable', 'rotate', 'disable'] } }) } },
    (req, rep) => result(rep, () => actor(req, true, (db, c) => expenseForwarding(db, c, req.body.action))),
  );
  app.post<{ Body: Mail }>('/v1/expenses/inbound', {
    bodyLimit: 37_000_000,
    onRequest: async (req, rep) => {
      const budget = await admit(pool, 'login_source', 'expense-mail|' + requestSource(req), 1);
      if (!budget.allowed)
        return rep.code(429).header('retry-after', budget.wait_seconds).send({ error: { message: 'Try again shortly.' } });
      const auth = authValue();
      if (!auth || !equal(auth, String(req.headers.authorization ?? '')))
        return rep.header('Cache-Control','private, no-store').code(401).send({ error: { message: 'Inbound delivery authentication required.' } });
    }
  }, (req, rep) =>
    result(rep, async () => {
      const b = req.body;
      if (
        !b ||
        typeof b.OriginalRecipient !== 'string' ||
        typeof b.MessageID !== 'string' ||
        !Array.isArray(b.Attachments)
      )
        return bad('Invalid inbound envelope.');
      return acceptMail(pool, b);
    }),
  );
  if (process.env.NODE_ENV !== 'production')
    app.post<{ Body: Mail }>(
      '/v1/expenses/simulate-email',
      { bodyLimit: 37_000_000, onRequest:async req=>{await session(req);}, schema: { body: mailShape } },
      (req, rep) =>
        result(rep, async () => {
          await actor(req, true, async (db, c) => {
            access(c, 'EXT-002', tenantTarget(c));
            const tag = (
              await db.query('SELECT address_key FROM expense_dropboxes WHERE tenant_id=$1 AND active', [
                c.actor.tenantId,
              ])
            ).rows[0]?.address_key;
            if (req.body.OriginalRecipient !== tag + '@' + forwardDomain()) return deny();
          });
          const response = await app.inject({
            url: '/v1/expenses/inbound',
            method: 'POST',
            headers: { authorization: authValue()! },
            payload: req.body,
          });
          return rep.code(response.statusCode).send(response.json());
        }),
    );
  app.get<{ Params: { assetId: string } }>('/v1/expenses/files/:assetId', (req, rep) =>
    result(rep, async () => {
      const key = id(req.params.assetId),
        ctx = await session(req);
      const get = async (db: PoolClient, c: WorkContext) => {
        const r = (
          await db.query(
            `SELECT s.member_id,f.size,f.name FROM (SELECT *,expected_bytes::int size FROM expense_file_slots) f JOIN ocr_submissions s ON(s.tenant_id,s.id)=(f.tenant_id,f.batch_id) WHERE f.tenant_id=$1 AND f.asset_id=$2`,
            [c.actor.tenantId, key],
          )
        ).rows[0];
        if (!r) return lost('Receipt unavailable.');
        const b = await memberTarget(db, c, r.member_id, key);
        access(b.ctx, 'OPS098', b.target, 'read');
        return r;
      };
      const meta = await withStaffContext(ctx, false, (db, p) => get(db, { actor: ctx.actor, policy: p }));
      async function* chunks() {
        let size = 0;
        for (let n = 0; size < meta.size; n++) {
          const bytes = await withStaffContext(ctx, false, async (db, p) => {
            await get(db, { actor: ctx.actor, policy: p });
            return (
              await db.query<{ content: Buffer }>(
                'SELECT content FROM expense_file_chunks WHERE tenant_id=$1 AND asset_id=$2 AND seq=$3',
                [ctx.actor.tenantId, key, n],
              )
            ).rows[0]?.content;
          });
          if (!bytes) throw Error('Incomplete stored receipt.');
          size += bytes.length;
          yield bytes;
        }
      }
      return rep
        .type('application/octet-stream')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(meta.name))
        .header('Content-Length', meta.size)
        .send(Readable.from(chunks()));
    }),
  );
}
