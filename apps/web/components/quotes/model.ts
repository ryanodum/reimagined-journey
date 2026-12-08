import type {
  PublicQuote,
  QuoteDraftInput,
  QuoteSummary,
  StaffQuote
} from '../../../../packages/contracts/src/quote-editor.ts';
export type { PublicQuote, QuoteDraftInput, QuoteSummary, StaffQuote };
export const benefitsQuery = 'query($id:ID!,$lines:[QuoteBenefitLine!]!){result:quoteDraftBenefits(quoteId:$id,lines:$lines)}';
export const financingQuery = 'query($id:ID!,$amount:String!){result:quoteFinancingEstimate(quoteId:$id,amountMinor:$amount){eligible minMinor maxMinor plans{months aprBps monthlyMinor}}}';
export const sectionFields = 'id kind title body headerImageId assetIds';
export const reviewFields = 'id author rating text publishedAt';
export const brandFields =
  'businessName publicContact logoAssetId headerColor layout footer standardTerms terminology';
const displayFields =
  'selectedOptionId memberDiscountName memberDiscountMinor options{id position name summary isRecommended subtotalMinor discountMinor taxMinor totalMinor depositMinor} financingPreview{eligible minMinor maxMinor plans{months aprBps monthlyMinor}} id number status revision currency label expiresOn terms clientMessage signatureRequired installmentTerms{label kind amountMinor basisPoints dueOn} depositAllowCard depositAllowAch depositMode depositAmountMinor depositBps globalDiscountBps globalDiscountFixedMinor discountOrder showQuantity showUnitPrice showLineTotal showTotal totalMinor depositMinor';
const lineFields =
  'id optionId sectionId name description quantity unitPriceMinor totalMinor optional preselected selected imageId taxBps useDocumentTax discountBps discountFixedMinor';
export const publicFields = `${displayFields} brand{${brandFields}} sections{${sectionFields}} reviews{${reviewFields}} lines{${lineFields}}`;
export const staffFields = (
  cost: boolean
) => `${displayFields} ${cost ? 'options{id costMinor marginMinor marginBps markupBps}' : ''} clientId clientName propertyId salespersonId canEditPrices canEditCosts documentRateUnits availableFeatures changeRequests{revision details createdAt} ${cost ? 'marginMinor marginBps' : ''}
 brand{${brandFields}} sections{${sectionFields}} reviews{${reviewFields}} lines{${lineFields} catalogItemId ${cost ? 'unitCostMinor markupRate' : ''}}`;
export type CatalogItem = {
  imageAssetId?:string|null;categoryName?:string|null;sku?:string|null;
  taxable: boolean;
  id: string;
  name: string;
  kind: string;
  unitPriceMinor: string | null;
  unitCostMinor: string | null;
  description: string | null;
  currency: string;
};
export function money(minor: string | null, currency: string) {
  if (minor === null) return '—';
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency });
  const places = format.resolvedOptions().maximumFractionDigits ?? 2;
  const n = BigInt(minor),
    scale = 10n ** BigInt(places),
    positive = n < 0n ? -n : n;
  const display = format
    .formatToParts(positive / scale)
    .map((p) => (p.type === 'fraction' ? (positive % scale).toString().padStart(places, '0') : p.value))
    .join('');
  return (n < 0n ? '−' : '') + display;
}
export function major(minor: string | null | undefined, currency: string) {
  if (minor == null) return '';
  const digits =
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ??
    2;
  const s = minor.replace(/^-/, '').padStart(digits + 1, '0');
  return (minor.startsWith('-') ? '-' : '') + (digits ? s.slice(0,-digits)+'.'+s.slice(-digits) : s);
}
export function minor(input: string, currency: string) {
  const digits =
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ??
    2;
  const value = input.trim();
  if (!/^-?\d+(\.\d*)?$/.test(value)) throw new Error('Enter a monetary amount.');
  const [whole, frac = ''] = value.split('.');
  if (frac.length > digits) throw new Error('The amount has too many decimal places for ' + currency + '.');
  return BigInt(whole + frac.padEnd(digits, '0')).toString();
}
export function assetUrl(quote: string, asset: string) {
  return '/api/staff/quotes/' + encodeURIComponent(quote) + '/media/' + encodeURIComponent(asset);
}
export async function uploadAsset(quote: string, kind: string, file: File) {
  const res = await fetch(assetUrl(quote, kind), {
    method: 'POST',
    body: file,
    headers: {
      'content-type': file.type,
      'x-file-name': encodeURIComponent(file.name),
      'idempotency-key': crypto.randomUUID()
    }
  });
  if (!res.ok) {
    const error = await res.json().catch(() => null);
    throw new Error(error?.error?.message ?? 'The file could not be uploaded.');
  }
  const data = (await res.json()) as { assetId: string };
  return data.assetId;
}
export async function previewQuote(id: string, selectedIds?: string[],selectedOptionId?:string) {
  const { graph } = await import('../../lib/staff.ts');
  return (
    await graph<{ previewQuote: PublicQuote }>(
      `query($id:ID!,$selected:[ID!],$tier:ID){previewQuote(id:$id,selectedIds:$selected,selectedOptionId:$tier){${publicFields}}}`,
      { id, selected: selectedIds,tier:selectedOptionId }
    )
  ).previewQuote;
}
