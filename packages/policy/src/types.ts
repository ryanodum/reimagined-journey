export type Role = 'owner' | 'admin' | 'manager' | 'crew_lead' | 'senior_field_crew' | 'field_crew';
export type Scope = 'own' | 'assigned' | 'crew' | 'all';
export type Surface = 'api' | 'ui' | 'worker' | 'ai_tool';
export type PrincipalKind = 'member' | 'member_voice' | 'portal_customer' | 'portal_preview'
  | 'public_form' | 'portal_challenge' | 'password_recovery' | 'mcp_application' | 'oauth_application'
  | 'worker' | 'bookkeeper' | 'support_operator' | 'central_admin' | 'central_analyst' | 'receptionist_agent';
export type Tier = 'Solo' | 'Crew' | 'Core' | 'Connect' | 'Grow' | 'Plus';
export type Addon = 'marketing_suite' | 'sales_pipeline' | 'receptionist' | 'bookkeeping';
export interface Grant {
  resource: string;
  action: string;
  scope: Scope;
  effect: 'allow' | 'deny';
  /** A member override replaces a role allow at the same key. An explicit deny always wins. */
  source?: 'preset' | 'override';
}
export interface AccountState {
  id: string;
  access: 'open' | 'restricted' | 'closed';
  country: string;
  channel: 'direct' | 'distribution' | 'franchise';
  subscription: {
    plan: Tier | 'Custom';
    status: 'trial' | 'paid' | 'ended';
    startsAt: string;
    endsAt: string | null;
    customAgreement?: {signed: boolean; basePlan: Tier; seats: number};
  } | null;
  addons: readonly {name: Addon; startsAt: string; endsAt: string | null}[];
  /** Current signed agreements verified by the billing/group services. */
  contracts?: readonly ('catchup' | 'central' | 'linked_accounts')[];
  connections?: readonly {provider: string; state: 'authorized'|'revoked'; authorizerActive: boolean}[];
}
export interface Principal {
  id: string;
  kind: PrincipalKind;
  tenantId: string;
  active: boolean;
  expiresAt: string;
  role?: Role;
  memberId?: string;
  customerId?: string;
  crewIds?: readonly string[];
  /** Server-resolved scopes on an external grant/session, never model or OAuth client input. */
  featureScopes?: readonly string[];
  targetIds?: readonly string[];
  locationIds?: readonly string[];
  authorizer?: {memberId: string; role: Role; active: boolean; grants: readonly Grant[]};
}
export type FieldClass = 'public'|'client'|'internal'|'price'|'cost'|'credential'|'financial'|'aggregate';
export interface Target {
  id: string;
  tenantId: string;
  /** Use collection only for reads. The decision's scope predicate must be applied in SQL before aggregation. */
  collection?: boolean;
  ownerId?: string;
  customerId?: string;
  memberIds?: readonly string[];
  crewIds?: readonly string[];
  locationId?: string;
  clientVisible?: boolean;
  showCustomerPrice?: boolean;
  /** Trusted operation schema; name nested projections using absolute dotted field paths. */
  fields?: Readonly<Record<string,FieldClass>>;
  allowedInputs?: readonly string[];
}
export interface PolicyRequest {
  featureId: string;
  surface: Surface;
  operation: 'read' | 'write';
  target: Target;
  requestedFields?: readonly string[];
  inputFields?: readonly string[];
}
/** Proofs are constructed by trusted repositories/adapters inside the operation transaction.
 * Missing proof denies. Evidence cannot modify subscription, identity, grants, or feature rules. */
export interface Evidence {
  device?: {online: boolean; mobile: boolean; inCar?: boolean; locationAllowed?: boolean; tapSupported?: boolean; readerPaired?: boolean; walletSupported?: boolean};
  propertyCountry?: string;
  processor?: {active: boolean; capabilities: readonly ('ach'|'online'|'scan_enabled'|'alternate_approved')[]};
  payment?: {mandateActive?: boolean; refundAvailable?: number; refundRequested?: number; instantEligible?: boolean; postedImmutable?: boolean; transitionAllowed?: boolean};
  invoice?: {progress: boolean; partialEnabled: boolean};
  recurringJob?: boolean;
  settings?: readonly ('crew_time_control'|'auto_draft'|'high_value_alerts')[];
  providerApprovals?: readonly ('wisetack'|'fundbox'|'capital_offer'|'capital_terms'|'treasury'|'registrar_checkout')[];
  publishedSite?: boolean;
  sharedForm?: boolean;
  /** Verified pre-connection authorization at the callback or consent screen. Only a matching configuration command may use it. */
  pendingConnection?: {provider: 'qbo'|'xero'|'mcp'; tenantId: string; memberId: string; targetId: string; expiresAt: string; scopes: readonly string[]};
  humanBoundNumber?: boolean;
  accounting?: {locationScoped: boolean; materialSyncCompatible: boolean};
  locationProducts?: readonly ('reviews'|'campaigns')[];
  communication?: {purposeAllowed: boolean; optedOut: boolean; verifiedSender: boolean};
  challenge?: {principalId: string; targetId: string; expiresAt: string; consumed: boolean; attemptsRemaining: number; purpose: 'payment_owner'|'portal'|'reset'};
  worker?: {tenantId: string; featureId: string; targetId: string; eventId: string; initiatorActive: boolean; duplicate: boolean};
  delegated?: {tenantId: string; targetId: string; purpose: string; expiresAt: string; active: boolean};
  transition?: {expected: string; current: string; permitted: boolean};
  /** Domain repository enumerates all affected objects before evaluation. One fresh decision is required per entry. */
  requiredChecks?: readonly {kind: 'source'|'field_change'|'ai_command'|'connector'|'parent_media'|'export'; featureId: string; targetId: string}[];
  nestedChecks?: readonly {kind: 'source'|'field_change'|'ai_command'|'connector'|'parent_media'|'export'; decision: PolicyDecision}[];
  payroll?: {locked: boolean; periodTenantId: string};
  royalty?: {locationId: string; basis: 'payments'|'issued_invoices'|'paid_invoices'; preTax: boolean};
  publicLink?: {tenantId: string; targetId: string; published: boolean; signingKeyVerified: boolean};
  customerConsent?: {targetId: string; customerId: string; signed: boolean};
  tool?: {name: string; mode: 'create'|'lookup'|'update'; permittedOperations: readonly string[]};
  /** The domain service resolves document fields from an allowlist before executing the export. */
  exportTicket?: {targetId: string; requesterId: string; expiresAt: string};
}
export interface TrustedPolicyContext {
  /** Reuse an opaque transaction object when checking delegated commands with different principals. */
  transaction?: object;
  asOf: string;
  transport: 'tls' | 'authenticated_service';
  account: AccountState;
  principal: Principal;
  /** Live preset + member overrides, or live principal grants for non-members. */
  grants: readonly Grant[];
  evidence?: Evidence;
}
export interface ScopeFilter {
  tenantId: string;
  scope: Scope;
  scopeClass: string;
  principalId: string;
  crewIds: readonly string[];
  customerId?: string;
  locationIds: readonly string[];
  targetIds?: readonly string[];
}
export type PolicyDecision =
  | {allowed: false; reason: string}
  | {allowed: true; featureId: string; resource: string; action: string; scope: Scope; filter: ScopeFilter;
    projection: string; fields: readonly string[]; tenantId: string; targetId: string; principalId: string};
