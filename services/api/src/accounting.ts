import {confirmInstantPricing,reserveInstantPayout,submitReservedPayout,payoutWorkspace} from '../../../packages/domains/src/payment-payouts.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { GraphQLError } from 'graphql';
import type { Pool, PoolClient } from 'pg';
import { BookError } from '../../../packages/connectors/src/accounting.ts';
import { StripeSettlements, SettlementError } from '../../../packages/connectors/src/settlements.ts';
import type { TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import * as a from '../../../packages/domains/src/accounting-access.ts';
import * as s from '../../../packages/domains/src/accounting-sync.ts';
import * as f from '../../../packages/domains/src/processor-settlement.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
export const accountingSchema = `
 input InstantPayoutPricing{commandId:ID!,acknowledge:Boolean!}
 input InstantPayoutInput{commandId:ID!,amountMinor:String!,currency:String!,destination:String!}
 extend type Query{payoutWorkspace:Answers!}
 extend type Mutation{confirmInstantPricing(input:InstantPayoutPricing!):Boolean!,requestInstantPayout(input:InstantPayoutInput!):Answers!}
 input AccountingFinishInput {state:String!,code:String!,accountRef:String,syncOn:String,syncDirection:String}
 input BookAccountInput {name:String!,reference:String!}
 input ConfigureBooksInput {connectionId:ID!,syncOn:String,syncDirection:String,accounts:[BookAccountInput!],payrollEnabled:Boolean}
 input DismissAccountingTaxWarningInput {mappingId:ID!,warningVersion:String!}
 input SimBookInput {connectionId:ID!,kind:String!,externalId:String!,name:String!,priceMinor:String,validationError:String,email:String,invoiceRef:String,amountMinor:String,currency:String,day:String}
 input SimDisputeMovement {ref:String!,amount:String!,fee:String!,day:String!}
 input SimSettlementInput {kind:String!,commandId:ID!,orderId:ID,paymentId:ID,amountMinor:String,day:String!,paymentIds:[ID!],refundIds:[ID!],disputeState:String,disputeId:ID,disputeMovements:[SimDisputeMovement!]}
 input ProcessorDepositInput {commandId:ID!,clientId:ID!,quoteId:ID,amountMinor:String!,currency:String!}
 input RefreshDisputeInput{commandId:ID!,disputeId:ID!}
 input DisputeEvidenceInput{commandId:ID!,disputeId:ID!,description:String!,customerName:String,serviceDate:String}
 input RefundRequestInput {commandId:ID!,paymentId:ID!,principalMinor:String!,tipMinor:String!,allocationId:ID,creditId:ID}
 extend type Query{accountingWorkspace:Answers!,accountingRemoteBook(connectionId:ID!):Answers!,quickBooksReconciliation:Answers!,payoutTimeline:Answers!,paymentReconciliation:Answers!,xeroSyncStatus:Answers!}
 extend type Mutation {
 connectQuickBooks(mode:String!):Answers!,connectXero(mode:String!):Answers!,authorizeAccountingSimulator(state:String!):Answers!,completeAccountingConnection(input:AccountingFinishInput!):Answers!,
 pullAccountingChanges(connectionId:ID!):Answers!,resolveAccountingConflict(conflictId:ID!,resolution:String!):Boolean!,
 dismissAccountingTaxWarning(input:DismissAccountingTaxWarningInput!):Boolean!,
 migrateLegacyQuickBooks(connectionId:ID!):Boolean!,configureAccounting(input:ConfigureBooksInput!):Boolean!,disconnectAccounting(connectionId:ID!):Boolean!,importQuickBooksDirectory(connectionId:ID!):Answers!,
 resolveAccountingDuplicate(candidateId:ID!,localId:ID):ID!,backfillQuickBooks(connectionId:ID!,from:String!):Int!,syncAccountingRecord(itemId:ID!):Boolean!,
 changeSimulatorAccountingRecord(input:SimBookInput!):Boolean!,prepareProcessorDeposit(input:ProcessorDepositInput!):Answers!,
 refreshProcessorDispute(input:RefreshDisputeInput!):Boolean!,submitDisputeEvidence(input:DisputeEvidenceInput!):Boolean!,requestRefund(input:RefundRequestInput!):Answers!,refundInvoiceAllocation(input:RefundRequestInput!):Answers!,simulateProcessorSettlement(input:SimSettlementInput!):Answers!
 }`;
function tx<T>(c: ApiContext, write: boolean, fn: (db: PoolClient, p: TrustedPolicyContext) => Promise<T>) {
  return withStaffContext(c, write, (db, p) => fn(db, { ...p, transaction: db })).catch((e) => {
    if (e instanceof a.AccountingError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    if (e instanceof BookError || e instanceof SettlementError)
      throw new GraphQLError(e.message, { extensions: { code: 'UNAVAILABLE' } });
    throw e;
  });
}
function input<I, T>(fn: (db: PoolClient, p: TrustedPolicyContext, i: I) => Promise<T>) {
  return (_: unknown, { input }: { input: I }, c: ApiContext) => tx(c, true, (db, p) => fn(db, p, input));
}
function refundMutation(requireAllocation: boolean) {
  return (_:unknown, {input}:{input:f.RefundInput}, c:ApiContext) => {
    if (requireAllocation && !input.allocationId) throw new GraphQLError('Select an invoice allocation.',{extensions:{code:'INVALID_INPUT'}});
    return f.requestProcessorRefund((mode,work) => tx(c,mode,work),input);
  };
}
export const accountingResolvers = {
  Query: {
    payoutWorkspace:(_:unknown,_v:unknown,c:ApiContext)=>tx(c,false,payoutWorkspace),
    accountingWorkspace: (_: unknown, _v: unknown, c: ApiContext) => tx(c, false, s.accountingDashboard),
    xeroSyncStatus: (_: unknown, _v: unknown, c: ApiContext) =>
      tx(c, false, (db, p) => s.providerStatus(db, p, 'xero')),
    accountingRemoteBook: (_: unknown, { connectionId }: { connectionId: string }, c: ApiContext) =>
      tx(c, false, (db, p) => s.remoteObjects(db, p, connectionId)),
    paymentReconciliation: (_: unknown, _v: unknown, c: ApiContext) => tx(c, false, f.reconciliation),
    payoutTimeline: (_: unknown, _v: unknown, c: ApiContext) =>
      tx(c, false, async (db, p) => f.payoutHistory(db, p)),
    quickBooksReconciliation: (_: unknown, _v: unknown, c: ApiContext) =>
      tx(c, false, async (db, p) => ({
        processor: await f.reconciliation(db, p),
        sync: await s.providerStatus(db, p, 'qbo'),
      })),
  },
  Mutation: {
    confirmInstantPricing:input(confirmInstantPricing),
    requestInstantPayout:async(_:unknown,args:{input:Parameters<typeof reserveInstantPayout>[2]},c:ApiContext)=>{
      const order=await tx(c,true,(db,p)=>reserveInstantPayout(db,p,args.input));
      if(order.state!=='queued')return order;
      return tx(c,true,(db,p)=>submitReservedPayout(db,p,order.id));
    },
    connectQuickBooks: (_: unknown, { mode }: { mode: 'simulator' | 'production' }, c: ApiContext) =>
      tx(c, true, (db, p) => a.beginConnect(db, p, 'qbo', mode)),
    connectXero: (_: unknown, { mode }: { mode: 'simulator' | 'production' }, c: ApiContext) =>
      tx(c, true, (db, p) => a.beginConnect(db, p, 'xero', mode)),
    authorizeAccountingSimulator: (_: unknown, { state }: { state: string }, c: ApiContext) =>
      tx(c, true, (db, p) => a.simConsent(db, p, state)),
    completeAccountingConnection: (_:unknown, {input}:{input:Parameters<typeof a.finishConnect>[1]}, c:ApiContext) =>
      a.finishConnect(work => tx(c,true,work),input).catch(providerError),
    migrateLegacyQuickBooks: (_: unknown, { connectionId }: { connectionId: string }, c: ApiContext) =>
      tx(c, true, (db, p) => s.migrateLegacyQuickBooks(db, p, connectionId)),
    pullAccountingChanges:(_:unknown,{connectionId}:{connectionId:string},c:ApiContext)=>
      s.pullAccountingChanges(c.appPool,work => tx(c,true,work),connectionId).catch(providerError),
    resolveAccountingConflict:(_:unknown,i:Parameters<typeof s.resolveAccountingConflict>[2],c:ApiContext)=>tx(c,true,(db,p)=>s.resolveAccountingConflict(db,p,i)),
    configureAccounting: input(s.configureBooks),
    dismissAccountingTaxWarning: input(s.dismissAccountingTaxWarning),
    disconnectAccounting: (_: unknown, { connectionId }: { connectionId: string }, c: ApiContext) =>
      tx(c, true, async (db, p) => {
        a.workspace(p, true);
        const conn = await a.getConn(db, p.account.id, connectionId);
        await db.query('UPDATE accounting_connections SET active=false WHERE tenant_id=$1 AND id=$2', [
          conn.tenant,
          conn.id,
        ]);
        return true;
      }),
    importQuickBooksDirectory: (_: unknown, { connectionId }: { connectionId: string }, c: ApiContext) =>
      s.importDirectory(c.appPool,work => tx(c,true,work),connectionId).catch(providerError),
    resolveAccountingDuplicate: (_: unknown, i: { candidateId: string; localId?: string }, c: ApiContext) =>
      tx(c, true, (db, p) => s.resolveImport(db, p, i)),
    backfillQuickBooks: (_: unknown, i: { connectionId: string; from: string }, c: ApiContext) =>
      tx(c, true, (db, p) => s.backfill(db, p, i.connectionId, i.from)),
    syncAccountingRecord: (_: unknown, { itemId }: { itemId: string }, c: ApiContext) =>
      tx(c, true, (db, p) => s.retrySync(db, p, itemId)),
    changeSimulatorAccountingRecord: input(s.simExternal),
    prepareProcessorDeposit: input(f.depositOrder),
    refreshProcessorDispute: input(f.refreshProcessorDispute),
    submitDisputeEvidence: input(f.submitDisputeEvidence),
    requestRefund: refundMutation(false),
    refundInvoiceAllocation: refundMutation(true),
    simulateProcessorSettlement: input(f.simulatorEvent),
  },
};
function providerError(error: unknown): never {
  if (error instanceof BookError) throw new GraphQLError(error.message, {extensions:{code:'UNAVAILABLE'}});
  throw error;
}
function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
async function ingress<T>(pool: Pool, t: string, fn: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [a.uuid(t)]);
    const r = await fn(db);
    await db.query('COMMIT');
    return r;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export function registerAccounting(app: FastifyInstance, pool: Pool) {
  app.register(async (router) => {
    router.removeContentTypeParser('application/json');
    router.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: 1000000 },
      (_req, b, done) => done(null, b),
    );
    router.post<{ Params: { tenant: string; gateway: string }; Body: Buffer }>(
      '/v1/settlements/:tenant/:gateway/webhook',
      async (req, reply) => {
        try {
          const {g,body,local} = await ingress(pool, req.params.tenant, async (db) => {
            const g = await f.getGateway(db, req.params.tenant, req.params.gateway),
              local = g.credentialRef.startsWith('simulator:');
            const secret =
              local && process.env.NODE_ENV !== 'production'
                ? g.key
                : process.env.FSM_PROCESSOR_SETTLEMENT_WEBHOOK_SECRET;
            const tokens = String(
                req.headers[local ? 'x-fsm-settlement-signature' : 'stripe-signature'] ?? '',
              ).split(','),
              ts = tokens.find((v) => v.startsWith('t='))?.slice(2) ?? '';
            if (
              !secret ||
              !/^\d+$/.test(ts) ||
              Math.abs(Date.now() / 1000 - Number(ts)) > 300 ||
              !tokens
                .filter((x) => x.startsWith('v1='))
                .some((x) =>
                  equal(
                    x.slice(3),
                    createHmac('sha256', secret)
                      .update(ts + '.')
                      .update(req.body)
                      .digest('hex'),
                  ),
                )
            )
              a.fail('FORBIDDEN', 'Settlement signature unavailable.');
            const body = JSON.parse(req.body.toString());
            if (
              typeof body.id !== 'string' ||
              typeof body.data?.object?.id !== 'string' ||
              body.account !== g.merchantRef
            )
              a.fail('INVALID_INPUT', 'Invalid settlement event.');
            return {g,body,local};
          });
          const facts = local ? undefined : await new StripeSettlements().facts(null,g,body);
          const ok = await ingress(pool,req.params.tenant,db => f.processFacts(db,g,body,facts));
          return reply.send({ received: true, applied: ok });
        } catch (e) {
          if (e instanceof a.AccountingError)
            return reply
              .code(e.code === 'FORBIDDEN' ? 403 : e.code === 'CONFLICT' ? 409 : 400)
              .send({ error: e.message });
          if (e instanceof SettlementError) return reply.code(422).send({ error: e.message });
          if (e instanceof SyntaxError) return reply.code(400).send({ error: 'Malformed event.' });
          throw e;
        }
      },
    );
    router.post<{ Params: { tenant: string; connection: string }; Body: Buffer }>(
      '/v1/accounting/:tenant/:connection/webhook',
      async (req, reply) => {
        try {
          const r = await ingress(pool, req.params.tenant, async (db) => {
            const c = await a.getConn(db, req.params.tenant, req.params.connection),
              sim = c.credential === 'simulator:books',
              key =
                sim && process.env.NODE_ENV !== 'production'
                  ? (
                      await db.query(
                        'SELECT callback_key FROM accounting_connections WHERE tenant_id=$1 AND id=$2',
                        [c.tenant, c.id],
                      )
                    ).rows[0].callback_key
                  : process.env[c.provider === 'qbo' ? 'FSM_QBO_WEBHOOK_VERIFIER' : 'FSM_XERO_WEBHOOK_KEY'];
            const header = String(
              req.headers[
                sim ? 'x-fsm-books-signature' : c.provider === 'qbo' ? 'intuit-signature' : 'x-xero-signature'
              ] ?? '',
            );
            if (!key || !equal(header, createHmac('sha256', key).update(req.body).digest('base64')))
              a.fail('FORBIDDEN', 'Invalid book callback signature.');
            const data = JSON.parse(req.body.toString());
            if (sim) {
              if (typeof data.eventId !== 'string' || typeof data.sequence !== 'string')
                a.fail('INVALID_INPUT', 'Invalid accounting acknowledgment.');
              return s.syncCallback(db, c, data.eventId, data.itemId, data.sequence);
            }
            const events = c.provider === 'qbo' ? data.eventNotifications : data.events;
            if (!Array.isArray(events)) a.fail('INVALID_INPUT', 'Invalid provider notification.');
            for (const e of events) {
              if ((c.provider === 'qbo' ? e.realmId : e.tenantId) !== c.account) continue;
              await db.query(
                "INSERT INTO accounting_callbacks(tenant_id,connection_id,event_ref,event_kind,applied) VALUES($1,$2,$3,'remote_change',false) ON CONFLICT DO NOTHING",
                [c.tenant, c.id, a.digest(JSON.stringify(e)).toString('hex')],
              );
            }
            return false;
          });
          return reply.send({ received: true, applied: r });
        } catch (e) {
          if (e instanceof a.AccountingError)
            return reply.code(e.code === 'FORBIDDEN' ? 401 : 400).send({ error: e.message });
          if (e instanceof SyntaxError) return reply.code(400).send({ error: 'Malformed event.' });
          throw e;
        }
      },
    );
  });
}
