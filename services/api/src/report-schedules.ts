import { withStaffContext, type ApiContext } from './staff-context.ts';
import {
  enableScheduler,
  permitExternal,
  revokeExternal,
  pauseSchedule,
  scheduleReport,
  schedulerDesk,
  type ScheduleInput
} from '../../../packages/domains/src/report-schedules.ts';

export const scheduleSchema = `
 input ReportDeliverySchedule {commandId:ID!,name:String!,selection:ReportSelection!,timezone:String!,time:String!,cadence:String!,day:Int,recipients:[ID!]!}
 type ScheduledReportRecipient {id:ID!,name:String!,email:String}
 type ScheduledExportRun {scheduled:String!,recipient:ID!,status:String!,detail:String}
 type SavedReportDelivery {id:ID!,name:String!,enabled:Boolean!,timezone:String!,cadence:String!,time:String!,nextRun:String!,recipients:[ID!]!,selection:Answers!,runs:[ScheduledExportRun!]!}
 type ReportDeliveryStatus {enabled:Boolean!,owner:Boolean!,supported:[String!]!,members:[ScheduledReportRecipient!]!,external:[ScheduledReportRecipient!]!,schedules:[SavedReportDelivery!]!}
 type ReportDeliveryChange {id:ID!}
 type ReportSchedulerState {enabled:Boolean!}
 extend type Query {scheduledReportWorkspace:ReportDeliveryStatus!}
 extend type Mutation {setReportScheduler(enabled:Boolean!):ReportSchedulerState!,permitExternalReportRecipient(name:String!,email:String!):ReportDeliveryChange!,revokeExternalReportRecipient(id:ID!):ReportDeliveryChange!,scheduleReportDelivery(input:ReportDeliverySchedule!):ReportDeliveryChange!,pauseReportDelivery(id:ID!):ReportDeliveryChange!}
`;
export const scheduleResolvers = {
  Query: {
    scheduledReportWorkspace: (_: unknown, _a: unknown, c: ApiContext) =>
      withStaffContext(c, false, schedulerDesk)
  },
  Mutation: {
    setReportScheduler: (_: unknown, a: { enabled: boolean }, c: ApiContext) =>
      withStaffContext(c, true, (db, p) => enableScheduler(db, p, a.enabled)),
    permitExternalReportRecipient: (_: unknown, a: { name: string; email: string }, c: ApiContext) =>
      withStaffContext(c, true, (db, p) => permitExternal(db, p, a.name, a.email)),
    revokeExternalReportRecipient: (_: unknown, a: { id: string }, c: ApiContext) =>
      withStaffContext(c, true, (db, p) => revokeExternal(db, p, a.id)),
    scheduleReportDelivery: (_: unknown, a: { input: ScheduleInput }, c: ApiContext) =>
      withStaffContext(c, true, (db, p) => scheduleReport(db, p, a.input)),
    pauseReportDelivery: (_: unknown, a: { id: string }, c: ApiContext) =>
      withStaffContext(c, true, (db, p) => pauseSchedule(db, p, a.id))
  }
};
