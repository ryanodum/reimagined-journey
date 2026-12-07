import { staffOperation } from './change-orders.ts';
import * as w from '../../../packages/domains/src/service-waivers.ts';

export const serviceWaiverSchema = `
 input WaiverWorkspaceInput {jobId:ID}
 input WaiverTemplateInput {commandId:ID!,id:ID,name:String!,body:String!,requireSignature:Boolean!,active:Boolean!}
 input SendWaiverInput {commandId:ID!,jobId:ID!,templateId:ID!,contactId:ID!}
 extend type Query {waiverWorkspace(input:WaiverWorkspaceInput):Answers!}
 extend type Mutation {saveWaiverTemplate(input:WaiverTemplateInput!):WaveRecord!,sendServiceWaiver(input:SendWaiverInput!):WaveRecord!}`;
export const serviceWaiverResolvers = {
  Query: { waiverWorkspace: staffOperation(false, w.waiverWorkspace) },
  Mutation: {
    saveWaiverTemplate: staffOperation(true, w.saveWaiverTemplate),
    sendServiceWaiver: staffOperation(true, w.sendServiceWaiver),
  },
};
