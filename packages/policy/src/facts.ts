import type {Grant, Scope, TrustedPolicyContext, PolicyRequest} from './types.ts';

export function activeInterval(start: string, end: string | null, time: number) {
  return Number.isFinite(time) && Date.parse(start) <= time && (end === null || Date.parse(end) > time);
}

const tiers = ['Core', 'Connect', 'Grow', 'Plus'] as const;
const scopes: readonly Scope[] = ['own', 'assigned', 'crew', 'all'];

export function grantedScope(grants: readonly Grant[], resource: string, action: string): Scope | undefined {
  const matching = grants.filter(g => g.resource === resource && g.action === action);
  if (matching.some(g => g.effect !== 'allow' || !scopes.includes(g.scope))) return;
  const overrides = matching.filter(g => g.source === 'override');
  const effective = overrides.length ? overrides : matching;
  // A duplicated scoped override should never occur in persistent storage.
  if (overrides.length > 1) return;
  return [...scopes].reverse().find(scope => effective.some(grant => grant.scope === scope));
}

export function commercialFacts(ctx: TrustedPolicyContext, req: PolicyRequest): ReadonlySet<string> {
  const {account, principal, evidence: e = {}} = ctx;
  const time = Date.parse(ctx.asOf);
  const facts = new Set<string>();
  const sub = account.subscription;
  if (!sub || account.access !== 'open' || !activeInterval(sub.startsAt, sub.endsAt, time)) return facts;
  const trial = sub.status === 'trial';
  const paid = sub.status === 'paid';
  if (!paid && !trial) return facts;
  if (trial && (!['Grow', 'Solo', 'Crew'].includes(sub.plan) || !sub.endsAt || Date.parse(sub.endsAt) - Date.parse(sub.startsAt) > 14 * 86400000)) return facts;
  if (sub.plan === 'Custom' && (!sub.customAgreement?.signed || sub.customAgreement.seats < 16)) return facts;
  const tier = sub.plan === 'Custom' ? sub.customAgreement?.basePlan : sub.plan;
  if (sub.plan === 'Custom' && (tier === 'Solo' || tier === 'Crew')) return facts;
  const fieldwork = tier === 'Solo' || tier === 'Crew';
  if (!tier || (!fieldwork && !tiers.includes(tier))) return facts;
  if (fieldwork) facts.add('offer.sales_pipeline');
  if (fieldwork && ['AP-020', 'AP-021'].includes(req.featureId)) facts.add('offer.marketing_suite');
  if (fieldwork && req.featureId === 'GAP-001') facts.add('subscription.paid');
  facts.add('plan.active');
  const index = fieldwork ? 3 : tiers.indexOf(tier);
  if (index >= 1) facts.add('plan.connect_or_above');
  if (index >= 2) facts.add('plan.grow_or_above');
  if (index === 3) facts.add('plan.plus');
  const regionGroups = {us:['US'],us_ca:['US','CA'],us_ca_gb:['US','CA','GB'],
    us_ca_gb_au:['US','CA','GB','AU'],us_ca_gb_au_nz:['US','CA','GB','AU','NZ']};
  for (const [name, countries] of Object.entries(regionGroups)) {
    if (countries.includes(account.country)) facts.add('region.' + name);
  }
  if (paid) {
    facts.add('subscription.paid');
    const addons = new Set(account.addons.filter(a => activeInterval(a.startsAt,a.endsAt,time)).map(a=>a.name));
    if (tier === 'Plus' || addons.has('sales_pipeline')) facts.add('offer.sales_pipeline');
    for (const name of ['marketing_suite','receptionist'] as const) {
      if (facts.has('region.us_ca_gb') && (tier === 'Plus' || addons.has(name))) facts.add('offer.' + name);
    }
    if (addons.has('bookkeeping') && account.country === 'US' && account.channel === 'direct') facts.add('offer.bookkeeping');
    for (const name of account.contracts ?? []) facts.add('contract.' + name);
  }
  for (const connection of account.connections ?? []) {
    if (connection.state === 'authorized' && connection.authorizerActive) facts.add('connector.'+connection.provider);
  }
  if (facts.has('connector.qbo') || facts.has('connector.qbo_legacy')) facts.add('connector.qbo_or_legacy');

  const member = principal.kind === 'member' || principal.kind === 'member_voice';
  const role = member ? principal.role : principal.authorizer?.active ? principal.authorizer.role : undefined;
  if (role === 'owner' || role === 'admin') facts.add('actor.admin');
  if (role === 'owner') facts.add('actor.owner');
  const pending=e.pendingConnection;
  if (member && facts.has('actor.admin') && pending?.tenantId===account.id && pending.targetId===req.target.id &&
      pending.memberId===(principal.memberId ?? principal.id) && Date.parse(pending.expiresAt)>time && pending.scopes.length>0) {
    if (req.featureId==='AP-087' && pending.provider==='mcp') facts.add('oauth.mcp_scoped');
    if ((req.featureId==='FIN-081' && pending.provider==='qbo') || (req.featureId==='FIN-088' && pending.provider==='xero')) {
      facts.add('connector.'+pending.provider);
    }
  }
  const grants = member ? ctx.grants : principal.authorizer?.active ? principal.authorizer.grants : [];
  if (grantedScope(grants,'timesheets','edit') === 'all') facts.add('actor.all_time_edit');
  for (const [fact,resource,action] of [['pricing','pricing','read'],['jobs_read','jobs','read'],
      ['reports','reports','read'],['invoice_edit','invoices','edit']]) {
    if (grantedScope(grants,resource,action)) facts.add('actor.'+fact);
  }
  const location = req.target.locationId;
  if (location && principal.locationIds?.includes(location) && ['central_admin','central_analyst','worker'].includes(principal.kind)) facts.add('actor.central_role');
  if (principal.kind === 'mcp_application' && principal.authorizer?.active && principal.featureScopes?.includes(req.featureId)) facts.add('oauth.mcp_scoped');
  const flags: Record<string,boolean|undefined> = {
    'region.us': account.country === 'US', 'property.us': e.propertyCountry === 'US',
    'channel.mobile': e.device?.mobile,'channel.online': e.device?.online,'device.in_car': e.device?.inCar,
    'device.location_allowed': e.device?.locationAllowed,'terminal.reader_paired': e.device?.readerPaired,
    'terminal.tap_supported': e.device?.tapSupported,'wallet.device_supported': e.device?.walletSupported,
    'processor.active':e.processor?.active,'number.human_bound':e.humanBoundNumber,'payment.valid_mandate':e.payment?.mandateActive,
    'refund.balance_safe':e.payment?.refundRequested !== undefined && e.payment.refundRequested>0 &&
      e.payment.refundAvailable !== undefined && e.payment.refundAvailable >= e.payment.refundRequested,
    'payout.instant_eligible':e.payment?.instantEligible, 'job.recurring':e.recurringJob,
    'invoice.nonprogress':e.invoice?.progress === false,'invoice.partial_enabled':e.invoice?.partialEnabled,
    'website.published':e.publishedSite,'form.shared':e.sharedForm,'accounting.location_scoped':e.accounting?.locationScoped,
    'accounting.compatible_material_sync':e.accounting?.materialSyncCompatible,
    'message.recovery_consent':e.communication?.purposeAllowed && !e.communication.optedOut && e.communication.verifiedSender
  };
  for (const [name, enabled] of Object.entries(flags)) if (enabled === true) facts.add(name);
  for (const name of e.settings ?? []) facts.add('setting.'+name);
  if (e.processor?.active) for (const name of e.processor.capabilities) facts.add('processor.'+name);
  if (location && principal.locationIds?.includes(location)) for (const name of e.locationProducts ?? []) facts.add('location.'+name+'_entitled');
  const approvals = {wisetack:'financing.wisetack_approved',fundbox:'financing.fundbox_approved',capital_offer:'capital.eligible_offer',
    capital_terms:'capital.accepted_terms', treasury:'treasury.enrolled',registrar_checkout:'registrar.checkout_approved'};
  for (const approval of e.providerApprovals ?? []) facts.add(approvals[approval]);
  return facts;
}
