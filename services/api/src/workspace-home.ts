import { financialInvoicePage } from '../../../packages/domains/src/financial-pages.ts';
import { financialViewer, staffIssueInvoice } from '../../../packages/domains/src/financial-staff.ts';
import { officeCustomerSchema } from './customer-api.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { WorkError, workJob } from '../../../packages/domains/src/workforce-access.ts';
import { createHash } from 'node:crypto';
import { getNamedType, isObjectType, type GraphQLResolveInfo } from 'graphql';
import { collectFields, collectSubfields } from 'graphql/execution/collectFields.js';
import type { PoolClient } from 'pg';
import { GraphQLError } from 'graphql';
import { clientDirectoryScope } from '../../../packages/domains/src/staff-directory.ts';
import { canExportWorkspace } from '../../../packages/domains/src/portability.ts';
import { canReadSecurityStatus } from '../../../packages/domains/src/account-security.ts';
import { liveProfitFlags } from '../../../packages/domains/src/workforce-costs.ts';
import { validHomePage, type HomePage } from './workspace-home-page.ts';
import { DispatchError, dispatchAccess, dispatchResources, optimizeAnytimeRoutes, schedule, changeSchedule } from '../../../packages/domains/src/dispatch.ts';
import { buildScopedReportSource, type ReportInput } from '../../../packages/domains/src/reporting.ts';
import { TeamError } from '../../../packages/domains/src/team.ts';
import { grantedScope } from '../../../packages/policy/src/facts.ts';
import { authorize, authorizeNamed, type TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';

function officeError(error: unknown): never {
  if (error instanceof WorkError || error instanceof DispatchError || error instanceof CrmError)
    throw new GraphQLError(error.message, { extensions: { code: error.code } });
  if ((error as {code?:string})?.code === '23P01')
    throw new GraphQLError('The proposed assignment conflicts with the schedule.', {extensions:{code:'CONFLICT'}});
  throw error;
}

export const workspaceHomeSchema = `
 ${officeCustomerSchema}
 extend input WorkExpenseInput {currency:String}
 extend type WorkMargin {estimatedRevenueMinor:String,postedCostMinor:String}
 extend type Query {depotCoordinates(address:String!):Answers! officePaymentStatus:Answers!,officeInvoiceLines(invoiceId:ID!):Answers!,workJobCurrency(jobId:ID!):String!}
 extend type Mutation {
   reviewOfficeRoutes(input:DispatchOptimizeInput!,expectedOrder:String):OfficeRouteReview!
   replaceOfficeWorker(input:DispatchAssignInput!):DispatchItem!
   previewOfficeInvoice(input:FinancialIssue!):Answers!}
 type OfficeRouteReview {order:String!,routes:[DispatchRoute!]!}
 type StaffIdentityCard { accessVersion:String!,roleKey:String!,memberName:String!,businessName:String!,region:String!,currency:String!,timezone:String!,actions:[String!]!,tools:[String!]!,areas:[String!]! }
 type WorkspaceCrewRow {id:ID!,name:String!,current:String,status:String!,done:Int!,total:Int!}
 type WorkspaceDay {done:Int!,inProgress:Int!,late:Int!,upcoming:Int!,people:Int!,crew:[WorkspaceCrewRow!]!,tomorrow:Int!,unassigned:Int!,showTimers:Boolean!}
 type WorkspaceMoney {currency:String!,invoiced:String!,collected:String!,owed:String!}
 type WorkspaceSetup {account:Boolean!,business:Boolean!,pricebook:Boolean!,clients:Boolean!,crew:Boolean!,payments:Boolean!,quote:Boolean!,
   tenantId:ID!,reviews:Boolean!,accounting:Boolean!,mobile:Boolean!,stripePayments:Boolean!,firstWork:Boolean!,completedSteps:Int!,totalSteps:Int!}
 type WorkspaceProfitFlag {id:ID!,title:String!,thresholdBps:Int!,marginBps:Float!}
 type WorkspaceToday {profitFlags:[WorkspaceProfitFlag!]!,day:String!,tomorrowDay:String!,hour:Int!,work:WorkspaceDay,requests:Int,quotes:Int,overdue:Int,timesheets:Int,money:[WorkspaceMoney!],moneyCount:Int,setup:WorkspaceSetup}
 extend type Query {jobProfitFlag(jobId:ID!):WorkspaceProfitFlag,staffWorkspaceIdentity:StaffIdentityCard!,staffWorkspaceHome(crewLimit:Int,crewOffset:Int,moneyLimit:Int,moneyOffset:Int):WorkspaceToday!}
`;
async function identity(db: PoolClient, p: TrustedPolicyContext) {
  const row = (
    await db.query(
      `SELECT m.display_name AS "memberName",t.display_name AS "businessName",
    concat_ws(', ',nullif(t.subdivision,''),t.country) region,t.currency,t.timezone FROM tenants t
    JOIN members m ON m.tenant_id=t.id WHERE t.id=$1 AND m.id=$2`,
      [p.account.id, p.principal.memberId]
    )
  ).rows[0];
  const grants = (resource: string, action: string) => Boolean(grantedScope(p.grants, resource, action));
  const areas = ['clients', 'requests', 'quotes', 'jobs', 'invoices', 'timesheets', 'reports'].filter(
    (area) => area === 'clients' ? !!clientDirectoryScope(p) : grants(area, 'read')
  );
  if (dispatchAccess(p).schedule) areas.push('schedule');
  const actions = ['clients', 'jobs', 'quotes', 'requests', 'invoices'].filter((r) => grants(r, 'create'));
  const tools: string[] = [];
  const tenant = { tenantId: p.account.id, id: p.account.id };
  const collection = { ...tenant, collection: true };
  const read = (operation: string, target = tenant) =>
    authorizeNamed(p, operation, { target, featureId: 'OPS001', operation: 'read', surface: 'api' });
  const preview = {
    ...p,
    evidence: {
      ...p.evidence,
      transition: { expected: 'preview', current: 'preview', permitted: p.account.access === 'open' },
    },
  };
  const canWrite = (operation: string) =>
    authorizeNamed(preview, operation, {
      target: tenant,
      featureId: 'OPS001',
      operation: 'write',
      surface: 'api',
    }).allowed;
  const role = p.principal.role ?? '';
  if (['owner','admin'].includes(role) && authorizeNamed(p,'pricebookCatalog',{featureId:'GAP-001',operation:'read',surface:'api',target:tenant}).allowed) tools.push('catalogAdmin');
  const dispatch = read('dispatchPro', collection);
  if (dispatch.allowed && dispatch.scope !== 'own') tools.push('dispatchPro');
  if (authorize(preview,{featureId:'AP-140',operation:'write',surface:'api',target:tenant}).allowed) tools.push('developer');
  const memberships = read('readMemberships', collection);
  if (memberships.allowed && memberships.scope === 'all') tools.push('memberships');
  if (read('readCommercialProjects').allowed) tools.push('projects');
  if (read('readReplenishment').allowed) {
    tools.push('replenishment');
    if (canWrite('editReplenishment')) {
      tools.push('editReplenishment');
      const inventory = read('readInventory', collection);
      if (
        inventory.allowed &&
        inventory.scope === 'all' &&
        !['field_crew', 'senior_field_crew', 'crew_lead'].includes(role)
      )
        tools.push('replenishmentChoices');
    }
  }
  const entries = read('readCommissions', collection);
  if (entries.allowed) {
    tools.push('commissions');
    if (entries.scope === 'all' && ['owner', 'admin', 'manager'].includes(role))
      tools.push('commissionRules');
    if (['owner', 'admin'].includes(role) && canWrite('configureCommissions'))
      tools.push('configureCommissions');
  }
  if (canExportWorkspace(db, p, p.account.id)) tools.push('workspaceExport');
  if (canReadSecurityStatus(p)) tools.push('accountSecurity');
  const policyGrants = p.grants.map(g => JSON.stringify([g.resource,g.action,g.scope,g.source,g.effect])).sort();
  const addons = (p.account.addons ?? []).map(a => JSON.stringify(a)).sort();
  const accessVersion = createHash('sha256').update(JSON.stringify([p.account.id,p.principal.memberId,p.principal.role,
    p.account.access,p.account.subscription,addons,policyGrants])).digest('hex');
  return { ...row, areas, actions, tools, roleKey:p.principal.role, accessVersion };
}
async function scopedReport(
  db: PoolClient,
  p: TrustedPolicyContext,
  input: ReportInput,
  aggregate: string,
  groupByCurrency = false
) {
  try {
    const source = await buildScopedReportSource(db, p, input);
    return (
      await db.query(
        `SELECT ${aggregate} FROM (${source.sql}) permitted ${groupByCurrency ? 'GROUP BY currency' : ''}`,
        source.values
      )
    ).rows;
  } catch (e) {
    if (e instanceof TeamError && e.code === 'FORBIDDEN') return null;
    throw e;
  }
}
async function daySummary(db: PoolClient, p: TrustedPolicyContext, day: string, tomorrow: string) {
  if (!dispatchAccess(p).schedule) return null;
  const visits = (
    await schedule(db, p, { fromDay: day, toDay: tomorrow }, { kinds: ['visit'], google: false })
  ).filter((x) => x.state !== 'cancelled');
  const today = visits.filter((x) => x.day === day),
    next = visits.filter((x) => x.day === tomorrow);
  const resources = await dispatchResources(db, p);
  const timerScope = grantedScope(p.grants, 'timesheets', 'read');
  const live = timerScope
    ? (
        await db.query<{ id: string }>(
          `SELECT DISTINCT schedule_item_id id FROM time_entries
    WHERE tenant_id=$1 AND schedule_item_id=ANY($2::uuid[]) AND ended_at IS NULL AND
    ($3='all' OR member_id=$4)`,
          [p.account.id, today.map((x) => x.id), timerScope, p.principal.memberId]
        )
      ).rows
    : [];
  const started = new Set(live.map((x) => x.id)),
    now = Date.parse(p.asOf);
  const state = (v: (typeof today)[number]) =>
    v.state === 'completed'
      ? 'done'
      : started.has(v.id)
        ? 'inProgress'
        : v.endsAt && Date.parse(v.endsAt) < now
          ? 'late'
          : 'upcoming';
  const counts = { done: 0, inProgress: 0, late: 0, upcoming: 0 };
  for (const visit of today) counts[state(visit)]++;
  const crew = resources.members.flatMap((m) => {
    const assigned = today.filter((x) => x.memberIds.includes(m.id));
    if (!assigned.length) return [];
    const current =
      assigned.find((x) => state(x) === 'inProgress') ??
      assigned.find((x) => state(x) === 'late') ??
      assigned.find((x) => state(x) === 'upcoming');
    return [
      {
        id: m.id,
        name: m.name,
        total: assigned.length,
        done: assigned.filter((x) => state(x) === 'done').length,
        current: current?.title ?? null,
        status: current ? state(current) : 'done',
      },
    ];
  });
  return {
    ...counts,
    people: crew.length,
    crew,
    tomorrow: next.length,
    unassigned: next.filter((x) => !x.memberIds.length).length,
    showTimers: Boolean(timerScope),
  };
}
async function home(db: PoolClient, p: TrustedPolicyContext, includeProfit: boolean) {
  const { day, tomorrow, week, hour, currency } = (
    await db.query(
      `SELECT d::text AS "day",(d+1)::text tomorrow,
    (d-(extract(isodow FROM d)::int-week_start+7)%7)::text week,extract(hour FROM local_time)::int AS "hour",currency
    FROM (SELECT ($2::timestamptz AT TIME ZONE timezone) local_time,($2::timestamptz AT TIME ZONE timezone)::date d,
    week_start,currency FROM tenants WHERE id=$1) bounds`,
      [p.account.id, p.asOf]
    )
  ).rows[0];
  const admin = ['owner', 'admin'].includes(p.principal.role ?? '');
  const can = (r: string, a: string) => grantedScope(p.grants, r, a) === 'all';
  let setup = null;
  if (
    p.account.access === 'open' &&
    p.account.subscription &&
    p.account.subscription.status !== 'ended' &&
    admin &&
    ['clients', 'quotes', 'pricing', 'payments'].every((r) => can(r, 'read')) &&
    can('settings', 'configure')
  ) {
    const readiness = (
      await db.query(
        `SELECT TRUE account,length(btrim(display_name))>0 business,
      EXISTS(SELECT FROM catalog_items WHERE tenant_id=t.id) pricebook,
      EXISTS(SELECT FROM clients WHERE tenant_id=t.id AND archived_at IS NULL) clients,
      EXISTS(SELECT FROM members WHERE tenant_id=t.id AND id<>$2 AND state IN('active','invited')) crew,
      EXISTS(SELECT FROM payment_gateways WHERE tenant_id=t.id AND enabled AND country=t.country
        AND credential_ref NOT LIKE 'simulator:%') payments,
      EXISTS(SELECT FROM quotes WHERE tenant_id=t.id AND issued_at IS NOT NULL) quote,
      t.id AS "tenantId",
      EXISTS(SELECT FROM business_profiles p JOIN social_accounts a ON (a.tenant_id,a.id)=(p.tenant_id,p.social_account_id)
             WHERE p.tenant_id=t.id AND p.verification_state='verified' AND p.review_url IS NOT NULL AND a.revoked_at IS NULL) reviews,
      EXISTS(SELECT FROM accounting_connections c JOIN members m ON (m.tenant_id,m.id)=(c.tenant_id,c.authorized_by)
             WHERE c.tenant_id=t.id AND c.active AND m.state='active') accounting,
      (EXISTS(SELECT 1 FROM field_push_subscriptions WHERE tenant_id=t.id) OR
       EXISTS(SELECT 1 FROM access_sessions WHERE tenant_id=t.id AND device_ref IN ('fieldwork-ios','fieldwork-android','fieldwork-mobile')
              AND refresh_expires_at IS NOT NULL)) mobile,
      EXISTS(SELECT FROM payment_gateways WHERE tenant_id=t.id AND country=t.country AND enabled
             AND provider='stripe_connect' AND onboarding_state='active') AS "stripePayments",
      (EXISTS(SELECT FROM quotes WHERE tenant_id=t.id AND reverted_at IS NULL) OR
       EXISTS(SELECT FROM jobs WHERE tenant_id=t.id)) AS "firstWork"
      FROM tenants t WHERE t.id=$1`,
        [p.account.id, p.principal.memberId]
      )
    ).rows[0];
    const steps = [readiness.business, readiness.clients, readiness.pricebook, readiness.stripePayments,
      readiness.reviews, readiness.accounting, readiness.mobile, readiness.firstWork];
    setup = { ...readiness, completedSteps: steps.filter(Boolean).length, totalSteps: steps.length };
  }
  const count = async (dataset: string, status: string) => {
    const rows = await scopedReport(db, p, { dataset, status, columns: ['id'] }, 'count(*)::int n');
    return rows?.[0].n ?? null;
  };
  const requests = await count('requests', 'new'),
    quotes = await count('quote-conversion', 'awaiting_response');
  const timesheets = can('timesheets', 'approve') ? await count('timesheets', 'stopped') : null;
  let money = null,
    overdue = null;
  if (can('pricing', 'read')) {
    const invoices = await scopedReport(
      db,
      p,
      {
        dataset: 'invoices',
        from: week,
        to: day,
        columns: ['currency', 'status', 'amountMinor', 'outstandingMinor'],
      },
      `currency,coalesce(sum("amountMinor"::numeric) FILTER(WHERE status IN ('issued','paid','written_off')),0)::text invoiced,
      coalesce(sum("outstandingMinor"::numeric) FILTER(WHERE status='issued'),0)::text owed`,
      true
    );
    const received = await scopedReport(
      db,
      p,
      { dataset: 'payment-transactions', from: week, to: day, columns: ['currency', 'amountMinor'] },
      `currency,coalesce(sum("amountMinor"::numeric),0)::text collected`,
      true
    );
    if (invoices && received) {
      const currencies = new Set([
        currency,
        ...invoices.map((r) => r.currency),
        ...received.map((r) => r.currency),
      ]);
      money = [...currencies].map((c) => ({
        currency: c,
        invoiced: '0',
        owed: '0',
        collected: '0',
        ...invoices.find((r) => r.currency === c),
        ...received.find((r) => r.currency === c),
      }));
    }
    const late = await scopedReport(
      db,
      p,
      { dataset: 'aged-receivables', to: day, columns: ['daysOverdue'] },
      'count(*) FILTER (WHERE "daysOverdue">0)::int n'
    );
    overdue = late?.[0].n ?? null;
  }
  return {
    day,
    tomorrowDay: tomorrow,
    hour,
    work: await daySummary(db, p, day, tomorrow),
    profitFlags: includeProfit ? await liveProfitFlags(db, p, day) : [],
    requests,
    quotes,
    overdue,
    timesheets,
    money,
    setup,
  };
}
// GraphQL siblings share one request context. A new refresh always repeats authorization.
const requestSnapshots = new WeakMap<ApiContext, ReturnType<typeof home>>();
function requestsProfitFlags(info: GraphQLResolveInfo) {
  // A second alias can request flags even when the first alias only needs crew or currency.
  const { schema, fragments, variableValues } = info;
  const siblings = collectFields(schema, fragments, variableValues, info.parentType, info.operation.selectionSet);
  const homes = [...siblings.values()].flat().filter((field) => field.name.value === info.fieldName);
  const type = getNamedType(info.returnType);
  if (!isObjectType(type)) return false;
  const children = collectSubfields(schema, fragments, variableValues, type, homes);
  return [...children.values()].some((fields) => fields[0]?.name.value === 'profitFlags');
}

function homeSnapshot(ctx: ApiContext, info: GraphQLResolveInfo) {
  let snapshot = requestSnapshots.get(ctx);
  if (!snapshot) {
    const includeProfit = requestsProfitFlags(info);
    snapshot = withStaffContext(ctx, 'read-snapshot', (db, policy) => home(db, policy, includeProfit));
    requestSnapshots.set(ctx, snapshot);
  }
  return snapshot;
}

async function invoiceLines(db: PoolClient, tenant: string, invoice: string) {
  return (await db.query(`SELECT description,quantity::text quantity,unit_price_minor::text AS "unitPriceMinor",
    net_minor::text AS "totalMinor" FROM invoice_lines WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY sequence`, [tenant,invoice])).rows;
}
export const workspaceHomeResolvers = {
  Mutation: {
    reviewOfficeRoutes: (_:unknown,{input,expectedOrder}:{input:Parameters<typeof optimizeAnytimeRoutes>[2];expectedOrder?:string},ctx:ApiContext)=>
      withStaffContext(ctx,true,async(db,policy)=>{
        await db.query('SAVEPOINT route_review');
        const routes=await optimizeAnytimeRoutes(db,policy,input);
        const order=createHash('sha256').update(JSON.stringify(routes.map(r=>[r.memberId,r.day,r.stops.map(s=>[s.visitId,s.pin])]))).digest('hex');
        if(expectedOrder==null) await db.query('ROLLBACK TO SAVEPOINT route_review');
        else if(order!==expectedOrder) throw new GraphQLError('The proposed stops changed. Preview the route again.');
        return {routes,order};
      }).catch(officeError),
    replaceOfficeWorker: (_:unknown,{input}:{input:{commandId:string;itemId:string;expectedVersion:number;memberIds:string[];overrideSkillCheck?:boolean}},ctx:ApiContext)=>
      withStaffContext(ctx,true,async(db,policy)=>{
        const [updated]=await changeSchedule(db,policy,'OPS043',{commandId:input.commandId,changes:[input]});
        const crew=await db.query('SELECT FROM schedule_crews WHERE tenant_id=$1 AND schedule_item_id=$2',[policy.account.id,input.itemId]);
        if(crew.rowCount) throw new GraphQLError('Edit the named crew in Job Team before replacing this assignment.');
        return updated;
      }).catch(officeError),
    previewOfficeInvoice: (_:unknown, {input}:{input:Parameters<typeof staffIssueInvoice>[2]}, ctx:ApiContext) =>
      withStaffContext(ctx,true,async(db,policy) => {
        const viewer=await financialViewer(db,{actor:ctx.actor,policy});
        // Preview the actual posting, including membership discounts and applied credits.
        // Roll back its number, ledger, outbox and receipt together before returning.
        await db.query('SAVEPOINT invoice_preview');
        try {
          const issued=await staffIssueInvoice(db,viewer,input);
          const totals=(await db.query(`SELECT subtotal_minor::text AS "subtotalMinor",discount_minor::text AS "discountMinor",
            tax_minor::text AS "taxMinor",total_minor::text AS "totalMinor" FROM invoices WHERE tenant_id=$1 AND id=$2`,
            [ctx.actor.tenantId,issued.id])).rows[0];
          return {...totals,outstandingMinor:issued.outstandingMinor,depositMinor:(BigInt(issued.totalMinor)-BigInt(issued.outstandingMinor)).toString(),
            lines:await invoiceLines(db,ctx.actor.tenantId,issued.id)};
        } finally { await db.query('ROLLBACK TO SAVEPOINT invoice_preview'); }
      }).catch(officeError),
  },
  Query: {
    officeInvoiceLines: (_:unknown,{invoiceId}:{invoiceId:string},ctx:ApiContext) =>
      withStaffContext(ctx,'read-snapshot',async(db,policy)=>{
        const viewer=await financialViewer(db,{actor:ctx.actor,policy});
        const visible=await financialInvoicePage(db,viewer,{first:1,status:'all'},invoiceId);
        if(!visible.items.length) throw new GraphQLError('Invoice unavailable.');
        return invoiceLines(db,ctx.actor.tenantId,invoiceId);
      }).catch(officeError),
    workJobCurrency: (_:unknown,{jobId}:{jobId:string},ctx:ApiContext) =>
      withStaffContext(ctx,false,async(db,policy)=>(await workJob(db,{actor:ctx.actor,policy},jobId)).row.currency).catch(officeError),
    depotCoordinates: async (_:unknown,{address}:{address:string},ctx:ApiContext)=>{
      const query=address.trim();
      if(!query || query.length>500) throw new GraphQLError('Enter a depot address.');
      const saved=await withStaffContext(ctx,false,async(db,p)=>{
        if(!dispatchAccess(p).optimize)throw new GraphQLError('Route planning unavailable.');
        const {rows}=await db.query(`SELECT DISTINCT ST_Y(location::geometry) latitude,ST_X(location::geometry) longitude FROM properties
          WHERE tenant_id=$1 AND location IS NOT NULL AND archived_at IS NULL AND lower($2) IN(lower(address_line),
            lower(concat_ws(', ',address_line,city)),lower(concat_ws(', ',address_line,city,region,postal_code))) LIMIT 2`,[p.account.id,query]);
        if(rows.length>1)throw new GraphQLError('Include the city or enter coordinates to identify the depot.');
        return rows[0];
      });
      if(saved)return saved;
      const key=process.env.GOOGLE_ROUTES_API_KEY;
      if(!key)throw new GraphQLError('Address not found among mapped properties. Enter a coordinate override or configure Google geocoding.');
      const url=new URL('https://maps.googleapis.com/maps/api/geocode/json');
      url.searchParams.set('address',query);url.searchParams.set('key',key);
      const response=await fetch(url,{signal:AbortSignal.timeout(5000)});
      const result=await response.json() as {status:string;results:{partial_match?:boolean;geometry:{location:{lat:number;lng:number}}}[]};
      if(!response.ok || result.status!=='OK' || result.results.length!==1 || result.results[0].partial_match)
        throw new GraphQLError('No exact depot match. Refine the address or enter coordinates.');
      const {lat,lng}=result.results[0].geometry.location;
      return {latitude:lat,longitude:lng};
    },
    officePaymentStatus: (_:unknown,_args:unknown,ctx:ApiContext) => withStaffContext(ctx,false,async(db,p)=>{
      if (!grantedScope(p.grants,'invoices','create') && !grantedScope(p.grants,'payments','read'))
        throw new GraphQLError('Payment settings unavailable.');
      const {rows}=await db.query(`SELECT g.provider,g.country,g.credential_ref LIKE 'simulator:%' simulator,
        g.ach_transaction_limit_minor IS NOT NULL ach FROM payment_gateways g JOIN tenants t ON t.id=g.tenant_id
        WHERE g.tenant_id=$1 AND g.country=t.country AND g.enabled AND g.provider IN('stripe_connect','stripe','square','authorize_net','paypal_express')`,[p.account.id]);
      const live=rows.filter(g=>!g.simulator), available=live.length ? live : rows.filter(()=>process.env.NODE_ENV!=='production');
      return {tenantId:p.account.id,status:live.length?'active':rows.length?'simulator':'not configured',card:available.length>0,
        ach:available.some(g=>g.ach && g.country==='US' && ['stripe','stripe_connect'].includes(g.provider)),
        tap:available.some(g=>g.provider==='stripe_connect' && ['US','CA'].includes(g.country))};
    }),
    jobProfitFlag: (_:unknown,{jobId}:{jobId:string},ctx:ApiContext)=>withStaffContext(ctx,false,async(db,p)=>(await liveProfitFlags(db,p,undefined,jobId))[0] ?? null),
    staffWorkspaceIdentity: (_: unknown, _a: unknown, c: ApiContext) => withStaffContext(c, false, identity),
    staffWorkspaceHome: async (_: unknown, page: HomePage, ctx: ApiContext, info: GraphQLResolveInfo) => {
      if (!validHomePage(page))
        throw new GraphQLError('Choose a page of 1 to 100 rows and a nonnegative offset.', {
          extensions: { code: 'INVALID_INPUT' },
        });
      const result = await homeSnapshot(ctx, info);
      const crewOffset = page.crewOffset ?? 0, moneyOffset = page.moneyOffset ?? 0;
      const work = result.work && page.crewLimit != null
        ? { ...result.work, crew: result.work.crew.slice(crewOffset, crewOffset + page.crewLimit) }
        : result.work;
      const money = result.money && page.moneyLimit != null
        ? result.money.toSorted((a, b) => a.currency.localeCompare(b.currency))
            .slice(moneyOffset, moneyOffset + page.moneyLimit)
        : result.money;
      return { ...result, work, money, moneyCount: result.money?.length ?? null };
    },
  },
};
