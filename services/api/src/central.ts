import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { GraphQLError } from 'graphql';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { WorkError } from '../../../packages/domains/src/workforce-access.ts';
import { switchLocationSession } from '../../../packages/domains/src/identity.ts';
import {
  headOffice,
  inviteUnit,
  acceptUnit,
  changeCentralAccess,
  centralFinancials,
  assignRoyalty,
  royaltyStatement,
  linkedAccounts,
  type CentralContext,
} from '../../../packages/domains/src/central.ts';
import { requestDataExport, readExportPart, csv } from '../../../packages/domains/src/portability.ts';
export const centralSchema = `
 type OperatingUnit {id:ID!,locationId:ID!,name:String!,state:String!}
 type HeadOffice {tenantId:ID!,canManage:Boolean!,canViewFinances:Boolean!,locations:[OperatingUnit!]!}
 type CentralResult {id:ID!,state:String!}
 type CentralAccount {id:ID!,name:String!,role:String!}
 type SwitchedSession {tenantId:ID!,accessToken:String!,expiresAt:String!}
 type UnitMeasure {currency:String!,basis:String!,pretaxMinor:String!,taxMinor:String!,count:Int!}
 type UnitFinancial {unitId:ID!,name:String!,totals:[UnitMeasure!]!}
 type RoyaltyAmount {name:String!,basis:String!,sourceKey:String!,basisMinor:String!,royaltyMinor:String!}
 type RoyaltyStatement {id:ID!,unitId:ID!,currency:String!,royaltyMinor:String!,lines:[RoyaltyAmount!]!}
 type PortableExport {id:ID!,digest:String!,filename:String!}
 type CentralCsv {filename:String!,contentBase64:String!}
 input InviteUnitInput {commandId:ID!,locationId:ID!,email:String!,name:String!}
 input AcceptUnitInput {headId:ID!,unitId:ID!,token:String!}
 input CentralMemberInput {commandId:ID!,memberId:ID!,unitIds:[ID!]!,canManage:Boolean!,canViewFinances:Boolean!,active:Boolean!}
 input FinancialScopeInput {unitIds:[ID!],from:String!,until:String!}
 input RoyaltyRuleInput {commandId:ID!,unitIds:[ID!]!,name:String!,basis:String!,rateBps:Int!,effectiveFrom:String!,effectiveUntil:String}
 input RoyaltyStatementInput {commandId:ID!,unitId:ID!,from:String!,until:String!,currency:String!}
 input DataExportInput {commandId:ID!}
 extend type Query {headOfficeWorkspace:HeadOffice!,centralFinancialOverview(input:FinancialScopeInput!):[UnitFinancial!]!,linkedBusinessAccounts:[CentralAccount!]!}
 extend type Mutation {inviteOperatingUnit(input:InviteUnitInput!):CentralResult!,acceptOperatingUnit(input:AcceptUnitInput!):CentralResult!,changeCentralMemberAccess(input:CentralMemberInput!):CentralResult!,assignRoyaltyRule(input:RoyaltyRuleInput!):CentralResult!,calculateRoyaltyStatement(input:RoyaltyStatementInput!):RoyaltyStatement!,switchBusinessAccount(tenantId:ID!):SwitchedSession!,requestDataExport(input:DataExportInput!):PortableExport!,exportLinkedAccounts(input:FinancialScopeInput!):CentralCsv!}
`;
function scope<T>(c: ApiContext, write: boolean, f: (db: PoolClient, c: CentralContext) => Promise<T>) {
  return withStaffContext(c, write, (db, p) =>
    f(db, { actor: c.actor, policy: { ...p, transaction: db } }),
  ).catch((e) => {
    if (e instanceof WorkError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  });
}
function input<I, O>(fn: (db: PoolClient, c: CentralContext, i: I) => Promise<O>, write = true) {
  return (_: unknown, { input }: { input: I }, c: ApiContext) => scope(c, write, (db, b) => fn(db, b, input));
}
export function centralResolvers(identityPool: Pool) {
  return {
    Query: {
      headOfficeWorkspace: (_: unknown, _a: unknown, c: ApiContext) => scope(c, true, headOffice),
      centralFinancialOverview: input(centralFinancials, false),
      linkedBusinessAccounts: (_: unknown, _a: unknown, c: ApiContext) => scope(c, false, linkedAccounts),
    },
    Mutation: {
      inviteOperatingUnit: input(inviteUnit),
      acceptOperatingUnit: input(acceptUnit),
      changeCentralMemberAccess: input(changeCentralAccess),
      assignRoyaltyRule: input(assignRoyalty),
      calculateRoyaltyStatement: input(royaltyStatement),
      requestDataExport: input(requestDataExport),
      switchBusinessAccount: async (_: unknown, { tenantId }: { tenantId: string }, c: ApiContext) => {
        const allowed = await scope(c, false, linkedAccounts);
        if (!allowed.some((r) => r.id === tenantId))
          throw new GraphQLError('Location unavailable.', { extensions: { code: 'FORBIDDEN' } });
        return switchLocationSession(identityPool, c.actor, tenantId);
      },
      exportLinkedAccounts: input(async (db, c, i: Parameters<typeof centralFinancials>[2]) => {
        const data = await centralFinancials(db, c, i, 'FR-03');
        const rows = data.flatMap((u) =>
          u.totals.map((m) => ({ locationId: u.unitId, location: u.name, ...m })),
        );
        return {
          filename: 'location-financials.csv',
          contentBase64: csv(
            ['locationId', 'location', 'basis', 'count', 'currency', 'pretaxMinor', 'taxMinor'],
            rows,
          ).toString('base64'),
        };
      }),
    },
  };
}
export function registerCentralRoutes(
  app: FastifyInstance,
  session: (req: FastifyRequest) => Promise<ApiContext>,
) {
  app.get<{ Params: { id: string } }>('/v1/exports/:id', async (req, reply) => {
    const c = await session(req),
      key = req.params.id;
    const get = (n: number) => scope(c, false, (db, b) => readExportPart(db, b, key, n));
    let first: Buffer | null;
    try {
      first = await get(0);
    } catch (e) {
      const code = (e as GraphQLError).extensions?.code;
      return reply
        .code(code === 'FORBIDDEN' ? 403 : code === 'NOT_FOUND' ? 404 : 400)
        .send({ error: { code: code ?? 'INVALID_INPUT' } });
    }
    if (!first) return reply.code(404).send();
    async function* download() {
      yield first!;
      for (let n = 1; ; n++) {
        const chunk = await get(n);
        if (!chunk) return;
        yield chunk;
      }
    }
    return reply
      .type('application/zip')
      .header('cache-control', 'private, no-store')
      .header('content-disposition', 'attachment; filename="fieldwork-export.zip"')
      .send(Readable.from(download()));
  });
}
