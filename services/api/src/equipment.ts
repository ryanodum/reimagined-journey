import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import * as equipment from '../../../packages/domains/src/equipment.ts';
import type { JobContext } from '../../../packages/domains/src/jobs-access.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
const fields =
  'propertyId:ID!,catalogItemId:ID,manufacturer:String,equipmentType:String,notes:String,installedOn:String,warrantyExpiresOn:String';
export const equipmentSchema = `
  type EquipmentPhoto {id:ID!,mediaAssetId:ID!,name:String!,originKey:String,caption:String}
  type EquipmentServiceEntry {id:ID!,eventKind:String!,description:String!,performedOn:String!,nextServiceOn:String,jobId:ID,visitId:ID}
  type PropertyEquipment {id:ID!,${fields},model:String!,serialNumber:String,updatedAt:String!,retiredOn:String,photos:[EquipmentPhoto!]!,history:[EquipmentServiceEntry!]!}
  type SavedPropertyEquipment {id:ID!,${fields},model:String!,serialNumber:String,updatedAt:String!,retiredOn:String}
  type EquipmentPhotoResult {id:ID!}
  input CreatePropertyEquipmentInput {requestId:ID!,${fields},model:String!,serialNumber:String}
  input UpdatePropertyEquipmentInput {requestId:ID!,equipmentId:ID!,${fields},model:String,serialNumber:String}
  input RetirePropertyEquipmentInput {requestId:ID!,propertyId:ID!,equipmentId:ID!,retiredOn:String!}
  input AttachEquipmentPhotoInput {requestId:ID!,propertyId:ID!,equipmentId:ID!,mediaAssetId:ID!,originKey:String,caption:String}
  input RemoveEquipmentPhotoInput {requestId:ID!,propertyId:ID!,equipmentId:ID!,photoId:ID!}
  type ExpiringWarranty {id:ID!,model:String!,clientId:ID!,propertyId:ID!,clientName:String!,address:String!,warrantyExpiresOn:String!}
  extend type Query { listExpiringEquipmentWarranties(beforeDate:String!):[ExpiringWarranty!]!, propertyEquipmentEditable(propertyId:ID!):Boolean!, listPropertyEquipment(propertyId:ID!,includeRetired:Boolean,warrantyExpiringBefore:String):[PropertyEquipment!]! }
  extend type Mutation {
    createPropertyEquipment(input:CreatePropertyEquipmentInput!):SavedPropertyEquipment!
    updatePropertyEquipment(input:UpdatePropertyEquipmentInput!):SavedPropertyEquipment!
    retirePropertyEquipment(input:RetirePropertyEquipmentInput!):SavedPropertyEquipment!
    attachEquipmentPhoto(input:AttachEquipmentPhotoInput!):EquipmentPhotoResult!
    removeEquipmentPhoto(input:RemoveEquipmentPhotoInput!):EquipmentPhotoResult!
  }
`;
async function run<R>(
  ctx: ApiContext,
  write: boolean,
  apply: (db: PoolClient, context: JobContext) => Promise<R>,
) {
  try {
    return await withStaffContext(ctx, write, (db, policy) => apply(db, { actor: ctx.actor, policy }));
  } catch (e) {
    if (e instanceof CrmError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
function mutation<I, R>(apply: (db: PoolClient, context: JobContext, input: I) => Promise<R>) {
  return (_: unknown, { input }: { input: I }, ctx: ApiContext) =>
    run(ctx, true, (db, context) => apply(db, context, input));
}
export const equipmentResolvers = {
  Query: {
    listExpiringEquipmentWarranties: (_: unknown, { beforeDate }: { beforeDate: string }, c: ApiContext) =>
      run(c, false, (db, ctx) => equipment.listExpiringEquipmentWarranties(db, ctx, beforeDate)),
    propertyEquipmentEditable: (_: unknown, { propertyId }: { propertyId: string }, ctx: ApiContext) =>
      run(ctx, false, async (db, context) => {
        // A read may project an edit hint. The command reloads authorization under the tenant lock.
        const policy = {
          ...context.policy,
          evidence: {
            ...context.policy.evidence,
            transition: { expected: propertyId, current: propertyId, permitted: true },
          },
        };
        try {
          await equipment.requireEquipmentAccess(db, { ...context, policy }, propertyId, true);
          return true;
        } catch (error) {
          if (error instanceof CrmError && ['FORBIDDEN', 'NOT_FOUND'].includes(error.code)) return false;
          throw error;
        }
      }),
    listPropertyEquipment: (
      _: unknown,
      args: Parameters<typeof equipment.listPropertyEquipment>[2],
      ctx: ApiContext,
    ) => run(ctx, false, (db, context) => equipment.listPropertyEquipment(db, context, args)),
  },
  Mutation: {
    createPropertyEquipment: mutation(equipment.createPropertyEquipment),
    updatePropertyEquipment: mutation(equipment.updatePropertyEquipment),
    retirePropertyEquipment: mutation(equipment.retirePropertyEquipment),
    attachEquipmentPhoto: mutation(equipment.attachEquipmentPhoto),
    removeEquipmentPhoto: mutation(equipment.removeEquipmentPhoto),
  },
};
