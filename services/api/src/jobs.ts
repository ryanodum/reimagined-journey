import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { QuotePricingError } from '../../../packages/domains/src/quote-pricing.ts';
import {
  createJob,
  getJob,
  listJobs,
  reviseJob,
  setJobStatus,
  workCounts,
  type ListJobsInput,
} from '../../../packages/domains/src/jobs.ts';
import {
  completeJobVisit,
  addOneOffVisit,
  dispatchServiceRound,
  setVisitInstructions,
} from '../../../packages/domains/src/jobs-visits.ts';
import {
  configureVisitPattern,
  configureBillingSchedule,
  extendRecurringJob,
} from '../../../packages/domains/src/jobs-schedules.ts';
import { crewContext, type JobContext } from '../../../packages/domains/src/jobs-access.ts';
import { importJobsCsv } from '../../../packages/domains/src/jobs-import.ts';
import { grantedScope } from '../../../packages/policy/src/index.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';

const base =
  'id:ID!,number:String!,title:String!,kind:String!,status:String!,version:Int!,clientId:ID!,clientName:String!,propertyId:ID!,address:String!,startsOn:String,endsOn:String,currency:String!,quoteId:ID,requestId:ID';
const changes =
  'title:String,propertyId:ID,jobNumber:String,instructions:String,jobType:String,startsOn:String,endsOn:String,arrivalWindowMinutes:Int,memberIds:[ID!],lines:[ServiceJobLineInput!]';
const key = 'requestId:ID!,jobId:ID!,expectedVersion:Int!';
export const jobsSchema = `
type JobSummary {${base}}
type ServiceJobLine {id:ID!,description:String!,quantity:String!,unitPriceMinor:String,unitCostMinor:String,sourceQuoteLineId:ID,imageId:ID}
type ServiceJobVisit {id:ID!,scheduleItemId:ID!,version:Int!,state:String!,day:String,startsAt:String,endsAt:String,tzid:String!,durationMinutes:Int!,memberIds:[ID!]!,instructions:String!,instructionOverride:String,roundId:ID,oneOffSlot:Int}
type ServiceJobPattern {id:ID!,rrule:String!,tzid:String!,startsOn:String!,endsOn:String,localTime:String,durationMinutes:Int!,through:String,fillError:String,retryAt:String}
type ServiceJobBilling {id:ID!,mode:String!,rrule:String,fixedAmountMinor:String,anchorDate:String!,nextBillAt:String,tzid:String!,autocollect:Boolean!}
type ServiceJob {${base},instructions:String!,jobType:String!,tzid:String!,arrivalWindowMinutes:Int,memberIds:[ID!]!,visits:[ServiceJobVisit!]!,lines:[ServiceJobLine!]!,pattern:ServiceJobPattern,billing:ServiceJobBilling,canPrice:Boolean!,canCost:Boolean!,canEdit:Boolean!}
type ServiceRound {id:ID!,visitIds:[ID!]!}
type CompletedJobVisit {visitId:ID!,jobId:ID!,version:Int!,completedAt:String!}
type JobImportResult {id:ID!,count:Int!}
input JobCsvInput {requestId:ID!,csv:String!}
type WorkCounts {jobs:Int!,quotes:Int,invoices:Int}
type JobWorkspaceAccess {createJobs:Boolean!,imports:Boolean!,rounds:Boolean!}
type JobTeamChoice {id:ID!,name:String!}
input ServiceJobLineInput {id:ID,description:String!,quantity:String,unitPriceMinor:String,unitCostMinor:String}
input ServiceJobVisitInput {day:String,localTime:String,tzid:String,durationMinutes:Int!,memberIds:[ID!]}
input ServiceJobPatternInput {frequency:String!,interval:Int,weekdays:[Int!],startsOn:String!,endsOn:String,through:String!,localTime:String,durationMinutes:Int!,tzid:String}
input ServiceJobBillingInput {mode:String!,fixedAmountMinor:String,anchorDate:String!,tzid:String,frequency:String,interval:Int,autocollect:Boolean}
input CreateJobInput {requestId:ID!,clientId:ID!,kind:String!,title:String!,propertyId:ID!,jobNumber:String,instructions:String,jobType:String,startsOn:String,endsOn:String,arrivalWindowMinutes:Int,memberIds:[ID!],lines:[ServiceJobLineInput!],pattern:ServiceJobPatternInput,billing:ServiceJobBillingInput,visits:[ServiceJobVisitInput!]}
input ReviseJobInput {${key},${changes}}
input JobStatusInput {${key},status:String!,cancelOpenVisits:Boolean}
input AddOneOffVisitInput {${key},visit:ServiceJobVisitInput!}
input ConfigureJobPatternInput {${key},pattern:ServiceJobPatternInput!}
input ExtendRecurringJobInput {${key},through:String!,endsOn:String}
input ConfigureBillingScheduleInput {${key},billing:ServiceJobBillingInput!}
input VisitInstructionsInput {${key},visitId:ID!,instructions:String}
input CompleteJobVisitInput {requestId:ID!,visitId:ID!,expectedVersion:Int!,acceptWarnings:Boolean}
input ServiceRoundInput {requestId:ID!,name:String!,jobIds:[ID!]!,visit:ServiceJobVisitInput!}
extend type Query {jobs(search:String,queue:String,limit:Int=50,offset:Int=0):[JobSummary!]!,job(id:ID!):ServiceJob!,jobQueues(queue:String!,limit:Int=50,offset:Int=0):[JobSummary!]!,workCounts:WorkCounts!,jobTeamChoices:[JobTeamChoice!]!,jobWorkspaceAccess:JobWorkspaceAccess!}
extend type Mutation {importJobsCsv(input:JobCsvInput!):JobImportResult!,createJob(input:CreateJobInput!):ServiceJob!,reviseJob(input:ReviseJobInput!):ServiceJob!,setJobStatus(input:JobStatusInput!):ServiceJob!,addOneOffVisit(input:AddOneOffVisitInput!):ServiceJob!,configureVisitPattern(input:ConfigureJobPatternInput!):ServiceJob!,extendRecurringJob(input:ExtendRecurringJobInput!):ServiceJob!,configureBillingSchedule(input:ConfigureBillingScheduleInput!):ServiceJob!,setVisitInstructions(input:VisitInstructionsInput!):ServiceJob!,dispatchServiceRound(input:ServiceRoundInput!):ServiceRound!,completeJobVisit(input:CompleteJobVisitInput!):CompletedJobVisit!}
`;
export async function jobsTx<T>(
  ctx: ApiContext,
  write: boolean,
  work: (db: PoolClient, bound: JobContext) => Promise<T>,
) {
  try {
    return await withStaffContext(ctx, write, async (db, policy) =>
      work(db, await crewContext(db, { actor: ctx.actor, policy })),
    );
  } catch (e) {
    if (e instanceof CrmError || e instanceof QuotePricingError)
      throw new GraphQLError(e.message, { extensions: { code: e.code } });
    const code = (e as { code?: string }).code;
    if (code === '23P01' || code === '23505')
      throw new GraphQLError('A team member has overlapping timed work or this job number is already used.', {
        extensions: { code: 'CONFLICT' },
      });
    if (code === '23503' || code === '23514' || code === '22003')
      throw new GraphQLError('A related record or entered value cannot be changed.', {
        extensions: { code: 'INVALID_INPUT' },
      });
    throw e;
  }
}
function command<I, O>(fn: (db: PoolClient, ctx: JobContext, i: I) => Promise<O>) {
  return (_: unknown, { input }: { input: I }, ctx: ApiContext) =>
    jobsTx(ctx, true, (db, bound) => fn(db, bound, input));
}
function edit<I>(fn: (db: PoolClient, ctx: JobContext, i: I) => Promise<{ id: string }>) {
  return command(async (db, bound, input: I) => getJob(db, bound, (await fn(db, bound, input)).id));
}
export const jobsResolvers = {
  Query: {
    jobs: (_: unknown, args: ListJobsInput, ctx: ApiContext) =>
      jobsTx(ctx, false, (db, b) => listJobs(db, b, args)),
    jobQueues: (_: unknown, args: ListJobsInput, ctx: ApiContext) =>
      jobsTx(ctx, false, (db, b) => listJobs(db, b, args)),
    job: (_: unknown, { id }: { id: string }, ctx: ApiContext) =>
      jobsTx(ctx, false, (db, b) => getJob(db, b, id)),
    workCounts: (_: unknown, _args: unknown, ctx: ApiContext) => jobsTx(ctx, false, workCounts),
    jobWorkspaceAccess: (_: unknown, _args: unknown, ctx: ApiContext) =>
      jobsTx(ctx, false, async (_db, b) => ({
        createJobs: !!grantedScope(b.policy.grants, 'jobs', 'create'),
        imports:
          ['owner', 'admin'].includes(String(b.policy.principal.role)) &&
          grantedScope(b.policy.grants, 'jobs', 'import') === 'all',
        rounds: !!grantedScope(b.policy.grants, 'schedule', 'edit'),
      })),
    jobTeamChoices: (_: unknown, _args: unknown, ctx: ApiContext) =>
      jobsTx(ctx, false, async (db, b) => {
        if (!['create', 'edit'].some((action) => grantedScope(b.policy.grants, 'jobs', action) === 'all'))
          return [];
        return (
          await db.query(
            "SELECT id,display_name name FROM members WHERE tenant_id=$1 AND state='active' ORDER BY name,id",
            [b.actor.tenantId],
          )
        ).rows;
      }),
  },
  Mutation: {
    importJobsCsv: command(importJobsCsv),
    createJob: edit(createJob),
    reviseJob: edit(reviseJob),
    setJobStatus: edit(setJobStatus),
    addOneOffVisit: edit(addOneOffVisit),
    configureVisitPattern: edit(configureVisitPattern),
    extendRecurringJob: edit(extendRecurringJob),
    configureBillingSchedule: edit(configureBillingSchedule),
    setVisitInstructions: edit(setVisitInstructions),
    completeJobVisit: command(completeJobVisit),
    dispatchServiceRound: command(dispatchServiceRound),
  },
};
