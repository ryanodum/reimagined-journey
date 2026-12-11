import {decodeCsv} from '../../../packages/contracts/src/competitor-csv.ts';
import { GraphQLError } from 'graphql';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { authorize, authorizeNamed, type TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import { digest } from '../../../packages/domains/src/intake-validation.ts';
import { importInvoiceFile, revertInvoiceFile } from '../../../packages/domains/src/invoice-imports.ts';
import {
  changeSchedule,
  decide,
  DispatchError,
  type Change,
} from '../../../packages/domains/src/dispatch.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { TeamError } from '../../../packages/domains/src/team.ts';
import { WorkError, id } from '../../../packages/domains/src/workforce-access.ts';
import type { IdentityPrincipal } from '../../../packages/domains/src/identity.ts';
import { currentPolicy, withStaffContext, type ApiContext } from './staff-context.ts';

type Command =
  | { kind: 'invoice-import'; filename: string; csv: string }
  | { kind: 'invoice-revert'; batchId: string }
  | { kind: 'schedule-bulk'; changes: Change[] };
type Claim = { tenant_id: string; id: string; claim_id: string };

const table = 'fsm_office.operations';
const summary =
  'id,kind,state,label,requested,affected,error_code AS "errorCode",error_message AS "errorMessage",(error_report_csv IS NOT NULL) AS "hasErrorReport",created_at AS "createdAt",finished_at AS "finishedAt"';

function requireAccess(policy: TrustedPolicyContext, kind: Command['kind'], write: boolean) {
  const target = { tenantId: policy.account.id, id: policy.account.id };
  const request = {
    featureId: 'FIN-050',
    surface: 'api' as const,
    operation: write ? ('write' as const) : ('read' as const),
    target,
  };
  const decision =
    kind === 'schedule-bulk'
      ? decide(policy, write ? 'OPS042' : 'OPS037', write)
      : write
        ? authorize(policy, request)
        : authorizeNamed(policy, 'invoiceImportHistory', request);
  if (!decision.allowed) throw new WorkError('FORBIDDEN', 'This operation is unavailable to your role.');
}

function readCommand(req: FastifyRequest): Command {
  if (Buffer.isBuffer(req.body)) {
    let csv: string, filename: string;
    try {
      csv = decodeCsv(req.body);
      filename = decodeURIComponent(String(req.headers['x-invoice-filename'] ?? 'invoices.csv'));
    } catch {
      throw new WorkError('INVALID_INPUT', 'Choose a CSV file with a valid filename.');
    }
    if (!filename.trim() || filename.length > 180 || /[\\/\x00-\x1f]/.test(filename))
      throw new WorkError('INVALID_INPUT', 'Choose a CSV filename.');
    return { kind: 'invoice-import', filename, csv };
  }
  const body = req.body as Partial<
    Extract<Command, { kind: 'schedule-bulk' }> | Extract<Command, { kind: 'invoice-revert' }>
  > | null;
  if (body?.kind === 'invoice-revert') return { kind: body.kind, batchId: id(body.batchId) };
  if (
    body?.kind === 'schedule-bulk' &&
    Array.isArray(body.changes) &&
    body.changes.length >= 1 &&
    body.changes.length <= 1000 &&
    body.changes.every(
      (c) =>
        c &&
        typeof c === 'object' &&
        Object.keys(c).every((field) =>
          [
            'itemId',
            'expectedVersion',
            'day',
            'startsAt',
            'durationMinutes',
            'memberIds',
            'crewIds',
          ].includes(field)
        ) &&
        typeof c.itemId === 'string' &&
        Number.isInteger(c.expectedVersion) &&
        (c.day == null || typeof c.day === 'string') &&
        (c.startsAt == null || typeof c.startsAt === 'string') &&
        (c.durationMinutes == null || Number.isInteger(c.durationMinutes)) &&
        [c.memberIds, c.crewIds].every(
          (ids) => ids == null || (Array.isArray(ids) && ids.every((id) => typeof id === 'string'))
        )
    )
  )
    return { kind: body.kind, changes: body.changes };
  throw new WorkError('INVALID_INPUT', 'Choose a valid import, reversal or schedule change.');
}

async function enqueue(ctx: ApiContext, key: string, command: Command) {
  return withStaffContext(ctx, 'command-intake', async (db, policy) => {
    requireAccess(policy, command.kind, true);
    const hash = digest(command);
    const { tenantId, memberId, sessionId } = ctx.actor;
    await db.query(
      `INSERT INTO ${table}(tenant_id,id,member_id,session_id,transport,kind,digest,payload,label,requested)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) ON CONFLICT(tenant_id,id) DO NOTHING`,
      [
        tenantId,
        key,
        memberId,
        sessionId,
        ctx.transport,
        command.kind,
        hash,
        JSON.stringify(command),
        command.kind === 'invoice-import' ? command.filename : null,
        command.kind === 'schedule-bulk' ? command.changes.length : null,
      ]
    );
    const result = await db.query(
      `SELECT ${summary} FROM ${table}
      WHERE tenant_id=$1 AND id=$2 AND member_id=$3 AND digest=$4`,
      [tenantId, key, memberId, hash]
    );
    if (!result.rowCount) throw new WorkError('CONFLICT', 'This command ID was already used.');
    return result.rows[0];
  });
}

function knownFailure(error: unknown): { code: string; message: string } | undefined {
  if (error instanceof GraphQLError && ['FORBIDDEN','SESSION_EXPIRED'].includes(String(error.extensions.code)))
    return {code:'FORBIDDEN',message:error.message};
  if (
    error instanceof WorkError ||
    error instanceof CrmError ||
    error instanceof TeamError ||
    error instanceof DispatchError
  )
    return { code: error.code, message: error.message };
  const code = (error as { code?: string })?.code;
  if (code === '23505' || code === '23P01')
    return {
      code: 'CONFLICT',
      message: 'The records changed or the proposed work conflicts. Refresh before trying again.',
    };
  if (code === '22P02' || code === '22007' || code === '23514')
    return { code: 'INVALID_INPUT', message: 'The submitted operation contains an invalid value.' };
  if (code === '40001' || code === '40P01' || code?.startsWith('08') || code === '57P01') return undefined;
  return {
    code: 'INTERNAL_ERROR',
    message: 'The operation could not be applied. No changes were committed.',
  };
}

async function applyCommand(db: PoolClient, ctx: ApiContext, key: string, command: Command) {
  const policy = await currentPolicy(db, ctx, command.kind === 'schedule-bulk' ? true : 'invoice-batch');
  requireAccess(policy, command.kind, true);
  if (command.kind === 'schedule-bulk') {
    const rows = await changeSchedule(db, policy, 'OPS042', { commandId: key, changes: command.changes });
    return rows.length;
  }
  const work = { actor: ctx.actor, policy };
  const batch =
    command.kind === 'invoice-import'
      ? await importInvoiceFile(db, work, { commandId: key, filename: command.filename, csv: command.csv })
      : await revertInvoiceFile(db, work, command.batchId);
  return batch.documentCount as number;
}

// The claim is committed separately so it is visible across reconnects. The row lock,
// domain effects and completion are then held in one transaction. A crashed executor
// loses its uncommitted effects; another instance can take its expired claim.
export async function executeOfficeClaim(appPool: Pool, claim: Claim) {
  const db = await appPool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [claim.tenant_id]);
    const result = await db.query<{
      payload: Command;
      memberId: string;
      sessionId: string;
      identityId: string;
      roleKey: IdentityPrincipal['roleKey'];
      transport: ApiContext['transport'];
    }>(
      `
      SELECT o.payload,o.member_id AS "memberId",o.session_id AS "sessionId",m.identity_id AS "identityId",
        m.role_key AS "roleKey",o.transport FROM ${table} o JOIN members m ON (m.tenant_id,m.id)=(o.tenant_id,o.member_id)
      WHERE o.tenant_id=$1 AND o.id=$2 AND o.claim_id=$3 AND o.state='running' FOR UPDATE OF o`,
      [claim.tenant_id, claim.id, claim.claim_id]
    );
    const row = result.rows[0];
    if (row) {
      const actor = {
        tenantId: claim.tenant_id,
        memberId: row.memberId,
        sessionId: row.sessionId,
        identityId: row.identityId,
        roleKey: row.roleKey,
      };
      await db.query("SELECT set_config('fsm.audit_session',$1,true)", [row.sessionId]);
      await db.query('SAVEPOINT office_work');
      let affected: number | null = null;
      let failure: ReturnType<typeof knownFailure>;
      let report: string | null = null;
      try {
        affected = await applyCommand(
          db,
          { actor, appPool, transport: row.transport },
          claim.id,
          row.payload
        );
        // Surface deferred business constraints before making a terminal receipt.
        await db.query('SET CONSTRAINTS ALL IMMEDIATE');
      } catch (error) {
        affected = null;
        failure = knownFailure(error);
        if (error instanceof WorkError && 'errorReportCsv' in error && typeof error.errorReportCsv === 'string')
          report = error.errorReportCsv;
        if (!failure) throw error;
        await db.query('ROLLBACK TO SAVEPOINT office_work');
      }
      // Keep the claimed row locked across its ten-second lease while the terminal receipt commits.
      await db.query("SET LOCAL lock_timeout = '30s'");
      await db.query(
        `UPDATE ${table} SET state=$3,affected=$4,error_code=$5,error_message=$6,error_report_csv=$7,
        claim_id=NULL,payload=NULL,finished_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2`,
        [
          claim.tenant_id,
          claim.id,
          failure ? 'failed' : 'completed',
          affected,
          failure?.code ?? null,
          failure?.message ?? null,
          report,
        ]
      );
    }
    await db.query('COMMIT');
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    db.release(discard);
  }
}

function officeRunner(app: FastifyInstance, appPool: Pool, identityPool: Pool) {
  let closing = false,
    claiming = false,
    timer: ReturnType<typeof setInterval>;
  const running = new Set<Promise<void>>();
  async function wake() {
    if (closing || claiming || running.size >= 2) return;
    claiming = true;
    try {
      while (!closing && running.size < 2) {
        const claim = (await identityPool.query<Claim>('SELECT * FROM fsm_office.claim()')).rows[0];
        if (!claim) break;
        const task = executeOfficeClaim(appPool, claim)
          .catch(() => {
            console.warn('Office operation interrupted; its durable lease will be retried.');
          })
          .finally(() => {
            running.delete(task);
            void wake();
          });
        running.add(task);
      }
    } catch {
      if (!closing) console.warn('Office operation queue temporarily unavailable.');
    } finally {
      claiming = false;
    }
  }
  app.addHook('onReady', async () => {
    timer = setInterval(() => void wake(), 5000);
    timer.unref();
    void wake();
  });
  app.addHook('onClose', async () => {
    closing = true;
    clearInterval(timer);
    while (claiming) await new Promise((resolve) => setTimeout(resolve, 10));
    await Promise.all(running);
  });
  return wake;
}

export function registerOfficeOperations(
  app: FastifyInstance,
  appPool: Pool,
  identityPool: Pool,
  session: (req: FastifyRequest) => Promise<ApiContext>
) {
  const wake = officeRunner(app, appPool, identityPool);
  app.register(async (scoped) => {
    scoped.addContentTypeParser('text/csv', { parseAs: 'buffer', bodyLimit: 16777216 }, (_req, raw, done) =>
      done(null, raw)
    );
    scoped.post<{ Params: { id: string } }>(
      '/v1/staff-operations/:id',
      { bodyLimit: 16777216 },
      async (req, reply) => {
        const ctx = await session(req);
        const result = await enqueue(ctx, id(req.params.id), readCommand(req));
        void wake();
        return reply.code(result.state === 'queued' || result.state === 'running' ? 202 : 200).send(result);
      }
    );
    scoped.get<{ Params: { id: string } }>('/v1/staff-operations/:id', async (req) => {
      const ctx = await session(req);
      return withStaffContext(ctx, false, async (db, p) => {
        const row = (
          await db.query(`SELECT ${summary},error_report_csv AS "errorReportCsv" FROM ${table} WHERE tenant_id=$1 AND member_id=$2 AND id=$3`, [
            ctx.actor.tenantId,
            ctx.actor.memberId,
            id(req.params.id),
          ])
        ).rows[0];
        if (!row) throw new WorkError('NOT_FOUND', 'Operation unavailable.');
        requireAccess(p, row.kind, false);
        return row;
      });
    });
    scoped.get<{ Querystring: { family: string } }>('/v1/staff-operations', async (req) => {
      const ctx = await session(req),
        family = req.query.family;
      if (family !== 'billing' && family !== 'dispatch')
        throw new WorkError('INVALID_INPUT', 'Choose an operation family.');
      return withStaffContext(ctx, false, async (db, p) => {
        const kinds = family === 'dispatch' ? ['schedule-bulk'] : ['invoice-import', 'invoice-revert'];
        requireAccess(p, family === 'dispatch' ? 'schedule-bulk' : 'invoice-import', false);
        return (
          await db.query(
            `SELECT ${summary} FROM ${table} WHERE tenant_id=$1 AND member_id=$2 AND kind=ANY($3)
          ORDER BY (state IN ('queued','running')) DESC,created_at DESC,id LIMIT 25`,
            [ctx.actor.tenantId, ctx.actor.memberId, kinds]
          )
        ).rows;
      });
    });
  });
}
