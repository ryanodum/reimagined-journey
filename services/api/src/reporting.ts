import {reportOverview} from '../../../packages/domains/src/report-overview.ts';
import {checklistReportChoices, expenseFilterChoices} from '../../../packages/domains/src/reporting.ts';
import {
  businessInsights, reportingTools,
  revenueHeatmap,
  setRevenueGoal,
  readRevenueGoal
} from '../../../packages/domains/src/business-insights.ts';
import { createReportExport, reportFile } from '../../../packages/domains/src/report-exports.ts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { reportCatalog, runReport, type ReportInput } from '../../../packages/domains/src/reporting.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
const named: Record<string, string> = {
  expenseDetailReport: 'expenses',
  oneOffJobsReport: 'one-off-jobs',
  recurringJobsReport: 'recurring-jobs',
  visitsReport: 'visits',
  requestsReport: 'requests',
  clientConversionsReport: 'clients',
  leadSourceReport: 'lead-sources',
  reengagementCandidates: 'reengagement',
  checklistResponsesReport: 'checklist-responses',
  quoteConversionReport: 'quote-conversion',
  productUtilizationReport: 'products-services',
  invoiceFinancialReport: 'invoices',
  clientBalanceReport: 'client-balances',
  communicationDeliveryReport: 'communications',
  teamProductivityReport: 'team-productivity'
};
export const reportingSchema = `
 input ReportSelection{dataset:String!,from:String,to:String,clientId:ID,status:String,workerId:ID,jobId:ID,accountingCode:String,dateBasis:String,checklistId:ID,questionIds:[ID!],columns:[String!],limit:Int,offset:Int,includeAccountBenchmark:Boolean}
 input ReportFilters{from:String,to:String,clientId:ID,status:String,workerId:ID,jobId:ID,accountingCode:String,dateBasis:String,checklistId:ID,questionIds:[ID!],columns:[String!],limit:Int,offset:Int,includeAccountBenchmark:Boolean}
 extend type Mutation{exportReportOrDocument(input:ReportSelection!):Answers! setAnnualRevenueGoal(year:Int!,targetMinor:String!):Answers!}
 type ReportFieldHeading{key:String!,heading:String!}
 type ReportingTools{insights:Boolean!,geography:Boolean!,schedules:Boolean!,custom:Boolean!}
 type ReportDirectoryItem{customFields:[ReportFieldHeading!]!,key:String!,label:String!,columns:[String!]!,dateBases:[String!]!,canExport:Boolean!}
 extend type Query{staffReportingTools:ReportingTools! staffReportOverview(period:String!):Answers! expenseFilterChoices:Answers!,checklistReportChoices(template:ID):Answers!,businessInsights(input:ReportFilters):Answers! revenueHeatmap(input:ReportFilters):Answers! annualRevenueGoal(year:Int!):Answers reportWorkspace:[ReportDirectoryItem!]!,runBuiltInReport(input:ReportSelection!):Answers!,taxBasisReport(cash:Boolean!,input:ReportFilters):Answers!,receivablesAgingAndForecast(forecast:Boolean!,input:ReportFilters):Answers!,workerTimeAndWaypoints(waypoints:Boolean!,input:ReportFilters):Answers!,${Object.keys(
   named
 )
   .map((k) => k + '(input:ReportFilters):Answers!')
   .join(',')}}
`;
type Args = { input?: Omit<ReportInput, 'dataset'> };
function run(ctx: ApiContext, dataset: string, input: Args['input']) {
  return withStaffContext(ctx, false, (db, p) => runReport(db, p, { ...input, dataset }));
}
export const reportingResolvers = {
  Mutation: {
    setAnnualRevenueGoal: (_: unknown, a: { year: number; targetMinor: string }, ctx: ApiContext) =>
      withStaffContext(ctx, true, (db, p) => setRevenueGoal(db, p, a.year, a.targetMinor)),
    exportReportOrDocument: (_: unknown, a: { input: ReportInput }, ctx: ApiContext) =>
      withStaffContext(ctx, true, (db, p) => createReportExport(db, p, a.input))
  },
  Query: {
    staffReportingTools: (_: unknown, __: unknown, ctx: ApiContext) => withStaffContext(ctx, false, async (db, p) => reportingTools(db, p)),
    staffReportOverview: (_: unknown,{period}:{period:Parameters<typeof reportOverview>[2]},ctx:ApiContext)=>
      withStaffContext(ctx,false,(db,p)=>reportOverview(db,p,period)),
    expenseFilterChoices: (_: unknown, _args: unknown, ctx: ApiContext) => withStaffContext(ctx, false, expenseFilterChoices),
    checklistReportChoices:(_:unknown,{template}:{template?:string},ctx:ApiContext)=>withStaffContext(ctx,false,(db,p)=>checklistReportChoices(db,p,template)),
    businessInsights: (_: unknown, a: Args, ctx: ApiContext) =>
      withStaffContext(ctx, false, (db, p) => businessInsights(db, p, a.input ?? {})),
    revenueHeatmap: (_: unknown, a: Args, ctx: ApiContext) =>
      withStaffContext(ctx, false, (db, p) => revenueHeatmap(db, p, a.input ?? {})),
    annualRevenueGoal: (_: unknown, a: { year: number }, ctx: ApiContext) =>
      withStaffContext(ctx, false, (db, p) => readRevenueGoal(db, p, a.year)),
    reportWorkspace: (_: unknown, __: unknown, ctx: ApiContext) =>
      withStaffContext(ctx, false, (db, p) => reportCatalog(db, p)),
    runBuiltInReport: (_: unknown, a: { input: ReportInput }, ctx: ApiContext) =>
      run(ctx, a.input.dataset, a.input),
    taxBasisReport: (_: unknown, a: Args & { cash: boolean }, ctx: ApiContext) =>
      run(ctx, a.cash ? 'cash-taxation' : 'accrual-taxation', a.input),
    receivablesAgingAndForecast: (_: unknown, a: Args & { forecast: boolean }, ctx: ApiContext) =>
      run(ctx, a.forecast ? 'projected-income' : 'aged-receivables', a.input),
    workerTimeAndWaypoints: (_: unknown, a: Args & { waypoints: boolean }, ctx: ApiContext) =>
      run(ctx, a.waypoints ? 'waypoints' : 'timesheets', a.input),
    ...Object.fromEntries(
      Object.entries(named).map(([op, d]) => [
        op,
        (_: unknown, a: Args, ctx: ApiContext) => run(ctx, d, a.input)
      ])
    )
  }
};

export function registerReportDownloads(
  app: FastifyInstance,
  staffSession: (req: FastifyRequest) => Promise<ApiContext>
) {
  app.get<{ Params: { id: string } }>('/v1/reports/exports/:id', async (req, reply) => {
    const ctx = await staffSession(req);
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(req.params.id)) return reply.code(404).send();
    const file = await withStaffContext(ctx, true, (db, p) => reportFile(db, p, req.params.id)).catch(
      () => null
    );
    if (!file) return reply.code(404).send();
    return reply
      .header('cache-control', 'no-store')
      .header('content-disposition', 'attachment; filename="' + file.name + '"')
      .type('text/csv; charset=utf-8')
      .send(file.bytes);
  });
}
