import { grantedScope } from '../../../packages/policy/src/facts.ts';
import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import { authorize } from '../../../packages/policy/src/index.ts';
import type { Target, TrustedPolicyContext } from '../../../packages/policy/src/types.ts';
import type { IdentityPrincipal } from '../../../packages/domains/src/identity.ts';
import { clientPolicyTarget, CrmError } from '../../../packages/domains/src/crm.ts';
import {
  clientTimeline,
  clientFinancialContext,
  mergeClients,
  mergeProperties,
  type HistoryInput,
} from '../../../packages/domains/src/crm-transfer.ts';
import { ClientFileTooLarge } from '../../../packages/domains/src/crm-file-formats.ts';
import { importClients, exportClients } from '../../../packages/domains/src/crm-files.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';

export const crmTransferSchema = `
  type CrmMergeResult {
    mergeId:ID!,primaryId:ID!,secondaryId:ID!,contactsCopied:Int!,propertiesCopied:Int!,
    disabledPaymentMethods:Int!,revokedBankAuthorizations:Int!,pausedAutopayInstructions:Int!
  }
  input MergeClientsInput {
    requestId:ID!,primaryClientId:ID!,secondaryClientId:ID!,expectedPrimaryRevision:Int!,expectedSecondaryRevision:Int!
  }
  input MergePropertiesInput {
    requestId:ID!,clientId:ID!,primaryPropertyId:ID!,secondaryPropertyId:ID!,expectedPrimaryRevision:Int!,expectedSecondaryRevision:Int!
  }
  input CrmColumnMapping {header:String!,field:String!}
  input ImportClientsInput {requestId:ID!,format:String!,contentBase64:String!,mapping:[CrmColumnMapping!],sourceFormat:String,skipInvalid:Boolean}
  input ExportClientsInput {requestId:ID!,format:String!,tag:String}
  type CsvImportIssue {rowNumber:Int!,field:String!,error:String!,rawRow:[String!]!}
  type CrmImportResult {transferId:ID!,clientCount:Int!,createdCount:Int!,updatedCount:Int!,skippedCount:Int,errors:[CsvImportIssue!],errorReportCsv:String}
  type CrmExportFile {name:String!,contentBase64:String!}
  type CrmExportResult {transferId:ID!,clientCount:Int!,files:[CrmExportFile!]!}
  type CustomerCurrencyBalance { currency:String!,balanceMinor:String! }
  type MaskedClientMethod { type:String!,brand:String,lastFour:String,isDefault:Boolean! }
  type ClientFinancialContext { balances:[CustomerCurrencyBalance!],methods:[MaskedClientMethod!] }
  type CrmHistoryRow { id:ID!,kind:String!,label:String!,state:String!,occurredAt:String,sourceClientId:ID! }
  extend type Query {
    clientFinancialContext(clientId:ID!):ClientFinancialContext!
    clientTimeline(clientId:ID!,limit:Int,offset:Int):[CrmHistoryRow!]!
    clientCommunications(clientId:ID!,limit:Int,offset:Int):[CrmHistoryRow!]!
  }
  extend type Mutation {
    mergeClients(input:MergeClientsInput!):CrmMergeResult!
    mergeProperties(input:MergePropertiesInput!):CrmMergeResult!
    importClients(input:ImportClientsInput!):CrmImportResult!
    exportClients(input:ExportClientsInput!):CrmExportResult!
  }
`;

type Feature = 'OPS009' | 'OPS015' | 'OPS016' | 'OPS017';
const inputs = {
  OPS009: [
    'requestId',
    'clientId',
    'primaryPropertyId',
    'secondaryPropertyId',
    'expectedPrimaryRevision',
    'expectedSecondaryRevision',
  ],
  OPS015: [
    'requestId',
    'primaryClientId',
    'secondaryClientId',
    'expectedPrimaryRevision',
    'expectedSecondaryRevision',
  ],
  OPS016: ['requestId', 'format', 'contentBase64', 'mapping', 'sourceFormat','skipInvalid'],
  OPS017: ['requestId', 'format', 'tag'],
};
const identifier = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function validUuid(input: unknown): string {
  if (typeof input !== 'string' || !identifier.test(input))
    throw new CrmError('INVALID_INPUT', 'Expected a UUID.');
  return input.toLowerCase();
}

async function authorizeTransfer<I extends { requestId: string }>(
  db: PoolClient,
  actor: IdentityPrincipal,
  initial: TrustedPolicyContext,
  feature: Feature,
  input: I,
) {
  validUuid(input.requestId);
  const tenantId = actor.tenantId;
  const ids = input as I & { primaryClientId?: string; secondaryClientId?: string; clientId?: string };
  const transaction = {};
  const crews = await db.query<{ crew_id: string }>(
    'SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
    [tenantId, actor.memberId],
  );
  let policy: TrustedPolicyContext = {
    ...initial,
    transaction,
    principal: { ...initial.principal, crewIds: crews.rows.map((row) => row.crew_id) },
  };
  const targets: Target[] = [];
  if (feature === 'OPS009' || feature === 'OPS015') {
    for (const key of feature === 'OPS015' ? [ids.primaryClientId, ids.secondaryClientId] : [ids.clientId]) {
      const id = validUuid(key);
      targets.push({ tenantId, id, ...(await clientPolicyTarget(db, actor, id, feature === 'OPS015')) });
    }
  } else {
    targets.push({ tenantId, id: tenantId });
    if (feature === 'OPS017') {
      const read = authorize(policy, {
        featureId: 'OPS001',
        surface: 'api',
        operation: 'read',
        target: { id: tenantId, tenantId, collection: true },
      });
      if (!read.allowed || read.scope !== 'all')
        throw new CrmError('FORBIDDEN', 'Export requires access to all customers.');
      policy = {
        ...policy,
        evidence: {
          ...policy.evidence,
          exportTicket: {
            targetId: tenantId,
            requesterId: actor.memberId,
            expiresAt: new Date(Date.parse(policy.asOf) + 60_000).toISOString(),
          },
          requiredChecks: [{ kind: 'export', featureId: 'OPS001', targetId: tenantId }],
          nestedChecks: [{ kind: 'export', decision: read }],
        },
      };
    }
  }
  for (const target of targets) {
    const decision = authorize(policy, {
      featureId: feature,
      surface: 'api',
      operation: 'write',
      target: { ...target, allowedInputs: inputs[feature] },
      inputFields: Object.keys(input),
    });
    if (!decision.allowed || ((feature === 'OPS016' || feature === 'OPS017') && decision.scope !== 'all'))
      throw new CrmError('FORBIDDEN', 'This operation is unavailable.');
  }
}
function resolver<I extends { requestId: string }, O>(
  feature: Feature,
  fn: (db: PoolClient, actor: IdentityPrincipal, input: I) => Promise<O>,
) {
  return async (_: unknown, { input }: { input: I }, ctx: ApiContext) => {
    try {
      if (feature==='OPS016') ctx.extendCommandTimeout?.();
      return await withStaffContext(ctx, feature === 'OPS016' ? 'command-intake' : true, async (db, policy) => {
        await authorizeTransfer(db, ctx.actor, policy, feature, input);
        return fn(db, ctx.actor, input);
      });
    } catch (e) {
      if (e instanceof ClientFileTooLarge)
        throw new GraphQLError(e.message, { extensions: { code: 'PAYLOAD_TOO_LARGE', http: { status: 413 } } });
      if (e instanceof CrmError) throw new GraphQLError(e.message, { extensions: { code: e.code, ...("errorReportCsv" in e ? {errorReportCsv:e.errorReportCsv} : {}) } });
      throw e;
    }
  };
}
function history(communications: boolean, finances=false) {
  return async (_: unknown, input: HistoryInput, ctx: ApiContext) => {
    try {
      return await withStaffContext(ctx, false, async (db, policy) => {
        const id = validUuid(input.clientId);
        const target = { id, tenantId: ctx.actor.tenantId, ...(await clientPolicyTarget(db, ctx.actor, id)) };
        const crews = await db.query<{ crew_id: string }>(
          'SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
          [ctx.actor.tenantId, ctx.actor.memberId],
        );
        const decision = authorize(
          { ...policy, principal: { ...policy.principal, crewIds: crews.rows.map((r) => r.crew_id) } },
          { featureId: communications ? 'OPS005' : 'OPS004', operation: 'read', surface: 'api', target },
        );
        if (!decision.allowed) throw new CrmError('FORBIDDEN', 'Customer history is unavailable.');
        return finances ? clientFinancialContext(db,ctx.actor,input) : clientTimeline(db, ctx.actor, input, communications, grantedScope(policy.grants,'invoices','read')==='all');
      });
    } catch (e) {
      if (e instanceof CrmError) throw new GraphQLError(e.message, { extensions: { code: e.code, ...("errorReportCsv" in e ? {errorReportCsv:e.errorReportCsv} : {}) } });
      throw e;
    }
  };
}
export const crmTransferResolvers = {
  Query: { clientFinancialContext:history(false,true), clientTimeline: history(false), clientCommunications: history(true) },
  Mutation: {
    mergeClients: resolver('OPS015', mergeClients),
    mergeProperties: resolver('OPS009', mergeProperties),
    importClients: resolver('OPS016', importClients),
    exportClients: resolver('OPS017', exportClients),
  },
};
