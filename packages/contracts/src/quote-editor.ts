import type {QuoteStatus,DepositMode,QuoteInstallment,QuoteSection,PublicLine,PublicQuote} from './quote-proposal.ts';
export type {QuoteSection,QuoteReview,PublicQuote} from './quote-proposal.ts';
export interface QuoteSummary {
  id:string;number:string;clientName:string;createdAt:string;status:QuoteStatus;revision:number;clientId:string;propertyId:string|null;salespersonId:string|null;currency:string
}
export interface QuoteLineInput {
  optionId?:string|null;
  id?:string|null;name?:string|null;description?:string|null;quantity?:string|null;unitPriceMinor?:string|null;unitCostMinor?:string|null;
  markupRate?:string|null;optional?:boolean|null;preselected?:boolean|null;imageId?:string|null;catalogItemId?:string|null;sectionId?:string|null;taxBps?:number|null;useDocumentTax?:boolean|null;discountFixedMinor?:string|null;discountBps?:number|null
}
export interface QuoteDraftInput {
  options?: import('./quote-proposal.ts').QuoteOption[];
  installmentTerms?:QuoteInstallment[];depositAllowCard?:boolean;depositAllowAch?:boolean;
  expiresOn?:string|null;terms?:string|null;clientMessage?:string|null;signatureRequired?:boolean;depositMode?:DepositMode;depositAmountMinor?:string|null;depositBps?:number|null;
  showQuantity?:boolean;showUnitPrice?:boolean;showLineTotal?:boolean;showTotal?:boolean;salespersonId?:string|null;globalDiscountBps?:number;globalDiscountFixedMinor?:string|null;
  lines?:QuoteLineInput[];sections?:(Partial<Omit<QuoteSection,'kind'>> & Pick<QuoteSection,'kind'>)[];reviewIds?:string[]
}
export type CreateQuoteInput=QuoteDraftInput&{requestId:string;clientId:string;propertyId?:string|null};
export type QuoteKey={requestId:string;quoteId:string;expectedRevision:number};
export type SaveQuoteDraftInput=QuoteKey&QuoteDraftInput;
export interface StaffLine extends Omit<PublicLine,'quantity'> {
  quantity:string;catalogItemId:string|null;unitCostMinor:string|null;markupRate:string|null
}
export interface StaffQuote extends Omit<PublicQuote,'lines'>,QuoteSummary {
  documentRateUnits?:number[];availableFeatures:string[];changeRequests:{revision:number;details:string;createdAt:string}[];lines:StaffLine[];canEditPrices:boolean;canEditCosts:boolean;marginMinor:string|null;marginBps:number|null
}
