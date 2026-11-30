export type QuoteStatus =
  | 'draft'
  | 'awaiting_response'
  | 'changes_requested'
  | 'approved'
  | 'converted'
  | 'archived';

export type DepositMode = 'none' | 'fixed' | 'percent';

export interface QuoteSection {
  id: string;
  kind: 'intro' | 'text' | 'items' | 'gallery' | 'reviews' | 'attachments';
  title: string | null;
  body: string | null;
  headerImageId: string | null;
  assetIds: string[];
}

export interface QuoteReview {
  id: string;
  author: string;
  rating: number;
  text: string;
  publishedAt: string;
}

export interface QuoteBrand {
  businessName: string;
  publicContact: string | null;
  logoAssetId: string | null;
  headerColor: string;
  layout: 'standard' | 'envelope';
  footer: string | null;
  standardTerms: string | null;
  terminology: 'Quote' | 'Estimate';
}

export interface PublicLine {
  id: string;
  sectionId: string | null;
  name: string;
  description: string | null;
  quantity: string | null;
  unitPriceMinor: string | null;
  totalMinor: string | null;
  optional: boolean;
  preselected: boolean;
  selected: boolean;
  imageId: string | null;
  taxBps: number;
  useDocumentTax?: boolean;
  componentRateUnits?: number[];
  discountBps: number;
}

export interface PublicQuote {
  id: string;
  number: string;
  label: string;
  status: QuoteStatus;
  revision: number;
  currency: string;
  terms: string | null;
  clientMessage: string | null;
  signatureRequired: boolean;
  depositMode: DepositMode;
  depositAmountMinor: string | null;
  depositBps: number | null;
  globalDiscountBps: number;
  showQuantity: boolean;
  showUnitPrice: boolean;
  showLineTotal: boolean;
  showTotal: boolean;
  lines: PublicLine[];
  sections: QuoteSection[];
  reviews: QuoteReview[];
  totalMinor: string | null;
  depositMinor: string | null;
  brand: QuoteBrand;
}

export type AttachSignature = {
  method: 'typed' | 'drawn';
  name: string;
  consent: boolean;
  strokes?: { x: number; y: number }[][] | null;
};

export type QuoteActionResult = {
  id: string;
  status: QuoteStatus;
  revision: number;
  totalMinor: string | null;
  depositMinor: string | null;
};
