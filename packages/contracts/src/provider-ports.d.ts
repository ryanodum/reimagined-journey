// Design-time ABI. Money is JSON-safe integer text with currency and no implicit FX.
export type Id = string;
export type Instant = string;
export type Cursor = string;
export interface Money { minor: string; currency: string }
export interface Context {
  tenantId: Id; connectionId: Id; actorGrantId: Id;
  idempotencyKey: string; correlationId: Id; deadline: Instant;
}
export type Failure = 'declined' | 'unsupported' | 'invalid_input' | 'consent_required'
  | 'expired_grant' | 'throttled' | 'conflict' | 'unavailable' | 'uncertain_result';
export type Result<T> = { ok: true; value: T; externalRequestId: string }
  | { ok: false; code: Failure; retryAt?: Instant; externalRequestId?: string };
export interface Coordinates { longitude: number; latitude: number }
export interface RemoteObject { externalId: string; revision: string }
export interface Page<T> { items: T[]; next?: Cursor }
export interface ProviderEvent<T> {
  externalEventId: string; merchantBinding: string; occurredAt: Instant;
  kind: string; version: number; payload: T;
}
export interface WebhookPort<T> {
  verify(input: { rawBody: Uint8Array; headers: Readonly<Record<string,string>>; receivedAt: Instant }):
    Promise<Result<ProviderEvent<T>>>;
}
export interface AuthorizationPort {
  authorize(ctx: Context, args: { scopes: string[]; state: string; challenge: string; redirectUri: string }): Promise<Result<{ url: string }>>;
  exchange(ctx: Context, args: { code: string; verifier: string; redirectUri: string }): Promise<Result<{ secretRef: Id; expires: Instant; merchantBinding: string }>>;
  refresh(ctx: Context, args: { refreshSecretRef: Id }): Promise<Result<{ rotatedSecretRef: Id; expires: Instant }>>;
  revoke(ctx: Context): Promise<Result<{ revoked: true }>>;
}
export interface PaymentPort {
  collect(ctx: Context, args: { amount: Money; tip: Money; methodToken: string; mandate?: Id; invoiceIds: Id[] }):
    Promise<Result<{ id: string; state: 'action_required'|'processing'|'succeeded'|'failed'; clientSecretRef?: Id }>>;
  refund(ctx: Context, args: { capture: string; principal: Money; tip: Money }): Promise<Result<RemoteObject>>;
  payOut(ctx: Context, args: { amount: Money; speed: 'standard'|'instant' }): Promise<Result<RemoteObject>>;
  submitEvidence(ctx: Context, args: { dispute: string; documentRefs: Id[] }): Promise<Result<RemoteObject>>;
}
export interface DeviceCollectionPort {
  discover(ctx: Context): Promise<Result<{ deviceId: string; method: 'tap'|'reader'; supportedCurrencies: string[] }[]>>;
  present(ctx: Context, args: { deviceId: string; ephemeralToken: string; intentId: string }): Promise<Result<{ intentId: string; outcome: 'collected'|'cancelled'|'retry' }>>;
}
export interface BankFeedPort {
  link(ctx: Context, args: { mode: 'read_only'|'debit_mandate'; clientId?: Id }): Promise<Result<{ linkToken: string }>>;
  exchangePublicToken(ctx: Context, args: { publicTokenRef: Id; selectedAccount: string }): Promise<Result<{ accessSecretRef: Id; accountRef: string }>>;
  processorToken(ctx: Context, args: { accountRef: string; processor: string; consentRef: Id }): Promise<Result<{ tokenRef: Id }>>;
  changes(ctx: Context, cursor?: Cursor): Promise<Result<{ addedOrChanged: { externalId: string; pending: boolean; amount: Money; bookedAt: Instant; merchant?: string }[]; removedIds: string[]; next: Cursor; hasMore: boolean }>>;
}
export interface PhonePort {
  provision(ctx: Context, args: { country: string; areaCode?: string; voice: boolean; sms: boolean }): Promise<Result<{ number: string; externalId: string }>>;
  send(ctx: Context, args: { from: string; to: string; body: string; mediaRefs: Id[] }): Promise<Result<RemoteObject>>;
  transfer(ctx: Context, args: { callId: string; destination: string }): Promise<Result<RemoteObject>>;
}
export type VoiceFrame = { kind: 'audio'; seq: number; codec: 'mulaw8k'|'pcm16'; data: Uint8Array }
  | { kind: 'transcript'; text: string; final: boolean } | { kind: 'interrupt'|'end' };
export interface StructuredLanguagePort {
  structured<T>(ctx: Context, args: { instructionsRef: Id; sanitizedInput: string; resultSchema: object; validate: (candidate: unknown) => T }): Promise<Result<T>>;
}
export interface VoiceLanguagePort {
  voice(ctx: Context, input: AsyncIterable<VoiceFrame>, signal: AbortSignal): AsyncIterable<VoiceFrame>;
}
export interface EmbeddingPort {
  embed(ctx: Context, args: { model: string; mediaRef: Id }): Promise<Result<{ model: string; vector: number[] }>>;
}
export type SalesObjectKind = 'client'|'item'|'invoice'|'payment';
export interface AccountingProjection<K extends string> {
  kind: K; sourceId: Id; revision: number; mappingId: Id; journalId?: Id;
}
export interface QuickBooksPort {
  pullInitial(ctx: Context, args: { kind: 'client'|'item'; cursor?: Cursor }): Promise<Result<Page<RemoteObject>>>;
  push(ctx: Context, document: AccountingProjection<SalesObjectKind|'refund'|'payout'|'fee'|'tip'|'time'|'loan_repayment'> & {
    trigger: 'created'|'sent'|'backfill';
  }): Promise<Result<RemoteObject>>;
  reconcile(ctx: Context, args: { start: Instant; end: Instant; cursor?: Cursor }): Promise<Result<Page<{ externalId: string; amount: Money; balanceAccount: string }>>>;
}
export type XeroSyncOutcome =
  | { state: 'synced'; remote: RemoteObject; manualAmounts: { kind: 'tip'|'excess_payment'; amount: Money }[] }
  | { state: 'skipped'; reason: 'negative_line'|'negative_invoice'|'predates_connection' }
  | { state: 'manual_reconciliation'; reason: 'tip'|'excess_payment'; amount: Money };
export interface XeroPort {
  // Only a new local mutation or its retry supplies an originating event ID.
  // Connection activation time is verified against that durable event.
  push(ctx: Context, document: AccountingProjection<SalesObjectKind> & {
    eventId: Id; occurredAt: Instant;
  }): Promise<Result<XeroSyncOutcome>>;
  pushRefund(ctx: Context, refund: {
    eventId: Id; occurredAt: Instant; localRefundId: Id; paymentMappingId: Id;
    extent: 'full'|'partial'; amount: Money;
  }): Promise<Result<XeroSyncOutcome>>;
}
export interface MarketingPort {
  publish(ctx: Context, post: { channelAccount: string; copy: string; mediaRefs: Id[] }): Promise<Result<RemoteObject>>;
  reviews(ctx: Context, cursor?: Cursor): Promise<Result<Page<{ id: string; stars: number; text: string; createdAt: Instant }>>>;
  reply(ctx: Context, args: { reviewId: string; text: string }): Promise<Result<RemoteObject>>;
}
export interface EnvelopePort {
  send(ctx: Context, args: { documentDigest: string; blobRef: Id; signers: { name: string; email: string; order: number }[] }): Promise<Result<RemoteObject>>;
  evidence(ctx: Context, id: string): Promise<Result<{ completedDocument: Id; certificate: Id }>>;
}
export interface RegistrarPort {
  quote(ctx: Context, args: { fqdn: string; years: number }): Promise<Result<{ price: Money; validUntil: Instant; quoteId: string }>>;
  register(ctx: Context, args: { fqdn: string; quoteId: string; registrantRef: Id }): Promise<Result<RemoteObject>>;
}
export interface DnsPort {
  connectZone(ctx: Context, args: { fqdn: string; records: DnsRecord[]; returnUrl: string }): Promise<Result<{ session: string; consentUrl: string }>>;
  updateZone(ctx: Context, args: { fqdn: string; session: string; records: DnsRecord[] }): Promise<Result<RemoteObject>>;
  verify(ctx: Context, args: { fqdn: string; challenge: string }): Promise<Result<{ verified: boolean; observedTtl: number }>>;
}
export interface MaterialCatalogPort {
  offers(ctx: Context, args: { sku?: string; query?: string; store: string; cursor?: Cursor }): Promise<Result<Page<{ sku: string; price: Money; available: number; asOf: Instant }>>>;
}
export interface InventoryPort {
  reserve(ctx: Context, args: { sku: string; jobId: Id; quantity: number; location: Id }): Promise<Result<RemoteObject>>;
}
export interface DnsRecord { kind: 'TXT'|'CNAME'|'A'|'AAAA'; host: string; value: string; ttlSeconds: number }
export interface FleetPort {
  positions(ctx: Context, args: { since: Instant; cursor?: Cursor }): Promise<Result<Page<{ vehicleId: string; asOf: Instant; point: Coordinates }>>>;
}
export interface LeadPort {
  consume(event: ProviderEvent<{ leadId: string; contactRef: Id; source: string; property?: Coordinates }>, ctx: Context): Promise<Result<{ requestId: Id }>>;
}
export interface SimulatorClock {
  advanceTo(instant: Instant): Promise<void>;
  deliverDue(): Promise<{ acknowledged: number; retrying: number; dead: number }>;
}

// Capability contracts are composed per provider. A connector receives only the
// operations it supports. Both modes must supply the same selected capabilities.
type Command<Input, Output> = (ctx: Context, args: Input) => Promise<Result<Output>>;
export interface OnboardingPort {
  beginMerchant: Command<{ returnUrl: string; refreshUrl: string; country: string }, { merchantBinding: string; onboardingUrl: string; expires: Instant }>;
  merchantState: Command<{ merchantBinding: string }, { canCharge: boolean; canPayout: boolean; requirements: string[] }>;
  updateMandate: Command<{ clientId: Id; methodToken: string; evidenceRef: Id; recurring: boolean }, RemoteObject>;
}
export interface WalletPort {
  validateMerchant: Command<{ fqdn: string; wallet: 'apple_pay'|'google_pay' }, { verified: boolean; merchantRef: string }>;
  presentWallet: Command<{ merchantRef: string; intentId: string; amount: Money }, { intentId: string; tokenRef: Id; expiry: Instant }>;
}
export interface BidirectionalCallPort {
  stream(ctx: Context, args: { callId: string; frames: AsyncIterable<VoiceFrame>; signal: AbortSignal }): AsyncIterable<VoiceFrame>;
  configureNumber: Command<{ numberId: string; voiceCallback: string; smsCallback: string; streamCallback: string }, RemoteObject>;
}
export interface ProfilePort {
  profile: Command<{ locationId: string }, { name: string; website?: string; bookingUrl?: string; verified: boolean; categories: string[] }>;
  updateProfile: Command<{ locationId: string; website?: string; bookingUrl?: string; categories?: string[] }, RemoteObject>;
}
export interface SocialPublishPort {
  publish: MarketingPort['publish'];
  publishState: Command<{ channelAccount: string; postId: string }, { state: 'preparing'|'published'|'failed'; permalink?: string }>;
}
export interface PayrollPort {
  submitApprovedHours: Command<{ periodId: Id; employeeRef: string; regularSeconds: number; overtimeSeconds: number; doubleSeconds: number; reimbursement: Money; tip: Money }, RemoteObject>;
  exportState: Command<{ exportId: string }, { state: 'queued'|'accepted'|'rejected'; reason?: string }>;
}
export interface InventoryMovementsPort {
  release: Command<{ reservationId: string; quantity: number }, RemoteObject>;
  receive: Command<{ sku: string; quantity: number; location: Id; purchaseOrderRef?: string }, RemoteObject>;
}
export interface CallLogPort {
  calls: Command<{ since: Instant; cursor?: Cursor }, Page<{ callId: string; status: 'answered'|'missed'; caller: string; trackingNumber: string; campaign?: string; keyword?: string; summary?: string; recordingRef?: Id }>>;
}
export interface CallLaunchPort {
  clickToCall: Command<{ from: string; to: string; clientId: Id }, { callId: string; handoffUrl?: string }>;
}
export interface ArrivalLinkPort {
  issueArrivalLink: Command<{ vehicleId: string; visitId: Id; expires: Instant }, { url: string; expires: Instant }>;
}
export interface LeadMessagingPort {
  replyToLead: Command<{ externalLeadId: string; text: string; consentRef: Id }, RemoteObject>;
}
export interface LeadBookingPort {
  confirmBooking: Command<{ leadId: string; slotStart: Instant; slotEnd: Instant; serviceId: Id; bookingId: Id }, RemoteObject>;
  cancelBooking: Command<{ bookingId: string; reason: string }, RemoteObject>;
}
export interface AutomationConnectorPort {
  subscribeTrigger: Command<{ topic: string; callback: string; scopes: string[] }, RemoteObject>;
  removeSubscription: Command<{ subscription: string }, { removed: boolean }>;
}
export interface ProjectPhotoPort {
  syncProject: Command<{ propertyId: Id; jobId: Id; title: string; address: string }, RemoteObject>;
  photos: Command<{ projectId: string; cursor?: Cursor }, Page<{ photoId: string; blobRef: Id; capturedAt: Instant; point?: Coordinates; annotationRef?: Id }>>;
}
export interface MeasurementPort {
  orderReport: Command<{ propertyId: Id; point: Coordinates; type: 'roof'|'parcel' }, RemoteObject>;
  fetchResult: Command<{ orderId: string }, { state: 'pending'|'complete'|'failed'; fields: { kind: 'roof'|'building'|'driveway'|'lawn'|'walkway'; value: number; unit: 'ft2'|'m2' }[]; pdfRef?: Id }>;
}
export interface AudiencePort {
  syncContact: Command<{ audienceId: string; clientId: Id; email: string; tags: string[]; subscribed: boolean; consentRef?: Id }, RemoteObject>;
  suppressContact: Command<{ audienceId: string; email: string; reason: 'unsubscribed'|'bounced' }, RemoteObject>;
}
export interface BidPort {
  acceptedBid: Command<{ bidId: string }, { clientExternalId: string; lines: { sku?: string; description: string; quantity: string; unitPrice: Money }[] }>;
  crewAvailability: Command<{ start: Instant; end: Instant; serviceRef: string }, { slots: { starts: Instant; ends: Instant; teamId: string }[] }>;
}
export interface ContactMessagingPort {
  syncCustomer: Command<{ clientId: Id; email?: string; phone?: string; allowMarketing: boolean }, RemoteObject>;
  messageHistory: Command<{ customerId: string; cursor?: Cursor }, Page<{ id: string; at: Instant; channel: 'sms'|'email'; direction: 'in'|'out'; bodyRef: Id }>>;
}
export interface ReferralPartnerPort {
  referrals: Command<{ since: Instant; cursor?: Cursor }, Page<{ referralId: string; referrerId: string; referredClientId?: string; state: 'new'|'qualified'|'cancelled'; reward?: Money }>>;
}
export interface ReviewRequestPort {
  requestReview: Command<{ clientId: Id; completedJobId: Id; email?: string; phone?: string; consentRef: Id }, RemoteObject>;
}
export interface DirectMailPort {
  quoteMail: Command<{ address: string; templateId: string; quantity: number }, { quoteId: string; total: Money; expires: Instant }>;
  sendMail: Command<{ quoteId: string; assetRef: Id; sourceId: Id }, RemoteObject>;
}
export interface CustomerFinancingPort {
  startFinancing: Command<{ jobId: Id; amount: Money; clientId: Id; consentRef: Id }, { applicationId: string; applicationUrl: string; expires: Instant }>;
  confirmCompletion: Command<{ applicationId: string; evidenceRef: Id }, RemoteObject>;
}
export interface BusinessLendingPort {
  submitApplication: Command<{ legalEntityRef: Id; disclosureRef: Id; eligibleInvoiceRefs: Id[] }, { applicationId: string; continueUrl: string }>;
  applicationState: Command<{ applicationId: string }, { state: 'pending'|'declined'|'offered'|'accepted'|'funded'; termsRef?: Id }>;
}
export interface CapitalPort {
  offers: Command<{ merchantBinding: string }, Page<{ offerId: string; principal: Money; fee: Money; expires: Instant; agreementRef: Id }>>;
  accept: Command<{ offerId: string; signedDisclosuresRef: Id }, RemoteObject>;
  repayments: Command<{ advanceId: string; cursor?: Cursor }, Page<{ id: string; principal: Money; fee: Money; remaining: Money; paidAt: Instant }>>;
}
export interface TreasuryPort {
  financialAccount: Command<{ merchantBinding: string }, { accountRef: string; available: Money; eligibility: 'enrolled'|'ineligible'|'pending' }>;
  transfer: Command<{ accountRef: string; destinationRef: string; amount: Money }, RemoteObject>;
  issueCard: Command<{ accountRef: string; holderRef: string; spendingLimit: Money }, RemoteObject>;
  setControls: Command<{ cardId: string; frozen: boolean; limit: Money; blockedCategories: string[] }, RemoteObject>;
}
export interface MapsPort {
  autocomplete: Command<{ input: string; countries: string[]; session: string }, { suggestions: { placeId: string; label: string }[] }>;
  place: Command<{ placeId: string; session: string }, { point: Coordinates; address: string; country: string; postalCode: string }>;
  driveMatrix: Command<{ origins: Coordinates[]; destinations: Coordinates[]; departure: Instant }, { legs: { origin: number; destination: number; distanceMeters: number; seconds: number; reachable: boolean }[] }>;
}
export interface MailPort {
  sendMail: Command<{ from: string; recipients: string[]; subject: string; bodyRef: Id; replyTo: string; attachmentRefs: Id[] }, RemoteObject>;
  receiveMail: Command<{ incomingMessageId: string }, { from: string; recipients: string[]; replyToMessageId?: string; mimeRef: Id }>;
}
export interface DocumentExtractionPort {
  extract: Command<{ refs: Id[]; type: 'receipt'|'supplier_invoice'|'bank_check'; language: string }, { runId: string; fields: { name: string; value: string; confidence: number }[]; lines: { description: string; amount: Money; confidence: number }[] }>;
}
export interface ObjectPort {
  signUpload: Command<{ key: string; length: number; sha256: string; mimeType: string }, { putUrl: string; expires: Instant }>;
  signDownload: Command<{ key: string; version: string; ttlSeconds: number }, { getUrl: string; expires: Instant }>;
  inspect: Command<{ key: string; version?: string }, { version: string; length: number; sha256: string; mimeType: string }>;
  startMultipart: Command<{ key: string; length: number; mimeType: string }, { uploadId: string }>;
  signPart: Command<{ uploadId: string; part: number; checksum: string }, { putUrl: string; expires: Instant }>;
  finishMultipart: Command<{ uploadId: string; parts: { part: number; etag: string }[] }, { version: string }>;
}

export type PaymentNotice =
  | { state: 'processing'|'succeeded'|'failed'; intentId: string; amount: Money; failureCode?: string }
  | { state: 'refund_pending'|'refunded'; refundId: string; captureId: string; amount: Money }
  | { state: 'disputed'|'won'|'lost'; disputeId: string; captureId: string; dueAt?: Instant }
  | { state: 'payout_pending'|'payout_paid'|'payout_failed'; payoutId: string; amount: Money };
export type PhoneNotice =
  | { state: 'received'|'delivered'|'failed'; messageId: string; from: string; to: string; body?: string; mediaRefs: Id[] }
  | { state: 'ringing'|'connected'|'ended'|'transferred'; callId: string; from: string; to: string; streamId?: string };
export type BankNotice = { accountRef: string; type: 'updates_available'|'consent_revoked'|'login_required' };
export type LeadNotice = { leadId: string; contactRef: Id; source: string; property?: Coordinates };
export type FinanceNotice = { applicationId: string; state: 'accepted'|'declined'|'funded'|'expired'|'repaid'; amount?: Money };
export type SocialNotice = { channelAccount: string; objectId: string; kind: 'review'|'post'|'grant_revoked' };
export type SignedArtifactNotice = { envelopeId: string; state: 'sent'|'delivered'|'completed'|'declined'; signerId?: string };
export type MailNotice =
  | { kind: 'delivered'|'opened'|'bounced'|'complaint'; messageId: string; recipient: string }
  | { kind: 'reply'; messageId: string; inReplyTo?: string; mimeRef: Id };
export type AddressNotice = { fqdn: string; state: 'submitted'|'verified'|'failed'; session: string };
export type TimeExportNotice = { exportId: string; accepted: boolean; reasons: string[] };
export type SupplyNotice = { reservationId?: string; receiptId?: string; sku: string; quantity: number; location: string };
export type CardNotice = { cardId: string; transactionId: string; state: 'authorized'|'declined'|'captured'|'reversed'; amount: Money; merchantCategory: string };
export type FleetNotice = { vehicleId: string; asOf: Instant; point: Coordinates; online: boolean };
export type MediaNotice = { projectId: string; photoId: string; revision: string; capturedAt: Instant };
export type ParcelNotice = { orderId: string; state: 'received'|'ready'|'failed'; version: string };
export type Callback<T> = WebhookPort<T>;
export type VoiceCarrier = PhonePort & BidirectionalCallPort & Callback<PhoneNotice>;
export type LeadSource = LeadPort & Callback<LeadNotice>;

// This explicit registry keys the public ABI by the exact provider names in adapters.tsv.
// OAuth is attached to OAuth-capable connections. Static-credential channels use
// credentials supplied through the connection's secret reference.
export interface ParcelAddress {
  addressLine: string; city:string; region:string|null; postalCode:string|null; countryCode:string;
}
export interface ParcelFacts {
  provider:string; reference:string; homeValueMinor:string|null; builtYear:number|null;
  lotAreaSqm:number|null; livingAreaSqm:number|null; observedAt:string;
}
export interface PropertyDataPort {
  readonly provider:string;
  lookup(address:ParcelAddress, now:Date):Promise<ParcelFacts|null>;
}
export interface PropertyResearchPort {
  readonly provider:string;
  answer(question:string,facts:ParcelFacts):Promise<{text:string;model:string;reference:string}>;
}

export interface ProviderCapabilities {
  'Stripe Connect': OnboardingPort & PaymentPort & Callback<PaymentNotice>;
  'Stripe Terminal': DeviceCollectionPort;
  'Apple Pay / Google Pay': WalletPort;
  'Plaid': BankFeedPort & Callback<BankNotice>;
  'Twilio': VoiceCarrier;
  'Telnyx': VoiceCarrier;
  'OpenAI': StructuredLanguagePort & EmbeddingPort & VoiceLanguagePort & PropertyResearchPort;
  'Anthropic': StructuredLanguagePort;
  'Gemini': StructuredLanguagePort & EmbeddingPort & VoiceLanguagePort;
  'QuickBooks Online': QuickBooksPort & PayrollPort & AuthorizationPort;
  'Xero': XeroPort & AuthorizationPort;
  'Google Business Profile': MarketingPort & ProfilePort & AuthorizationPort & Callback<SocialNotice>;
  'Meta Graph': SocialPublishPort & AuthorizationPort & Callback<SocialNotice>;
  'DocuSign': EnvelopePort & AuthorizationPort & Callback<SignedArtifactNotice>;
  'Gusto': PayrollPort & AuthorizationPort & Callback<TimeExportNotice>;
  'IONOS': RegistrarPort;
  'Entri': DnsPort & Callback<AddressNotice>;
  'Home Depot': MaterialCatalogPort;
  'Ply': MaterialCatalogPort & InventoryPort & InventoryMovementsPort & Callback<SupplyNotice>;
  'FleetSharp': FleetPort;
  'Azuga': FleetPort;
  'Force Fleet Tracking': FleetPort & ArrivalLinkPort;
  'Thumbtack': LeadSource;
  'Angi': LeadSource;
  'Yelp': LeadSource & LeadMessagingPort;
  'Google Local Services Ads': LeadSource & LeadBookingPort;
  'Zapier': AutomationConnectorPort;
  'CallRail': CallLogPort & LeadSource;
  'Quo': CallLogPort & CallLaunchPort & ContactMessagingPort & LeadSource;
  'CompanyCam': ProjectPhotoPort & AuthorizationPort & Callback<MediaNotice>;
  'EagleView': MeasurementPort & Callback<ParcelNotice>;
  'Mailchimp': AudiencePort & AuthorizationPort & Callback<{ audienceId: string; email: string; subscribed: boolean }>;
  'ResponsiBid': BidPort;
  'Hatch': ContactMessagingPort;
  'LoyalAs': ReferralPartnerPort & Callback<{ referralId: string; canceled: boolean }>;
  'Broadly': ReviewRequestPort;
  'SendJim': DirectMailPort;
  'NiceJob': LeadSource & ReferralPartnerPort & ReviewRequestPort;
  'Deep Lawn': MeasurementPort;
  'Wisetack': CustomerFinancingPort & Callback<FinanceNotice>;
  'Fundbox': BusinessLendingPort & Callback<FinanceNotice>;
  'Capital provider': CapitalPort & Callback<FinanceNotice>;
  'Treasury and issuing provider': TreasuryPort & Callback<CardNotice>;
  'Alternative card gateways': AlternativeGatewayPort;
  'Google Maps Platform': MapsPort;
  'Transactional email': MailPort & Callback<MailNotice>;
  'OCR': DocumentExtractionPort;
  'Private object storage': ObjectPort;
  'RentCast': PropertyDataPort;
}
// A supported activation selects one merchant/provider per tenant. The four
// legacy gateway variants collect online payments. A capability check controls
// optional provider-side refunds without implying native payout or dispute tools.
export type AlternativeGatewayName = 'Square'|'Authorize.net'|'PayPal Express'|'Stripe';
export interface AlternativeCollectPort extends Pick<PaymentPort,'collect'> {
  capabilities: Command<{ country: 'US'|'CA'|'AU'; currency: 'USD'|'CAD'|'AUD' }, {
    canCollect: boolean; canRefund: boolean; merchantBinding: string;
  }>;
  refund: PaymentPort['refund'];
}
export interface AlternativeGatewayPort extends Callback<PaymentNotice> {
  gateways: { readonly [G in AlternativeGatewayName]: AlternativeCollectPort };
}
export type ProviderName = keyof ProviderCapabilities;
export type ProviderRegistry = { readonly [P in ProviderName]: ProviderCapabilities[P] };
export interface AdapterModes {
  production: ProviderRegistry;
  simulator: ProviderRegistry;
}
export type NotificationOf<P extends ProviderName> =
  ProviderCapabilities[P] extends WebhookPort<infer N> ? N : never;
export type CallbackProvider = {
  [P in ProviderName]: ProviderCapabilities[P] extends WebhookPort<unknown> ? P : never
}[ProviderName];
export interface SimulatorControls extends SimulatorClock {
  scheduleCallback<P extends CallbackProvider>(provider: P, args: {
    tenantId: Id; connectionId: Id; event: ProviderEvent<NotificationOf<P>>;
    dueAt: Instant; deliveries: number;
  }): Promise<{ eventId: string }>;
  failNext<P extends ProviderName>(provider: P, args: {
    connectionId: Id; operation: keyof ProviderCapabilities[P]; error: Failure; attempts: number;
  }): Promise<void>;
}
