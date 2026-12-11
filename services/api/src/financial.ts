import {
  financialInvoicePage,
  financialInvoiceTotals,
  financialChoices,
  type InvoicePageInput,
  type ChoiceInput,
} from '../../../packages/domains/src/financial-pages.ts';
import { admitLegacyBilling } from './financial-admission.ts';
import * as tax from '../../../packages/domains/src/tax-settings.ts';
import {invoiceReceipts,deliverPaymentReceipt} from '../../../packages/domains/src/receipt-deliveries.ts';
import { invoicePaymentDetails, reverseOfflinePayment, changeInvoiceStatus, invoiceHistory } from '../../../packages/domains/src/financial-lifecycle.ts';
import {
  allocateInvoicePayment,
  billingBatchWorkspace,
  prepareInvoiceBatch,
  printInvoiceBatch,
  emailInvoiceBatch,
} from '../../../packages/domains/src/financial-batches.ts';
import {
  exportClientStatement,
  listStatementRecipients,
} from '../../../packages/domains/src/financial-exports.ts';
import type { PoolClient } from 'pg';
import { GraphQLError } from 'graphql';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { WorkError, type WorkContext } from '../../../packages/domains/src/workforce-access.ts';
import type { JobContext } from '../../../packages/domains/src/jobs-access.ts';
import {
  financialViewer,
  staffBillingHome,
  staffIssueInvoice,
  staffDeposit,
  staffProgress,
  staffCreateProgress,
  staffModifyProgress,
  staffIssueStage,
  staffPayment,
  staffApplyCredit,
  staffStatement,
  trialBalance,
} from '../../../packages/domains/src/financial-staff.ts';
export const financialSchema = `
 input BillingInvoicePageInput{first:Int,after:String,search:String,status:String,clientId:ID,currency:String,jobId:ID}
 input BillingChoiceInput{kind:String!,purpose:String,first:Int,after:String,search:String,clientId:ID,currency:String,id:ID}
 extend type Query{financialInvoicePage(input:BillingInvoicePageInput!):Answers!,financialInvoiceTotals(input:BillingInvoicePageInput!):Answers!,financialInvoiceDetail(invoiceId:ID!,delivery:Boolean):Answers,financialChoices(input:BillingChoiceInput!):Answers!}
 type StaffReceiptRecipient{id:ID!,name:String!,email:String!}
 type StaffReceipt{id:ID!,label:String!,date:String!,totalMinor:String!,currency:String!,recipients:[StaffReceiptRecipient!]!}
 input ReceiptDeliveryInput{commandId:ID!,receiptId:ID!,contactId:ID!}
 type ReceiptDeliveryCommand{id:ID!}
 extend type Query{invoiceReceipts(invoiceId:ID!):[StaffReceipt!]!}
 extend type Mutation{deliverPaymentReceipt(input:ReceiptDeliveryInput!):ReceiptDeliveryCommand!,recordExternalPayment(input:FinancialRecordPayment!):Answers!}
 input TaxRateInput{commandId:ID!,name:String!,jurisdiction:String!,percent:String!,effectiveOn:String!}
 input ReplaceTaxRateInput{commandId:ID!,rateId:ID!,effectiveOn:String!,percent:String!,name:String,jurisdiction:String}
 input RetireTaxRateInput{commandId:ID!,rateId:ID!,effectiveOn:String!}
 input TaxGroupInput{commandId:ID!,name:String!,region:String!,rateIds:[ID!]!,discountOrder:String! = "proportional"}
 input DefaultTaxInput{commandId:ID!,profileId:ID!}
 input DocumentTaxInput{commandId:ID!,kind:String!,recordId:ID!,profileId:ID!,expectedVersion:Int}
 extend type Query{taxSettings:Answers! invoiceTaxDetail(invoiceId:ID!):Answers!}
 extend type Mutation{replaceTaxRate(input:ReplaceTaxRateInput!):Answers!,retireTaxRate(input:RetireTaxRateInput!):Answers!,createTaxRate(input:TaxRateInput!):Answers!,createTaxGroup(input:TaxGroupInput!):Answers!,setDefaultTax(input:DefaultTaxInput!):Answers!,setDocumentTaxes(input:DocumentTaxInput!):Answers!}
 input OfflineReversalInput{commandId:ID!,paymentId:ID!,reason:String!,reversedOn:String}
 extend type Mutation{reverseOfflinePayment(input:OfflineReversalInput!):Answers!}
 input InvoiceStatusInput{commandId:ID!,invoiceId:ID!,expectedRevision:Int!,action:String!,effectiveOn:String!,reason:String!}
 input BatchVisitInput{id:ID!,version:Int!}
 input InvoiceBatchInput{commandId:ID!,reminderIds:[ID!]!,consolidate:Boolean!,issuedOn:String!,dueOn:String,completeVisits:[BatchVisitInput!],acceptWarnings:Boolean}
 input InvoicePrintInput{commandId:ID!,invoiceIds:[ID!]!,labels:Boolean!}
 input InvoiceEmailInput{commandId:ID!,invoiceIds:[ID!]!,includePdf:Boolean!,message:String}
 input InvoiceAllocation{invoiceId:ID!,amountMinor:String!}
 input InvoicePaymentBatchInput{commandId:ID!,clientId:ID!,currency:String!,principalMinor:String!,tipMinor:String,method:String!,receivedOn:String!,reference:String,allocations:[InvoiceAllocation!]!}
 input StatementExportInput{commandId:ID!,clientId:ID!,currency:String!,from:String!,to:String!,contactId:ID}
 input FinancialLine{catalogItemId:ID,description:String!,quantity:String!,unitPriceMinor:String!,unitCostMinor:String,taxable:Boolean!,taxRateBps:Int,discountMinor:String,discountBps:Int}
 input InvoiceTerm{mode:String!,days:Int}
 input FinancialIssue{requireUnbilledJob:Boolean,commandId:ID!,clientId:ID!,jobId:ID,propertyId:ID,issuedOn:String!,dueOn:String,term:InvoiceTerm,currency:String!,lines:[FinancialLine!],taxProfileId:ID,discountMinor:String,discountBps:Int,allowPartial:Boolean,allowCard:Boolean,allowAch:Boolean}
 input FinancialDeposit{commandId:ID!,clientId:ID!,jobId:ID,quoteId:ID,amountMinor:String!,currency:String!,receivedOn:String!,method:String!,reference:String}
 input FinancialStageSpec{label:String!,kind:String!,amountMinor:String,basisPoints:Int,dueOn:String}
 input FinancialCreatePlan{commandId:ID!,jobId:ID!,issuedOn:String!,depositCreditId:ID,depositMinor:String,stages:[FinancialStageSpec!]!}
 input FinancialRevision{commandId:ID!,jobId:ID!,expectedVersion:Int!,changeMinor:String!,taxable:Boolean!,reason:String!,approvedOn:String!,futureStages:[FinancialStageSpec!]}
 input FinancialIssueStage{commandId:ID!,jobId:ID!,stageId:ID!,issuedOn:String!}
 input FinancialCredit{commandId:ID!,invoiceId:ID!,creditId:ID!,amountMinor:String!,appliedOn:String!}
 input FinancialRecordPayment{commandId:ID!,invoiceId:ID!,amountMinor:String!,tipMinor:String,method:String!,receivedOn:String!,reference:String}
 extend type Query{invoicePaymentDetails(invoiceId:ID!):Answers!,invoiceHistory(invoiceId:ID!):Answers!,billingBatchWorkspace:Answers!,statementRecipients(clientId:ID!):Answers!,financialWorkspace:Answers!,financialProgress(jobId:ID!):Answers!,financialStatement(clientId:ID!,currency:String!):Answers!,receivablesTrialBalance:Answers!}
 extend type Mutation{changeInvoiceStatus(input:InvoiceStatusInput!):Answers!,allocateInvoicePayment(input:InvoicePaymentBatchInput!):Answers!,prepareInvoiceBatch(input:InvoiceBatchInput!):Answers!,printInvoiceBatch(input:InvoicePrintInput!):Answers!,emailInvoiceBatch(input:InvoiceEmailInput!):Answers!,exportClientStatement(input:StatementExportInput!):Answers!,applyFinancialCredit(input:FinancialCredit!):Answers!,issueFinancialInvoice(input:FinancialIssue!):Answers!,recordFinancialDeposit(input:FinancialDeposit!):Answers!,createFinancialProgress(input:FinancialCreatePlan!):Answers!,reviseFinancialProgress(input:FinancialRevision!):Answers!,issueFinancialStage(input:FinancialIssueStage!):Answers!,recordFinancialPayment(input:FinancialRecordPayment!):Answers!}
`;
function run<T>(ctx: ApiContext, write: boolean | 'read-snapshot', fn: (db: PoolClient, c: JobContext) => Promise<T>) {
  return withStaffContext(ctx, write, async (db, policy) =>
    fn(db, await financialViewer(db, { actor: ctx.actor, policy }))
  ).catch((e) => {
    if (e instanceof WorkError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  });
}
function legacyRead<T>(ctx: ApiContext, fn: (db: PoolClient, c: JobContext) => Promise<T>) {
  return admitLegacyBilling(ctx, reserve =>
    run(ctx, 'read-snapshot', async (db, c) => {
      await reserve(db);
      return fn(db, c);
    }),
  );
}
function mutation<I, T>(fn: (db: PoolClient, c: JobContext, i: I) => Promise<T>) {
  return (_: unknown, a: { input: I }, ctx: ApiContext) => run(ctx, true, (db, c) => fn(db, c, a.input));
}
export const financialResolvers = {
  Query: {
    taxSettings: (_:unknown,_args:unknown,c:ApiContext)=>run(c,false,tax.taxCatalog),
    invoiceTaxDetail: (_:unknown,a:{invoiceId:string},c:ApiContext)=>run(c,false,(db,viewer)=>tax.invoiceTaxDetail(db,viewer,a.invoiceId)),
    invoiceReceipts:(_:unknown,a:{invoiceId:string},c:ApiContext)=>run(c,false,(db,b)=>invoiceReceipts(db,b,a.invoiceId)),
    invoicePaymentDetails: (_:unknown,a:{invoiceId:string},ctx:ApiContext)=>run(ctx,'read-snapshot',(db,c)=>invoicePaymentDetails(db,c,a.invoiceId)),
    invoiceHistory: (_: unknown, a: { invoiceId: string }, ctx: ApiContext) =>
      run(ctx, false, (db, c) => invoiceHistory(db, c, a.invoiceId)),
    billingBatchWorkspace: (_: unknown, __: unknown, ctx: ApiContext) => legacyRead(ctx, billingBatchWorkspace),
    statementRecipients: (_: unknown, a: { clientId: string }, ctx: ApiContext) =>
      run(ctx, false, (db, c) => listStatementRecipients(db, c, a.clientId)),
    financialWorkspace: (_: unknown, __: unknown, ctx: ApiContext) => legacyRead(ctx, staffBillingHome),
    financialInvoicePage: (_: unknown, a: { input: InvoicePageInput }, ctx: ApiContext) =>
      run(ctx, 'read-snapshot', (db, c) => financialInvoicePage(db, c, a.input)),
    financialInvoiceTotals: (_: unknown, a: { input: InvoicePageInput }, ctx: ApiContext) =>
      run(ctx, 'read-snapshot', (db, c) => financialInvoiceTotals(db, c, a.input)),
    financialInvoiceDetail: (_: unknown, a: { invoiceId: string; delivery?: boolean }, ctx: ApiContext) =>
      run(ctx, 'read-snapshot', async (db, c) => {
        const input = { first: 1, status: a.delivery ? 'delivery' : 'all' };
        const page = await financialInvoicePage(db, c, input, a.invoiceId);
        return page.items[0] ?? null;
      }),
    financialChoices: (_: unknown, a: { input: ChoiceInput }, ctx: ApiContext) =>
      run(ctx, 'read-snapshot', (db, c) => financialChoices(db, c, a.input)),
    financialProgress: (_: unknown, a: { jobId: string }, ctx: ApiContext) =>
      run(ctx, false, (db, c) => staffProgress(db, c, a.jobId)),
    financialStatement: (_: unknown, a: { clientId: string; currency: string }, ctx: ApiContext) =>
      run(ctx, 'read-snapshot', async (db, c) => {
        const statement = await staffStatement(db, c, a.clientId, a.currency);
        const currencies = await db.query<{currency:string}>(`SELECT DISTINCT e.currency FROM journal_lines l
          JOIN journal_entries e ON (e.tenant_id,e.id)=(l.tenant_id,l.entry_id)
          JOIN chart_accounts a ON (a.tenant_id,a.id)=(l.tenant_id,l.account_id)
          WHERE l.tenant_id=$1 AND l.client_id=$2 AND e.posted
            AND a.control_role IN ('accounts_receivable','client_credit_liability') ORDER BY e.currency`,[c.actor.tenantId,a.clientId]);
        return {...statement,availableCurrencies:currencies.rows.map(r=>r.currency)};
      }),
    receivablesTrialBalance: (_: unknown, __: unknown, ctx: ApiContext) => run(ctx, false, trialBalance),
  },
  Mutation: {
    replaceTaxRate:mutation(tax.replaceTaxRate),retireTaxRate:mutation(tax.retireTaxRate),
    createTaxRate: mutation(tax.createTaxRate),createTaxGroup: mutation(tax.createTaxGroup),
    setDefaultTax: mutation(tax.setDefaultTax),setDocumentTaxes: mutation(tax.setDocumentTaxes),
    deliverPaymentReceipt:mutation(deliverPaymentReceipt),
    recordExternalPayment:mutation(staffPayment),
    reverseOfflinePayment: mutation(reverseOfflinePayment),
    changeInvoiceStatus: mutation(changeInvoiceStatus),
    allocateInvoicePayment: mutation(allocateInvoicePayment),
    prepareInvoiceBatch: mutation(prepareInvoiceBatch),
    printInvoiceBatch: mutation(printInvoiceBatch),
    emailInvoiceBatch: mutation(emailInvoiceBatch),
    exportClientStatement: mutation(exportClientStatement),
    applyFinancialCredit: mutation(staffApplyCredit),
    issueFinancialInvoice: mutation(staffIssueInvoice),
    recordFinancialDeposit: mutation(staffDeposit),
    createFinancialProgress: mutation(staffCreateProgress),
    reviseFinancialProgress: mutation(staffModifyProgress),
    issueFinancialStage: mutation(staffIssueStage),
    recordFinancialPayment: mutation(staffPayment),
  },
};
