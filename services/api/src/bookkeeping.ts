import { registerBookNoticeCallbacks } from './book-notice-callbacks.ts';
import { Readable } from 'node:stream';
import { GraphQLError } from 'graphql';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { admit } from './budget.ts';
import { requestSource } from './source.ts';
import { WorkError, deny } from '../../../packages/domains/src/workforce-access.ts';
import { BankError } from '../../../packages/connectors/src/book-bank.ts';
import {
  subscriberCase,
  operatorCase,
  operatorCases,
  operatorLogin,
  hashBookToken,
  type BookContext,
} from '../../../packages/domains/src/bookkeeping-access.ts';
import { bookWorkspace, bookExpenseSource } from '../../../packages/domains/src/bookkeeping-workspace.ts';
import {
  createBookLink,
  finishBookLink,
  refreshBookFeed,
  simulateBookFeed,
  disconnectBookFeed,
} from '../../../packages/domains/src/bookkeeping-banks.ts';
import {
  setupBooks,
  categorizeBankTransaction,
  escalateBankTransaction,
  beginBookMonth,
  reconcileBookFeed,
  closeBookMonth,
  answerBookTask,
  resolveBookTask,
  sendBookMessage,
} from '../../../packages/domains/src/bookkeeping-cases.ts';
import { exportBookReport, bookReport, catchup } from '../../../packages/domains/src/bookkeeping-reports.ts';

export const bookSchema = `
 input BookLinkInput{commandId:ID!,mode:String!}
 input BookExchangeInput{commandId:ID!,challengeId:ID!,publicToken:String!,linkSessionId:String!}
 input BookItemInput{commandId:ID!,itemId:ID!}
 input BookSimulationInput{commandId:ID!,itemId:ID!,feedId:ID!,kind:String!,ref:String!,date:String!,memo:String!,amountMinor:String!,category:String}
 input BookAnswerInput{commandId:ID!,taskId:ID!,answer:String!}
 input BookMessageInput{commandId:ID!,body:String!,channel:String}
 input BookPeriodInput{kind:String!,period:String!,anchor:String,from:String,to:String,grouping:String,collapsed:Boolean}
 input BookExportInput{commandId:ID!,report:BookPeriodInput!,format:String!,taxPacket:Boolean}
 input BookCatchupInput{commandId:ID!,action:String!,id:ID,firstMonth:String,months:Int,quoteRef:String}
 extend type Query{bookWorkspace:Answers!,bookReport(input:BookPeriodInput!):Answers!}
 extend type Mutation{createBookLink(input:BookLinkInput!):Answers!,finishBookLink(input:BookExchangeInput!):Answers!,refreshBookFeed(input:BookItemInput!):Answers!,simulateBookFeed(input:BookSimulationInput!):Answers!,disconnectBookFeed(input:BookItemInput!):Answers!,answerBookTask(input:BookAnswerInput!):Answers!,sendBookMessage(input:BookMessageInput!):Answers!,exportBookReport(input:BookExportInput!):Answers!,bookCatchup(input:BookCatchupInput!):Answers!}
`;
function staff<T>(ctx: ApiContext, write: boolean, fn: (db: PoolClient, c: BookContext) => Promise<T>) {
  return withStaffContext(ctx, write, async (db, policy) =>
    fn(db, await subscriberCase(db, ctx.actor, policy))
  ).catch((e) => {
    if (e instanceof WorkError || e instanceof BankError)
      throw new GraphQLError(e.message, {
        extensions: { code: e instanceof WorkError ? e.code : 'BANK_UNAVAILABLE' },
      });
    throw e;
  });
}
function memberCall<I, T>(fn: (db: PoolClient, c: BookContext, i: I) => Promise<T>, write = true) {
  return (_: unknown, a: { input: I }, ctx: ApiContext) => staff(ctx, write, (db, c) => fn(db, c, a.input));
}
export const bookResolvers = {
  Query: {
    bookWorkspace: (_: unknown, __: unknown, ctx: ApiContext) => staff(ctx, false, bookWorkspace),
    bookReport: memberCall(bookReport, false),
  },
  Mutation: {
    createBookLink: memberCall(createBookLink),
    finishBookLink: memberCall(finishBookLink),
    refreshBookFeed: memberCall(refreshBookFeed),
    simulateBookFeed: memberCall(simulateBookFeed),
    disconnectBookFeed: memberCall(disconnectBookFeed),
    answerBookTask: memberCall(answerBookTask),
    sendBookMessage: memberCall(sendBookMessage),
    exportBookReport: memberCall(exportBookReport),
    bookCatchup: memberCall(catchup),
  },
};
const str = { type: 'string', maxLength: 5200 },
  uid = { type: 'string', format: 'uuid' },
  int = { type: 'integer' },
  bool = { type: 'boolean' };
const shape = (p: Record<string, object>, r: string[]) => ({
  type: 'object',
  properties: p,
  required: r,
  additionalProperties: false,
});
const report = shape(
  { kind: str, period: str, anchor: str, from: str, to: str, grouping: str, collapsed: bool },
  ['kind', 'period']
);
function token(q: FastifyRequest) {
  return /^Bearer ([\w-]{43})$/.exec(q.headers.authorization ?? '')?.[1] ?? deny();
}
async function respond<T>(reply: FastifyReply, fn: () => Promise<T>) {
  try {
    reply.header('Cache-Control', 'no-store');
    return await fn();
  } catch (e) {
    if (e instanceof WorkError || e instanceof BankError)
      return reply
        .code(
          e instanceof BankError
            ? 503
            : e.code === 'FORBIDDEN'
              ? 403
              : e.code === 'NOT_FOUND'
                ? 404
                : e.code === 'CONFLICT'
                  ? 409
                  : 400
        )
        .send({ error: { code: e instanceof WorkError ? e.code : 'BANK_UNAVAILABLE', message: e.message } });
    throw e;
  }
}
export function registerBookkeeperRoutes(app: FastifyInstance, pool: Pool, identity: Pool, publicPool = pool) {
  registerBookNoticeCallbacks(app, publicPool);
  const prefix = '/v1/bookkeepers';
  app.post<{ Body: { email: string; password: string } }>(
    prefix + '/login',
    { schema: { body: shape({ email: str, password: str }, ['email', 'password']) } },
    (q, r) =>
      respond(r, async () => {
        const source = await admit(publicPool,'login_source',requestSource(q),1);
        if (!source.allowed) return r.header('retry-after',source.wait_seconds).code(429).send({error:{message:'Too many login attempts.'}});
        const account = await admit(publicPool,'login_account','bookkeeper/'+q.body.email.trim().toLowerCase(),1);
        if (!account.allowed) return r.header('retry-after',account.wait_seconds).code(429).send({ error: { message: 'Too many login attempts.' } });
        return operatorLogin(identity, q.body.email, q.body.password);
      })
  );
  app.post(prefix + '/logout', (q, r) =>
    respond(r, async () => {
      await identity.query(
        'UPDATE fsm.book_sessions SET revoked_at=coalesce(revoked_at,now()) WHERE token_hash=$1',
        [hashBookToken(token(q))]
      );
      return { signedOut: true };
    })
  );
  app.get(prefix + '/cases', (q, r) => respond(r, () => operatorCases(identity, token(q))));
  app.get<{ Params: { caseId: string } }>(prefix + '/cases/:caseId', (q, r) =>
    respond(r, () => operatorCase(pool, token(q), q.params.caseId, bookWorkspace))
  );
  app.get<{ Params: { caseId: string; documentId: string } }>(
    prefix + '/cases/:caseId/expense-documents/:documentId/source',
    (q, r) =>
      respond(r, async () => {
        const bearer = token(q),
          { caseId, documentId } = q.params;
        const doc = await operatorCase(pool, bearer, caseId, (db, c) => bookExpenseSource(db, c, documentId));
        async function* chunks() {
          let size = 0;
          for (let seq = 0; size < doc.size; seq++) {
            const bytes = await operatorCase(pool, bearer, caseId, async (db, c) => {
              const current = await bookExpenseSource(db, c, documentId);
              if (current.id !== doc.id || current.size !== doc.size)
                throw new Error('The expense document changed during the download.');
              return (
                await db.query<{ content: Buffer }>(
                  'SELECT content FROM expense_file_chunks WHERE tenant_id=$1 AND asset_id=$2 AND seq=$3',
                  [c.tenant, doc.id, seq]
                )
              ).rows[0]?.content;
            });
            if (!bytes || !bytes.length || size + bytes.length > doc.size)
              throw Error('Incomplete expense source.');
            size += bytes.length;
            yield bytes;
          }
        }
        return r
          .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(doc.name))
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Length', doc.size)
          .type('application/octet-stream')
          .send(Readable.from(chunks()));
      })
  );
  const action = <I, T>(name: string, fn: (db: PoolClient, c: BookContext, i: I) => Promise<T>, spec: object) =>
    app.post<{ Body: I; Params: { caseId: string } }>(
      prefix + '/cases/:caseId/' + name,
      { schema: { body: spec } },
      (q, r) =>
        respond(r, () => operatorCase(pool, token(q), q.params.caseId, (db, c) => fn(db, c, q.body as I)))
    );
  const cmd = (p: Record<string, object>, r: string[]) => shape({ commandId: uid, ...p }, ['commandId', ...r]);
  action(
    'setup',
    setupBooks,
    cmd(
      {
        accounts: {
          type: 'array',
          maxItems: 100,
          items: shape({ code: str, name: str, kind: str, cashFlow: str }, [
            'code',
            'name',
            'kind',
            'cashFlow',
          ]),
        },
      },
      []
    )
  );
  action(
    'transactions/categorize',
    categorizeBankTransaction,
    cmd(
      {
        transactionId: uid,
        accountId: uid,
        match: shape({ entryId: uid, sequence: int }, ['entryId', 'sequence']),
        amendOn: str,
        removalNote: str,
      },
      ['transactionId', 'accountId']
    )
  );
  action(
    'transactions/escalate',
    escalateBankTransaction,
    cmd({ transactionId: uid, question: str, dueOn: str }, ['transactionId', 'question'])
  );
  action('tasks/resolve', resolveBookTask, cmd({ taskId: uid, reason: str }, ['taskId', 'reason']));
  action('months/open', beginBookMonth, cmd({ month: str }, ['month']));
  action(
    'months/reconcile',
    reconcileBookFeed,
    cmd({ periodId: uid, feedId: uid, statementMinor: str }, ['periodId', 'feedId', 'statementMinor'])
  );
  action('months/close', closeBookMonth, cmd({ periodId: uid }, ['periodId']));
  action('messages', sendBookMessage, cmd({ body: str, channel: str }, ['body']));
  action('reports/view', bookReport, report);
  action(
    'reports/export',
    exportBookReport,
    cmd({ report, format: str, taxPacket: bool }, ['report', 'format'])
  );
  action(
    'catch-up',
    catchup,
    cmd({ action: str, id: uid, firstMonth: str, months: int, quoteRef: str }, ['action'])
  );
}
