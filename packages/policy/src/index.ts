import authorization from '../../../architecture/authorization.json' with {type:'json'};
import entitlements from '../../../architecture/entitlements.json' with {type:'json'};
import manifest from '../../../parity-manifest.json' with {type:'json'};
import {commercialFacts, grantedScope} from './facts.ts';
import type {Evidence, Grant, PolicyDecision, PolicyRequest, Role, Scope, Target, TrustedPolicyContext} from './types.ts';
export type * from './types.ts';
export {commercialFacts, grantedScope} from './facts.ts';

type Path = {principal:string; surfaces:string[]; guards:string[]; projection:string; roleCeiling?:string[]};
type Binding = {rule:string; resource:string; action:string; scopeClass:string; guards:string[]; paths:Path[]; namedPaths?:Readonly<Record<string,Path>>;
  additionalGrants:{resource:string; action:string; scope:string; for:string[]}[]};
const bindings: Readonly<Record<string,Binding>> = authorization.bindings;
const offers: Readonly<Record<string,{anyTenancyOffer:string[][]; requiresAll:string[]}>> = entitlements.features;
const operations = new Map(manifest.features.map(f=>[f.id, new Set(f.api.map(op=>op.startsWith('Mutation.') ? 'write' : 'read'))]));
const operationNames = new Map(manifest.features.map(f=>[f.id,new Set(f.api.map(op=>op.split('.')[1]))]));
const validRoles: readonly Role[] = ['owner','admin','manager','crew_lead','senior_field_crew','field_crew'];
const issued = new WeakMap<object,{transaction:object; at:string}>();
const memberKinds = new Set(['member','member_voice']);
const denial = (reason:string):PolicyDecision => ({allowed:false,reason});
const future = (expires:string|undefined, at:string) => !!expires && Date.parse(expires)>Date.parse(at);

function inScope(ctx:TrustedPolicyContext, target:Target, scope:Scope, scopeClass:string):boolean {
  const p=ctx.principal, subject=p.memberId ?? p.id;
  if (target.tenantId !== ctx.account.id || target.tenantId !== p.tenantId) return false;
  if (scopeClass === 'tenant' && memberKinds.has(p.kind) && scope !== 'all') return false;
  if (scopeClass === 'location') {
    if (!p.locationIds?.length || (!target.collection && !target.locationId)) return false;
    if (target.locationId && !p.locationIds.includes(target.locationId)) return false;
  }
  if (p.targetIds && !target.collection && !p.targetIds.includes(target.id)) return false;
  if (memberKinds.has(p.kind) && scopeClass === 'self') return target.ownerId === subject || target.id === subject;
  if (target.collection) return true; // The caller must compile the returned tenant + scope + subject filter.
  if (scope === 'all') return true;
  const own=target.ownerId === subject || target.id === subject;
  if (scope === 'own') return own;
  const assigned=own || target.memberIds?.includes(subject) === true;
  if (scope === 'assigned') return assigned;
  return assigned || (target.crewIds ?? []).some(id=>p.crewIds?.includes(id));
}

function canSeeField(field:string, projection:string, ctx:TrustedPolicyContext, request:PolicyRequest):boolean {
  const fields=request.target.fields;
  if (!fields || !Object.hasOwn(fields,field)) return false;
  const category=fields[field];
  if (category === 'credential') return false;
  const permittedFieldGrant=(grants:readonly Grant[], resource:string, action:string)=>{
    const scope=grantedScope(grants,resource,action);
    return !!scope && (!request.target.collection || scope==='all') && inScope(ctx,request.target,scope,'parent');
  };
  switch(projection) {
    case 'public': return category === 'public';
    case 'credentials': return category === 'public';
    case 'portal': return category === 'public' || category === 'client' || (category === 'price' && request.target.showCustomerPrice === true);
    case 'central': return category === 'aggregate' || category === 'public';
    case 'books': return ['financial','price','client','public','aggregate'].includes(category);
    case 'support': return ['client','public'].includes(category);
    case 'staff':
    case 'machine':
    case 'mcp': {
      const grants=memberKinds.has(ctx.principal.kind) ? ctx.grants : ctx.principal.authorizer?.active ? ctx.principal.authorizer.grants : ctx.grants;
      if (category === 'price') return permittedFieldGrant(grants,'pricing','read');
      if (category === 'cost') return projection === 'staff' && permittedFieldGrant(grants,'margin','read');
      if (category === 'financial') return permittedFieldGrant(grants,'ledger','read') || permittedFieldGrant(grants,'payments','reconcile');
      if (projection === 'mcp' && category === 'internal') return false;
      return ['public','client','internal','aggregate'].includes(category);
    }
    default: return false;
  }
}

function checkGuard(name:string, ctx:TrustedPolicyContext, req:PolicyRequest, binding:Binding, path:Path,
    scope:Scope, facts:ReadonlySet<string>):boolean {
  const e=ctx.evidence ?? {},p=ctx.principal,t=req.target;
  const isMember=memberKinds.has(p.kind);
  const isAdmin = facts.has('actor.admin');
  const delegation=(purpose:string)=>e.delegated?.active===true && e.delegated.tenantId===p.tenantId &&
    e.delegated.targetId===t.id && e.delegated.purpose===purpose && future(e.delegated.expiresAt,ctx.asOf);
  const nested=(kind:NonNullable<Evidence['nestedChecks']>[number]['kind'])=>{
    const results=(e.nestedChecks ?? []).filter(item=>item.kind===kind);
    const required=(e.requiredChecks ?? []).filter(item=>item.kind===kind);
    if (!required.length || required.length!==results.length) return false;
    return required.every(expected=>results.some(({decision:d})=>{
      const proof=issued.get(d);
      return d.allowed && proof?.transaction===(ctx.transaction ?? ctx) && proof.at===ctx.asOf &&
        d.featureId===expected.featureId && d.targetId===expected.targetId && d.tenantId===p.tenantId &&
        (d.principalId===p.id || d.principalId===p.authorizer?.memberId) && d.featureId!==req.featureId;
    }));
  };
  const challenge=(purpose:'reset'|'portal'|'payment_owner')=>e.challenge?.purpose===purpose && e.challenge.principalId===p.id &&
    e.challenge.targetId===t.id && !e.challenge.consumed && e.challenge.attemptsRemaining>0 && future(e.challenge.expiresAt,ctx.asOf);
  switch(name) {
    case 'tenant.active': return ctx.account.access==='open' && facts.has('plan.active');
    case 'transport.secure': return ctx.transport==='tls' || ctx.transport==='authenticated_service';
    case 'authorization.current': return p.active===true && future(p.expiresAt,ctx.asOf) && p.tenantId===ctx.account.id;
    case 'record.scope': return inScope(ctx,t,scope,binding.scopeClass);
    case 'projection.apply':
    case 'profile.field_grants': return Object.hasOwn(authorization.projections,path.projection);
    case 'member.active': return isMember && p.active && !!p.role && validRoles.includes(p.role);
    case 'member.owner': return isMember && p.role==='owner';
    case 'member.admin': return isAdmin && (isMember || p.kind==='mcp_application');
    case 'policy.settings': return isMember && isAdmin;
    case 'portal.ownership': return !!p.customerId && p.customerId===t.customerId && t.clientVisible===true;
    case 'portal.writable': return p.kind==='portal_customer' && !!p.customerId;
    case 'preview.read_only': return p.kind==='portal_preview' && req.operation==='read';
    case 'portal.activate': return p.kind==='portal_challenge' && challenge('portal');
    case 'otp.single_use': return challenge(p.kind==='password_recovery' ? 'reset' : p.kind==='portal_challenge' ? 'portal' : 'payment_owner');
    case 'public.form': return e.publicLink?.tenantId===ctx.account.id && e.publicLink.targetId===t.id && e.publicLink.published && e.publicLink.signingKeyVerified;
    case 'nonmember.no_export': return binding.resource!=='exports' && path.projection!=='staff';
    case 'input.guard': return (req.inputFields ?? []).every(key=>t.allowedInputs?.includes(key)===true);
    case 'record.transition': return req.operation==='read' || (!!e.transition && e.transition.permitted &&
      e.transition.expected.length>0 && e.transition.expected===e.transition.current);
    case 'recovery.safe': return p.kind==='password_recovery' && challenge('reset');
    case 'agent.scoped': return p.kind==='receptionist_agent' && delegation('receptionist') && !!p.featureScopes?.includes(req.featureId);
    case 'app.intersection': return p.authorizer?.active===true && !!p.featureScopes?.includes(req.featureId) &&
      (p.kind==='mcp_application' ? p.authorizer.role==='admin' || p.authorizer.role==='owner' : nested('connector'));
    case 'mcp.allowlist': {
      if (!e.tool || p.kind!=='mcp_application') return false;
      const allowed:Record<string,string[]>={'AP-088':['search_clients','search_properties','search_requests','search_quotes','search_jobs','search_invoices'],
        'AP-089':['upsert_client','upsert_property','create_request'],'AP-090':['create_quote']};
      const {name,mode}=e.tool;
      const toolGrants:Record<string,[string,string]> = {
        search_clients:['clients','read'],search_properties:['properties','read'],search_requests:['requests','read'],
        search_quotes:['quotes','read'],search_jobs:['jobs','read'],search_invoices:['invoices','read'],
        upsert_client:['clients',mode==='create'?'create':'edit'],upsert_property:['properties',mode==='create'?'create':'edit'],
        create_request:['requests','create'],create_quote:['quotes','create']
      };
      const requiredGrant=toolGrants[name];
      if (!requiredGrant || !p.authorizer || !grantedScope(p.authorizer.grants,...requiredGrant)) return false;
      if ((name.startsWith('create_') && mode!=='create') || (name.startsWith('search_') && mode!=='lookup') ||
          (name.startsWith('upsert_') && mode==='lookup')) return false;
      if (name==='create_quote' && !(e.requiredChecks ?? []).some(c=>c.kind==='ai_command' && c.featureId==='FIN-001' && c.targetId===t.id)) return false;
      return allowed[req.featureId]?.includes(e.tool.name)===true && e.tool.permittedOperations.includes(e.tool.name) &&
        nested('ai_command') && !(req.inputFields ?? []).some(key=>/(^|[._])(unit_?cost|margin|markup|delete|archive)([._]|$)/i.test(key));
    }
    case 'worker.lineage': return p.kind==='worker' && !!e.worker?.eventId && e.worker.tenantId===p.tenantId &&
      e.worker.featureId===req.featureId && e.worker.targetId===t.id && e.worker.initiatorActive && !e.worker.duplicate;
    case 'books.assignment': return p.kind==='bookkeeper' && delegation('bookkeeping');
    case 'operator.case': return p.kind==='support_operator' && delegation('support_case');
    case 'central.membership': return !!t.locationId && !!p.locationIds?.includes(t.locationId) &&
      (p.kind==='central_admin' || p.kind==='central_analyst' || p.kind==='worker') && facts.has('contract.central');
    case 'payments.fresh_step_up': return p.role==='owner' && challenge('payment_owner');
    case 'finance.lock': return e.payment?.transitionAllowed===true && e.payment.postedImmutable===true;
    case 'payroll.lock': return e.payroll?.periodTenantId===t.tenantId && !e.payroll.locked;
    case 'comms.consent': return !!e.communication?.purposeAllowed && !e.communication.optedOut && e.communication.verifiedSender;
    case 'pipeline.prerequisites': return isAdmin || (isMember && binding.additionalGrants.some(g=>g.for.includes('member_below_admin')));
    case 'price.protected': return facts.has('actor.pricing');
    case 'margin.protected': return !!grantedScope(ctx.grants,'margin','read');
    case 'media.parent': return nested('parent_media');
    case 'export.snapshot': return e.exportTicket?.targetId===t.id && e.exportTicket.requesterId===p.id &&
      future(e.exportTicket.expiresAt,ctx.asOf) && nested('export');
    case 'report.sources': return nested('source');
    case 'ai.business': {
      if (!isAdmin) return false;
      // The wrapper verifies each underlying command. A nested voice command
      // itself checks its normal entitlement, exact operation, record and role.
      if (req.featureId==='AP-083') {
        const tool=e.tool;
        return !!tool && tool.permittedOperations.includes(tool.name) && nested('ai_command') &&
          (e.requiredChecks ?? []).filter(c=>c.kind==='ai_command').every(c=>(operationNames.get(c.featureId)?.has(tool.name) || namedOperations[tool.name]?.feature===c.featureId));
      }
      if (['AP-081','AP-084'].includes(req.featureId)) return nested('source') || nested('ai_command');
      if (req.featureId==='AP-082') return !e.tool || nested('ai_command');
      return p.kind==='member_voice' && !!e.tool && operationNames.get(req.featureId)?.has(e.tool.name)===true &&
        e.tool.permittedOperations.includes(e.tool.name) && (req.operation==='read' ? e.tool.mode==='lookup' : e.tool.mode!=='lookup');
    }
    case 'ai.support': return !e.tool && !(e.nestedChecks?.length);
    case 'actor.self': return p.id===t.ownerId || p.memberId===t.ownerId && !!p.memberId || p.id===t.id ||
      (req.featureId==='EXT-010' && isAdmin && delegation('team_invitation'));
    case 'scope.replay_commands': return nested('field_change');
    case 'calculation.pre_tax': return e.royalty?.preTax===true && !!t.locationId && e.royalty.locationId===t.locationId;
    case 'acting.two_party': return isMember && !!t.customerId && e.customerConsent?.customerId===t.customerId &&
      e.customerConsent.targetId===t.id && e.customerConsent.signed;
    case 'preview.authorize': return isMember && !!grantedScope(ctx.grants,'clients','read') && !!t.customerId;
    case 'connector.source': {
      if (isMember && isAdmin && (req.featureId==='FIN-081' || req.featureId==='FIN-088')) {
        const install=e.pendingConnection;
        const vendor=req.featureId==='FIN-081' ? 'qbo' : 'xero';
        return install?.provider===vendor && install.targetId===t.id && install.tenantId===t.tenantId &&
          install.memberId===(p.memberId ?? p.id) && future(install.expiresAt,ctx.asOf) && install.scopes.length>0;
      }
      return nested('connector');
    }
    default: return false;
  }
}

/** Authorize one concrete command or read. Build context and target on the server,
 * and apply the returned filter and field paths before loading/serializing results. */
interface NamedOperation {principal?:'member'|'portal_customer'|'worker';feature:string; operation:'read'|'write'; resource:string; action:string; scopeClass:string}
const namedOperations:Readonly<Record<string,NamedOperation>> = Object.freeze({
  readCommercialProjects:{principal:'member',feature:'OPS001',operation:'read',resource:'projects',action:'read',scopeClass:'tenant'},
  editCommercialProjects:{principal:'member',feature:'OPS001',operation:'write',resource:'projects',action:'edit',scopeClass:'tenant'},
  readProjectWip:{principal:'member',feature:'OPS001',operation:'read',resource:'projects',action:'read',scopeClass:'tenant'},
  readCallQa:{principal:'member',feature:'OPS001',operation:'read',resource:'call_qa',action:'read',scopeClass:'member'},
  editCallQa:{principal:'member',feature:'OPS001',operation:'write',resource:'call_qa',action:'edit',scopeClass:'tenant'},
  readReplenishment:{principal:'member',feature:'OPS001',operation:'read',resource:'replenishment',action:'read',scopeClass:'tenant'},
  editReplenishment:{principal:'member',feature:'OPS001',operation:'write',resource:'replenishment',action:'edit',scopeClass:'tenant'},
  readInventory:{principal:'member',feature:'OPS001',operation:'read',resource:'inventory',action:'read',scopeClass:'stock'},
  editInventory:{principal:'member',feature:'OPS001',operation:'write',resource:'inventory',action:'edit',scopeClass:'stock'},
  configureInventory:{principal:'member',feature:'OPS001',operation:'write',resource:'inventory',action:'configure',scopeClass:'tenant'},
  readVoip:{principal:'member',feature:'OPS001',operation:'read',resource:'voip',action:'read',scopeClass:'tenant'},
  editVoip:{principal:'member',feature:'OPS001',operation:'write',resource:'voip',action:'edit',scopeClass:'tenant'},
  configureVoip:{principal:'member',feature:'OPS001',operation:'write',resource:'voip',action:'configure',scopeClass:'tenant'},
  businessUnits:{feature:'OPS001',operation:'read',resource:'business_units',action:'read',scopeClass:'tenant'},
  configureBusinessUnits:{feature:'OPS001',operation:'write',resource:'business_units',action:'configure',scopeClass:'tenant'},
  divisionalPnl:{feature:'OPS001',operation:'read',resource:'business_units',action:'read',scopeClass:'tenant'},
  memberSkills:{feature:'OPS001',operation:'read',resource:'dispatch_pro',action:'read',scopeClass:'crew'},
  capacityBuckets:{feature:'OPS001',operation:'read',resource:'dispatch_pro',action:'read',scopeClass:'tenant'},
  dispatchPro:{feature:'OPS001',operation:'read',resource:'dispatch_pro',action:'read',scopeClass:'crew'},
  editDispatchPro:{feature:'OPS001',operation:'write',resource:'dispatch_pro',action:'edit',scopeClass:'tenant'},
  configureDispatchPro:{feature:'OPS001',operation:'write',resource:'dispatch_pro',action:'configure',scopeClass:'tenant'},
  readCommissions:{principal:'member',feature:'OPS001',operation:'read',resource:'commissions',action:'read',scopeClass:'commission'},
  configureCommissions:{principal:'member',feature:'OPS001',operation:'write',resource:'commissions',action:'configure',scopeClass:'tenant'},
  readJobChangeOrders:{feature:'OPS001',operation:'read',resource:'change_orders',action:'read',scopeClass:'job'},
  editJobChangeOrders:{feature:'OPS001',operation:'write',resource:'change_orders',action:'edit',scopeClass:'job'},
  readMemberships:{feature:'OPS001',operation:'read',resource:'memberships',action:'read',scopeClass:'tenant'},
  editMemberships:{feature:'OPS001',operation:'write',resource:'memberships',action:'edit',scopeClass:'tenant'},
  configureMemberships:{feature:'OPS001',operation:'write',resource:'memberships',action:'configure',scopeClass:'tenant'},
  listPropertyEquipment:{feature:'OPS001',operation:'read',resource:'equipment',action:'read',scopeClass:'property'},
  editPropertyEquipment:{feature:'OPS001',operation:'write',resource:'equipment',action:'edit',scopeClass:'property'},
  myReceptionistCallback:{principal:'member',feature:'AP-077',operation:'read',resource:'receptionist',action:'callback',scopeClass:'conversation'},
  manageOriginalSharedMember:{principal:'member',feature:'FR-02',operation:'write',resource:'team',action:'configure',scopeClass:'tenant'},
  ...Object.fromEntries(Object.entries({client:'clients',request:'requests',quote:'quotes',job:'jobs',visit:'schedule',assessment:'schedule',invoice:'invoices'}).map(([kind,resource])=>['fieldParent.'+kind,{feature:'OPS001',operation:'read',resource,action:'read',scopeClass:kind}])),
  ...Object.fromEntries(['clients','properties','jobs','schedule','invoices','requests','quotes','ledger','pricing','comms','timesheets','expenses','audit_deletions','memberships','commissions','equipment','inventory','voip'].map(resource=>['reportSource.'+resource,{feature:'OPS001',operation:'read',resource,action:'read',scopeClass:'report'}])),
  'reportSource.checklists':{feature:'OPS001',operation:'read',resource:'checklists',action:'complete',scopeClass:'report'},
  'reportSource.waypoints':{feature:'OPS001',operation:'read',resource:'timesheets',action:'read',scopeClass:'time'},
  ...Object.fromEntries(Object.entries({'OPS119':'create','OPS120':'publish','OPS121':'refresh'}).map(([feature,action])=>['readCustomReport.'+feature,{feature,operation:'read',resource:'custom_reports',action,scopeClass:'tenant'}])),
  editFieldExpense:{feature:'OPS098',operation:'write',resource:'expenses',action:'edit',scopeClass:'expense'},
  uploadLibraryAsset:{feature:'AP-108',operation:'write',resource:'media',action:'create',scopeClass:'media'},
  myFieldMentions:{feature:'OPS071',operation:'read',resource:'notes',action:'acknowledge',scopeClass:'self'},
  noteReaders:{feature:'OPS070',operation:'read',resource:'notes',action:'edit',scopeClass:'parent'},
  checklistExport:{feature:'OPS077',operation:'read',resource:'checklists',action:'share',scopeClass:'visit'},
  readFieldNotes:{feature:'OPS068',operation:'read',resource:'notes',action:'read',scopeClass:'parent'},
  chooseChecklistToAssign:{feature:'OPS074',operation:'read',resource:'checklists',action:'assign',scopeClass:'visit'},
  readFieldChecklists:{feature:'OPS073',operation:'read',resource:'checklists',action:'read',scopeClass:'visit'},
  checklistCatalog:{feature:'OPS072',operation:'read',resource:'checklists',action:'configure',scopeClass:'tenant'},
  treatmentChoices:{feature:'OPS079',operation:'read',resource:'chemicals',action:'log',scopeClass:'visit'},
  chemicalCatalog:{feature:'OPS078',operation:'read',resource:'chemicals',action:'configure',scopeClass:'tenant'},
  readCalendarPreferences:{feature:'OPS041',operation:'read',resource:'profile',action:'edit',scopeClass:'self'},
  reorderBacklog:{feature:'OPS039',operation:'write',resource:'schedule',action:'edit',scopeClass:'schedule'},
  masterRoute:{feature:'OPS049',operation:'read',resource:'schedule',action:'edit',scopeClass:'schedule'},
  setDispatchHours:{feature:'OPS124',operation:'write',resource:'settings',action:'configure',scopeClass:'tenant'},
  issueCalendarFeed:{feature:'OPS052',operation:'write',resource:'schedule',action:'read',scopeClass:'self'},
  revokeCalendarFeed:{feature:'OPS052',operation:'write',resource:'schedule',action:'read',scopeClass:'self'},
  createPropertyAddressLookup:{feature:'OPS006',operation:'read',resource:'properties',action:'create',scopeClass:'client'},
  editPropertyAddressLookup:{feature:'OPS008',operation:'read',resource:'properties',action:'edit',scopeClass:'client'},
  customFieldDefinitions:{feature:'OPS018',operation:'read',resource:'settings',action:'configure',scopeClass:'tenant'},
  ...Object.fromEntries(['client','property','quote','job','invoice','member'].flatMap(kind => {
    const resource=kind==='property'?'properties':kind==='member'?'team':kind+'s';
    return (['read','write'] as const).map(operation => [`customFields.${kind}.${operation}`,
      {feature:'OPS019',operation,resource,action:kind==='member'?'configure':operation==='read'?'read':'edit',scopeClass:kind==='member'?'tenant':kind}]);
  })),
  readQuoteGallerySource:{feature:'FIN-023',operation:'read',resource:'media',action:'read',scopeClass:'parent'},
  readInvoiceAttachmentSource:{feature:'OPS-SUP10',operation:'read',resource:'media',action:'read',scopeClass:'parent'},
  listInvoiceReceipts:{feature:'FIN-067',operation:'read',resource:'payments',action:'receipt',scopeClass:'payment'},
  readOwnWebLanguage:{feature:'EXT-009',operation:'read',resource:'profile',action:'edit',scopeClass:'self'},
  assistantSearchProperties:{feature:'OPS001',operation:'read',resource:'properties',action:'read',scopeClass:'client'},
  assistantSearchRequests:{feature:'OPS001',operation:'read',resource:'requests',action:'read',scopeClass:'client'},
  assistantSearchQuotes:{feature:'OPS001',operation:'read',resource:'quotes',action:'read',scopeClass:'quote'},
  assistantSearchJobs:{feature:'OPS001',operation:'read',resource:'jobs',action:'read',scopeClass:'job'},
  assistantSearchInvoices:{feature:'OPS001',operation:'read',resource:'invoices',action:'read',scopeClass:'invoice'},
  createUnlinkedNote:{feature:'OPS001',operation:'write',resource:'notes',action:'create',scopeClass:'self'},
  deleteUnlinkedNote:{feature:'OPS001',operation:'write',resource:'notes',action:'delete',scopeClass:'self'},
  accountingWorkspace:{feature:'OPS124',operation:'read',resource:'accounting',action:'configure',scopeClass:'tenant'},
  configureAccounting:{feature:'OPS124',operation:'write',resource:'accounting',action:'configure',scopeClass:'tenant'},
  accountingInvoiceSource:{feature:'OPS001',operation:'read',resource:'invoices',action:'read',scopeClass:'invoice'},
  accountingItemSource:{feature:'OPS124',operation:'read',resource:'accounting',action:'configure',scopeClass:'tenant'},
  legacyQuickBooksSync:{principal:'worker',feature:'FIN-087',operation:'write',resource:'accounting',action:'sync',scopeClass:'tenant'},
  xeroSyncRecord:{principal:'worker',feature:'FIN-089',operation:'write',resource:'accounting',action:'sync',scopeClass:'tenant'},
  terminalEnrollments:{feature:'OPS124',operation:'read',resource:'settings',action:'configure',scopeClass:'tenant'},
  saveTerminalEnrollment:{feature:'OPS124',operation:'write',resource:'settings',action:'configure',scopeClass:'tenant'},
  revokeTerminalEnrollment:{feature:'OPS124',operation:'write',resource:'settings',action:'configure',scopeClass:'tenant'},
  saveHubSettings:{feature:'OPS124',operation:'write',resource:'settings',action:'configure',scopeClass:'tenant'},
  pricebookServiceEditAccess:{principal:'member',feature:'FIN-020',operation:'read',resource:'margin',action:'edit',scopeClass:'tenant'},
  pricebookAssemblyEditAccess:{principal:'member',feature:'GAP-001',operation:'read',resource:'margin',action:'edit',scopeClass:'tenant'},
  crewClockSettings:{principal:'member',feature:'OPS094',operation:'write',resource:'settings',action:'configure',scopeClass:'tenant'},
  workforceTime:{principal:'member',feature:'OPS082',operation:'read',resource:'timesheets',action:'read',scopeClass:'time'},
  workforcePayroll:{principal:'member',feature:'OPS086',operation:'read',resource:'pay_periods',action:'prepare',scopeClass:'payroll'},
  pricebookCatalog:{principal:'member',feature:'GAP-001',operation:'read',resource:'margin',action:'read',scopeClass:'tenant'},
  quoteImportHistory:{principal:'member',feature:'FIN-027',operation:'read',resource:'quotes',action:'import',scopeClass:'tenant'},
  recurringBillingHistory:{principal:'member',feature:'OPS059',operation:'read',resource:'invoices',action:'read',scopeClass:'job'},
  createServiceJob:{principal:'member',feature:'OPS060',operation:'write',resource:'jobs',action:'create',scopeClass:'client'},
  completeServiceVisit:{principal:'member',feature:'OPS055',operation:'write',resource:'visits',action:'complete',scopeClass:'visit'},
  convertQuoteToJob:{principal:'member',feature:'FIN-001',operation:'write',resource:'jobs',action:'create',scopeClass:'job'},
  reverseOfflinePayment:{principal:'member',feature:'FIN-066',operation:'write',resource:'payments',action:'refund',scopeClass:'payment'},
  quoteCatalogChoices:{principal:'member',feature:'FIN-001',operation:'read',resource:'quotes',action:'create',scopeClass:'client'},
  invoiceImportHistory:{principal:'member',feature:'FIN-050',operation:'read',resource:'invoices',action:'import',scopeClass:'tenant'},
  readConsumerFinancing:{principal:'member',feature:'FIN-075',operation:'read',resource:'financing',action:'apply',scopeClass:'invoice'},
  readHubConsumerFinancing:{principal:'portal_customer',feature:'FIN-075',operation:'read',resource:'financing',action:'apply',scopeClass:'invoice'},
  manageHubMembership:{principal:'portal_customer',feature:'CC-001',operation:'write',resource:'memberships',action:'manage',scopeClass:'client'},
  listHubWallet:{principal:'portal_customer',feature:'CC-006',operation:'read',resource:'wallet',action:'manage',scopeClass:'client'},
  createClient:{feature:'OPS001',operation:'write',resource:'clients',action:'create',scopeClass:'client'},
  editClient:{feature:'OPS001',operation:'write',resource:'clients',action:'edit',scopeClass:'client'},
  leadSources:{feature:'OPS001',operation:'read',resource:'clients',action:'read',scopeClass:'client'},
  archiveStaleRequest:{principal:'member',feature:'OPS022',operation:'write',resource:'requests',action:'edit',scopeClass:'request'},
  intakeRequests:{feature:'OPS022',operation:'read',resource:'requests',action:'read',scopeClass:'request'},
  intakeRequest:{feature:'OPS022',operation:'read',resource:'requests',action:'read',scopeClass:'request'},
  bookableServices:{feature:'OPS029',operation:'read',resource:'settings',action:'configure',scopeClass:'tenant'}
});

/** Registered auxiliary procedures share commercial and resource policy with their
 * source feature. Each resolver supplies its constant operation name on the server. */
export function authorizeNamed(ctx:TrustedPolicyContext, operationName:string, request:PolicyRequest):PolicyDecision {
  if (!Object.hasOwn(namedOperations,operationName)) return denial('unknown_operation');
  const variant=namedOperations[operationName];
  if (!variant || request.featureId!==variant.feature || request.operation!==variant.operation ||
      ctx.principal.kind!==(variant.principal??'member') || (variant.principal==='worker'?request.surface!=='worker':request.surface!=='api' && request.surface!=='ui')) return denial('operation_mismatch');
  return evaluate(ctx,request,variant,operationName);
}

export function authorize(ctx:TrustedPolicyContext, request:PolicyRequest):PolicyDecision {
  return evaluate(ctx,request);
}

function evaluate(ctx:TrustedPolicyContext, request:PolicyRequest, variant?:NamedOperation, operationName?:string):PolicyDecision {
  if (!Object.hasOwn(bindings,request.featureId) || !Object.hasOwn(offers,request.featureId)) return denial('unknown_feature');
  if (!request.target.id || !ctx.principal.id || !ctx.account.id || ctx.account.id!==request.target.tenantId ||
      ctx.principal.tenantId!==ctx.account.id) return denial('tenant_mismatch');
  if ((!variant && !operations.get(request.featureId)?.has(request.operation)) || (request.target.collection && request.operation==='write')) return denial('operation_mismatch');
  const base=bindings[request.featureId]!,p=ctx.principal;
  const b=variant ? {...base,resource:variant.resource,action:variant.action,scopeClass:variant.scopeClass,
    guards:request.operation==='write' && !base.guards.includes('record.transition') ? [...base.guards,'record.transition'] : base.guards} : base;
  const namedPath=operationName && b.namedPaths?.[operationName];
  const paths=namedPath?[namedPath]:b.paths;
  const path=paths.find(v=>v.principal===p.kind && v.surfaces.includes(request.surface));
  if (!path || (path.roleCeiling && (!p.role || !path.roleCeiling.includes(p.role)))) return denial('principal_or_surface');
  if (!p.active || !future(p.expiresAt,ctx.asOf)) return denial('inactive_principal');
  const f=commercialFacts(ctx,request), offer=offers[request.featureId]!;
  if (request.featureId!=='AP-147' && (!offer.anyTenancyOffer.some(branch=>branch.every(k=>f.has(k))) ||
     !offer.requiresAll.every(k=>f.has(k)))) return denial('entitlement');
  if (!memberKinds.has(p.kind) && !p.featureScopes?.includes(request.featureId)) return denial('principal_scope');
  const scope=grantedScope(ctx.grants,b.resource,b.action);
  if (!scope || !inScope(ctx,request.target,scope,b.scopeClass)) return denial('grant_or_scope');
  for (const g of b.additionalGrants) {
    if (!memberKinds.has(p.kind) || (g.for.includes('member_below_admin') && f.has('actor.admin'))) continue;
    const s=grantedScope(ctx.grants,g.resource,g.action);
    if (!s || (g.scope==='all' && s!=='all') || !inScope(ctx,request.target,s,b.scopeClass)) return denial('prerequisite_grant');
  }
  for (const name of [...b.guards,...path.guards]) {
    if (!checkGuard(name,ctx,request,b,path,scope,f)) return denial('guard:'+name);
  }
  const fields=(request.requestedFields ?? []).filter(field=>canSeeField(field,path.projection,ctx,request));
  const filter=Object.freeze({tenantId:ctx.account.id,scope,scopeClass:b.scopeClass,principalId:p.memberId ?? p.id,
    crewIds:Object.freeze([...(p.crewIds ?? [])]),customerId:p.customerId,locationIds:Object.freeze([...(p.locationIds ?? [])]),
    targetIds:p.targetIds ? Object.freeze([...p.targetIds]) : undefined});
  const result=Object.freeze({allowed:true as const,featureId:request.featureId,resource:b.resource,action:b.action,scope,filter,
    projection:path.projection,fields:Object.freeze(fields),tenantId:ctx.account.id,targetId:request.target.id,principalId:p.id});
  issued.set(result,{transaction:ctx.transaction ?? ctx,at:ctx.asOf});
  return result;
}
