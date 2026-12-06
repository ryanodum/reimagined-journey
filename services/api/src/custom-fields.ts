import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import type { IdentityPrincipal } from '../../../packages/domains/src/identity.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import {
  definitions,
  customFieldAccess,
  defineCustomField,
  recordCustomFields,
  setCustomFieldValue,
  transferCustomFields,
  type EntityKind,
  type RecordKey,
} from '../../../packages/domains/src/custom-fields.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
export const customFieldSchema = `
  enum FieldEntityKind { client property quote job invoice member }
  enum CustomValueType { text numeric area date dropdown boolean }
  type CustomFieldDefinition {
    id:ID! name:String! entityKind:FieldEntityKind! fieldType:CustomValueType! options:[String!]
    transferable:Boolean! clientVisible:Boolean! reportVisible:Boolean! revision:Int!
  }
  type RecordCustomField {
    definitionId:ID! name:String! fieldType:CustomValueType! options:[String!] value:String unit:String
    inherited:Boolean! revision:Int! clientVisible:Boolean! reportVisible:Boolean!
  }
  input DefineCustomFieldInput {
    id:ID requestId:ID! expectedRevision:Int! entityKind:FieldEntityKind! name:String! fieldType:CustomValueType!
    options:[String!] transferable:Boolean! clientVisible:Boolean! reportVisible:Boolean!
  }
  input SetCustomFieldValueInput {
    requestId:ID! definitionId:ID! expectedRevision:Int! entityKind:FieldEntityKind! entityId:ID!
    text:String decimal:String date:String boolean:Boolean unit:String
  }
  input TransferCustomFieldsInput {requestId:ID! entityKind:FieldEntityKind! entityId:ID!}
  type CustomFieldAccess {editable:Boolean!,canTransfer:Boolean!}
  type SavedCustomValue {id:ID! revision:Int!}
  type TransferredCustomValues {copied:Int!}
  extend type Query {
    customFieldAccess(entityKind:FieldEntityKind!,entityId:ID!):CustomFieldAccess!
    customFieldDefinitions(entityKind:FieldEntityKind!):[CustomFieldDefinition!]!
    recordCustomFields(entityKind:FieldEntityKind!,entityId:ID!,report:Boolean=false):[RecordCustomField!]!
  }
  extend type Mutation {
    defineCustomField(input:DefineCustomFieldInput!):CustomFieldDefinition!
    setCustomFieldValue(input:SetCustomFieldValueInput!):SavedCustomValue!
    transferCustomFields(input:TransferCustomFieldsInput!):TransferredCustomValues!
  }
`;
type Bound = { actor: IdentityPrincipal; policy: TrustedPolicyContext };
async function run<T>(ctx: ApiContext, write: boolean, apply: (db: PoolClient, bound: Bound) => Promise<T>) {
  try {
    return await withStaffContext(ctx, write, (db, policy) => apply(db, { actor: ctx.actor, policy }));
  } catch (error) {
    if (error instanceof CrmError)
      throw new GraphQLError(error.message, { extensions: { code: error.code } });
    throw error;
  }
}
function mutation<I, O>(apply: (db: PoolClient, bound: Bound, input: I) => Promise<O>) {
  return (_: unknown, { input }: { input: I }, ctx: ApiContext) =>
    run(ctx, true, (db, bound) => apply(db, bound, input));
}
export const customFieldResolvers = {
  Query: {
    customFieldAccess: (_: unknown, key: RecordKey, ctx: ApiContext) =>
      run(ctx, false, (db, bound) => customFieldAccess(db, bound, key)),
    customFieldDefinitions: (_: unknown, { entityKind }: { entityKind: EntityKind }, ctx: ApiContext) =>
      run(ctx, false, (db, bound) => definitions(db, bound, entityKind)),
    recordCustomFields: (_: unknown, key: RecordKey & { report?: boolean }, ctx: ApiContext) =>
      run(ctx, false, (db, bound) => recordCustomFields(db, bound, key, key.report)),
  },
  Mutation: {
    defineCustomField: mutation(defineCustomField),
    setCustomFieldValue: mutation(setCustomFieldValue),
    transferCustomFields: mutation(transferCustomFields),
  },
};
