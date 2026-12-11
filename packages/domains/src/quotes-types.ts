import type {
  QuoteStatus,
  DepositMode,
  QuoteSection,
  QuoteReview,
  QuoteBrand,
  PublicLine,
  PublicQuote,
  AttachSignature as ClientSignature,
  QuoteActionResult,
} from '../../contracts/src/quote-proposal.ts';
export type {
  QuoteStatus,
  DepositMode,
  QuoteSection,
  QuoteReview,
  QuoteBrand,
  PublicLine,
  PublicQuote,
  QuoteActionResult,
} from '../../contracts/src/quote-proposal.ts';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import type { IdentityPrincipal } from './identity.ts';

export type QuoteContext = { actor: IdentityPrincipal; policy: TrustedPolicyContext };
export type {
  QuoteSummary,
  QuoteLineInput,
  QuoteDraftInput,
  CreateQuoteInput,
  QuoteKey,
  SaveQuoteDraftInput,
  StaffLine,
  StaffQuote,
} from '../../contracts/src/quote-editor.ts';
import type { QuoteKey } from '../../contracts/src/quote-editor.ts';
/** Confidential internal costs are deliberately absent. This payload is kept within trusted services
 * until the verified recipient's price projection is applied, including mask-on-total/quantity. */
export type PublicQuoteSnapshot = Omit<PublicQuote, 'lines' | 'totalMinor' | 'depositMinor'> & {
  memberDiscount?: import('./membership-discounts.ts').DiscountRule[];
  financingEnabled?: boolean;
  postalRecipient?:{name:string;lines:string[]};
  lines: (PublicLine & { quantity: string; unitPriceMinor: string; totalMinor: string })[];
  totalMinor: string;
  depositMinor: string;
};
export type SignatureAttribution = { ipAddress?: string | null; userAgent?: string | null };
export type AttachSignature = ClientSignature & SignatureAttribution;
export type ApproveQuoteInput = QuoteKey & SignatureAttribution & {
  selectedOptionId?: string | null;
  selectedIds?: string[] | null;
  consent?: boolean;
  signature?: AttachSignature | null;
};
export type PortalQuotePrincipal = { tenantId: string; clientId: string; contactId: string; email: string };
