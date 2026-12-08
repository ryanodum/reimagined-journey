import {formatMinorMoney} from './locale-text';
import { t, currentLanguage } from './locale';
import type { PublicQuote } from '../../../packages/contracts/src/quote-proposal';
import type {
  QuoteSummary,
  StaffQuote as DomainStaffQuote,
  QuoteDraftInput,
} from '../../../packages/contracts/src/quote-editor';
import { graph } from './transport';
import { commandId } from './upload';
export type { PublicQuote, QuoteSummary, QuoteDraftInput };
export type StaffQuote = DomainStaffQuote;
export type Client = { id: string; displayName: string };
export type Place = { id: string; label: string | null; addressLine: string };
export type Template = { id: string; name: string; revision: number };
export type Review = { id: string; author: string; rating: number; text: string };
export const summary =
  'id number status revision clientId propertyId salespersonId currency clientName createdAt';
const publicFields =
  'selectedOptionId options{id position name summary isRecommended subtotalMinor discountMinor taxMinor totalMinor depositMinor} label terms clientMessage signatureRequired installmentTerms{label kind amountMinor basisPoints dueOn} depositAllowCard depositAllowAch depositMode depositAmountMinor depositBps globalDiscountBps globalDiscountFixedMinor discountOrder brand{businessName publicContact logoAssetId headerColor layout footer standardTerms terminology} showQuantity showUnitPrice showLineTotal showTotal totalMinor depositMinor';
const lineFields =
  'id optionId sectionId name description quantity unitPriceMinor totalMinor optional preselected selected imageId taxBps useDocumentTax discountBps discountFixedMinor';
const sections =
  'sections{id kind title body headerImageId assetIds} reviews{id author rating text publishedAt}';
const staffFields =
  summary +
  ' ' +
  publicFields +
  ' ' +
  sections +
  ' changeRequests{revision details createdAt} availableFeatures canEditPrices canEditCosts marginMinor marginBps lines{' +
  lineFields +
  ' unitCostMinor markupRate catalogItemId}';
export async function getQuotes(offset: number) {
  return (
    await graph<{ quotes: QuoteSummary[] }>(
      `query List($offset:Int){quotes(limit:25,offset:$offset){${summary}}}`,
      { offset }
    )
  ).quotes;
}
export async function getQuote(id: string) {
  return (
    await graph<{ quote: StaffQuote }>(`query Quote($id:ID!){quote(id:$id){${staffFields}}}`, {
      id,
    })
  ).quote;
}
export async function getClients(search: string) {
  return (
    await graph<{ clientDirectory: Client[] }>(
      'query Clients($s:String){clientDirectory(search:$s,limit:25,archived:false){id displayName}}',
      { s: search }
    )
  ).clientDirectory;
}
export async function getAddresses(id: string) {
  return (
    await graph<{ clientDetail: { displayName: string; properties: Place[] } }>(
      'query Contact($id:ID!){clientDetail(clientId:$id){displayName properties{id label addressLine}}}',
      { id }
    )
  ).clientDetail;
}
export async function createQuote(clientId: string, propertyId: string | null, requestId: string) {
  return (
    await graph<{ createQuote: StaffQuote }>(
      `mutation Create($input:CreateQuoteInput!){createQuote(input:$input){${staffFields}}}`,
      { input: { clientId, propertyId, requestId } }
    )
  ).createQuote;
}
export async function saveQuote(q: StaffQuote, changed: QuoteDraftInput, requestId: string) {
  return (
    await graph<{ saveQuoteDraft: StaffQuote }>(
      `mutation Save($input:SaveQuoteDraftInput!){saveQuoteDraft(input:$input){${staffFields}}}`,
      { input: { ...changed, requestId, quoteId: q.id, expectedRevision: q.revision } }
    )
  ).saveQuoteDraft;
}
export async function templates() {
  return (
    await graph<{ quoteTemplates: Template[] }>('query Templates{quoteTemplates{id name revision}}')
  ).quoteTemplates;
}
export async function applyTemplate(q: StaffQuote, templateId: string, requestId: string) {
  return (
    await graph<{ applyQuoteTemplate: StaffQuote }>(
      `mutation Template($input:ApplyQuoteTemplateInput!){applyQuoteTemplate(input:$input){${staffFields}}}`,
      { input: { requestId, quoteId: q.id, expectedRevision: q.revision, templateId } }
    )
  ).applyQuoteTemplate;
}
export async function saveTemplate(q: StaffQuote, name: string, requestId: string) {
  return (
    await graph<{ saveQuoteTemplate: Template }>(
      'mutation StoreTemplate($input:SaveQuoteTemplateInput!){saveQuoteTemplate(input:$input){id name revision}}',
      { input: { requestId, quoteId: q.id, expectedRevision: q.revision, name } }
    )
  ).saveQuoteTemplate;
}
export async function reviewChoices(id: string) {
  return (
    await graph<{ quoteReviewChoices: Review[] }>(
      'query Reviews($id:ID!){quoteReviewChoices(quoteId:$id){id author rating text}}',
      { id }
    )
  ).quoteReviewChoices;
}
export async function preview(id: string, selectedIds: string[], selectedOptionId: string | null) {
  return (
    await graph<{ previewQuote: PublicQuote }>(
      `query Preview($id:ID!,$selected:[ID!],$tier:ID){previewQuote(id:$id,selectedIds:$selected,selectedOptionId:$tier){id number revision status currency subtotalMinor taxMinor discountMinor ${publicFields} ${sections} lines{${lineFields}}}}`,
      { id, selected: selectedIds, tier: selectedOptionId }
    )
  ).previewQuote;
}
export type Signature = {
  method: 'typed' | 'drawn';
  name: string;
  consent: boolean;
  strokes?: { x: number; y: number }[][];
};
export async function sign(
  q: Pick<StaffQuote, 'id' | 'revision'>,
  selectedIds: string[],
  selectedOptionId: string | null,
  signature: Signature | null,
  requestId: string
) {
  return (
    await graph<{ captureOnsiteApproval: { id: string; revision: number; status: string } }>(
      'mutation Sign($input:ApproveQuoteInput!){captureOnsiteApproval(input:$input){id revision status totalMinor depositMinor}}',
      {
        input: {
          requestId,
          quoteId: q.id,
          expectedRevision: q.revision,
          selectedIds, selectedOptionId,
          consent: true,
          signature,
        },
      }
    )
  ).captureOnsiteApproval;
}
export async function convert(q: StaffQuote, propertyId: string | null, requestId: string) {
  return (
    await graph<{ convertQuoteToJob: { jobId: string } }>(
      'mutation Convert($input:ConvertQuoteInput!){convertQuoteToJob(input:$input){jobId status revision}}',
      { input: { requestId, quoteId: q.id, expectedRevision: q.revision, propertyId } }
    )
  ).convertQuoteToJob;
}
function fractionDigits(currency: string) {
  return (
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}
export function minorText(minor: string | null, currency = 'USD') {
  if (minor === null) return '';
  const digits = fractionDigits(currency),
    sign = minor.startsWith('-') ? '-' : '';
  const unsigned = minor.replace(/^-/, '').padStart(digits + 1, '0');
  return sign + (digits ? unsigned.slice(0, -digits) + '.' + unsigned.slice(-digits) : unsigned);
}
export function fromMoney(value: string, currency = 'USD', signed=false):string {
  if(signed && value.trim().startsWith('-')) return '-'+fromMoney(value.trim().slice(1),currency);
  const digits = fractionDigits(currency),
    text = currentLanguage() === 'es' ? value.trim().replace(',', '.') : value.trim();
  const [int, frac = ''] = text.split('.');
  if (!/^\d{1,15}(?:\.\d*)?$/.test(text) || frac.length > digits || (!digits && text.includes('.')))
    throw new Error(t('Use at most ') + digits + t(' decimal places for ') + currency + '.');
  return (int + frac.padEnd(digits, '0')).replace(/^0+(?=\d)/, '');
}
export function money(minor: string | null, currency: string) {
  if (minor === null) return t('Hidden');
  return formatMinorMoney(minor,currency,currentLanguage());
}
/** Retry a failed mutation with its original key when its content and revision are unchanged. */
export function reusableCommand() {
  let body = '',
    id = '';
  return (value: unknown) => {
    const next = JSON.stringify(value);
    if (body !== next) {
      body = next;
      id = commandId();
    }
    return id;
  };
}
