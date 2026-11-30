import { GraphQLError } from 'graphql';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import * as d from '../../../packages/domains/src/terminal-enrollment.ts';
export const terminalEnrollmentSchema = `
 type TerminalEnrollmentDevice {deviceId:ID!,memberId:ID!,memberName:String!,platform:String!,deviceActive:Boolean!,lastSeen:String,mode:String,model:String,osVersion:String,nfc:Boolean,approved:Boolean!,gatewayId:ID,locationRef:String,readerRef:String,revision:Int!,pending:Boolean!}
 type TerminalEnrollmentGateway {id:ID!,country:String!,simulation:Boolean!,suggestedLocation:String,suggestedReader:String}
 type TerminalEnrollmentWorkspace {gateway:TerminalEnrollmentGateway,devices:[TerminalEnrollmentDevice!]!}
 input TerminalEnrollmentInput {deviceId:ID!,commandId:ID!,expectedRevision:Int!,mode:String!,model:String!,osVersion:String!,nfc:Boolean!,locationRef:String!,readerRef:String}
 input RevokeTerminalEnrollmentInput {deviceId:ID!,commandId:ID!,expectedRevision:Int!}
 extend type Query {terminalEnrollmentAccess:Boolean!,terminalEnrollments:TerminalEnrollmentWorkspace!}
 extend type Mutation {saveTerminalEnrollment(input:TerminalEnrollmentInput!):TerminalEnrollmentDevice!,revokeTerminalEnrollment(input:RevokeTerminalEnrollmentInput!):TerminalEnrollmentDevice!}
`;
async function guard<T>(f: () => Promise<T>) {
  try {
    return await f();
  } catch (e) {
    if (e instanceof d.EnrollmentError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    if ((e as { code?: string }).code === '55000')
      throw new GraphQLError('The terminal has a pending collection.', { extensions: { code: 'CONFLICT' } });
    throw e;
  }
}
export const terminalEnrollmentResolvers = {
  Query: {
    terminalEnrollmentAccess: (_: unknown, _a: unknown, c: ApiContext) =>
      withStaffContext(c, false, async (_db, p) => d.enrollmentAccess(p, 'terminalEnrollments')),
    terminalEnrollments: (_: unknown, _a: unknown, c: ApiContext) =>
      guard(() => withStaffContext(c, false, d.terminalEnrollments)),
  },
  Mutation: {
    saveTerminalEnrollment: (_: unknown, { input }: { input: d.SaveInput }, c: ApiContext) =>
      guard(async () => {
        const verification = await withStaffContext(c, false, (db, p) => d.prepareEnrollment(db, p, input));
        if ('replay' in verification) return verification.replay;
        await d.verifyEnrollment(verification);
        return withStaffContext(c, true, (db, p) => d.commitEnrollment(db, p, verification));
      }),
    revokeTerminalEnrollment: (_: unknown, { input }: { input: d.Command }, c: ApiContext) =>
      guard(() => withStaffContext(c, true, (db, p) => d.revokeEnrollment(db, p, input))),
  },
};
