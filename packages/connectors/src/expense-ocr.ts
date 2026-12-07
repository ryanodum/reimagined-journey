import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, open, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExtractedExpense } from '../../contracts/src/expense-intake.ts';

export type ExpenseFile = { path: string; mime: string };
export type ExpenseScan = { files: ExpenseFile[]; type: 'receipt' | 'supplier_invoice'; currency: string };
export interface ExpenseDocumentExtractor {
  readonly provider: string;
  extract(input: ExpenseScan): Promise<ExtractedExpense>;
}
const run = promisify(execFile);
function validDate(v: string | undefined) {
  if (!v) return null;
  const us = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(v);
  const s = us ? us[3] + '-' + us[1].padStart(2, '0') + '-' + us[2].padStart(2, '0') : v;
  return Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s ? s : null;
}
function cents(v: string | undefined) {
  if (!v) return null;
  const m = /^(\d{1,15})(?:\.(\d{1,2}))?$/.exec(v.replaceAll(',', ''));
  return m ? (BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'))).toString() : null;
}
export function readExpenseText(raw: string, currency: string): ExtractedExpense {
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const ref = (rx: RegExp) => raw.match(rx)?.[1]?.trim().slice(0, 180) ?? null;
  const supplier =
    ref(/^(?:Supplier|Merchant|Vendor)[ \t]*[:#][ \t]*(.+)$/im) ??
    lines.find((l) => !/^((tax|supplier)\s+)?invoice\b|^receipt\b/i.test(l))?.slice(0, 180) ??
    null;
  const totals = lines
    .flatMap((l) => {
      const m =
        /^(?:grand\s+total|total\s+due|invoice\s+total|amount\s+due|balance\s+due|total)\s*(?:[:=$]\s*)*(?:(?:USD|CAD|GBP)\s*|[$£]\s*)?([\d,]+\.\d{2})\s*(?:USD|CAD|GBP)?\s*$/i.exec(
          l,
        );
      return m ? [cents(m[1])] : [];
    })
    .filter((x) => !!x);
  const invoiceReference = ref(
    /\b(?:invoice|receipt)\s*(?:no\.?|number|id|[#:]|ref\.?)[ #:\t]*([a-z\d][a-z\d._/-]*)/i,
  );
  const poReference = ref(
    /\b(?:P\.?O\.?|purchase\s+order)\s*(?:ref(?:erence)?|no\.?|number)?[ #:\t]+([a-z\d][a-z\d._/-]*)/i,
  );
  const date = validDate(raw.match(/\b(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})\b/)?.[1]);
  const jobNumbers = [
    ...new Set(
      Array.from(
        raw.matchAll(/\b(?:job|work\s+order)\s*(?:number|no\.?|id)?[ \t#:-]+(\d{1,18})\b/gi),
        (m) => m[1],
      ),
    ),
  ];
  const unique = [...new Set(totals)];
  return {
    supplier,
    invoiceReference,
    poReference,
    date,
    amountMinor: unique.length === 1 ? unique[0] : null,
    currency: raw.match(/\b(USD|CAD|GBP)\b/)?.[1] ?? currency,
    jobNumbers,
    confidence: supplier && date && unique.length === 1 ? 0.85 : 0.45,
    warnings: unique.length > 1 ? ['Multiple totals require review.'] : [],
  };
}
function combine(fields: ExtractedExpense[]): ExtractedExpense {
  const first = fields[0];
  if (!first) throw Error('No receipt pages.');
  const result = {
    ...first,
    warnings: [...new Set(fields.flatMap((x) => x.warnings))],
    jobNumbers: [...new Set(fields.flatMap((x) => x.jobNumbers))],
    confidence: Math.min(...fields.map((x) => x.confidence)),
  };
  for (const key of [
    'supplier',
    'date',
    'amountMinor',
    'currency',
    'invoiceReference',
    'poReference',
  ] as const) {
    const options = [...new Set(fields.map((x) => x[key]).filter((v): v is string => !!v))];
    result[key] = options.length === 1 ? options[0] : null;
    if (options.length > 1) {
      result.warnings.push('Pages disagree on ' + key + '.');
      result.confidence = 0.4;
    }
  }
  return result;
}
const options = {
  env: { ...process.env, OMP_THREAD_LIMIT: '1' },
  timeout: 45000,
  maxBuffer: 3 * 1024 * 1024,
  encoding: 'utf8' as const,
};
const receiptLimit = 25 * 1024 * 1024;
function checkReceiptSize(size: number) {
  if (size > receiptLimit) throw Error('Receipt exceeds the 25 MiB OCR limit.');
}
async function receiptBytes(path: string) {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    checkReceiptSize(size);
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(bytes, offset, size-offset, offset);
      if (!bytesRead) throw Error('Receipt changed during OCR.');
      offset += bytesRead;
    }
    if ((await file.stat()).size !== size) throw Error('Receipt changed during OCR.');
    return bytes;
  } finally { await file.close(); }
}
async function imageText(path: string) {
  return (await run('tesseract', [path, 'stdout', '-l', 'eng', '--psm', '6'], options)).stdout;
}
async function receiptImageText(file: ExpenseFile) {
  if (!['image/heic', 'image/heif'].includes(file.mime)) return imageText(file.path);
  const dir = await mkdtemp(join(tmpdir(), 'fsm-heif-'));
  try {
    const rendered = join(dir, 'receipt.png');
    await run(
      'magick',
      [
        '-limit',
        'memory',
        '160MiB',
        '-limit',
        'disk',
        '256MiB',
        'HEIC:' + file.path + '[0]',
        '-auto-orient',
        '-resize',
        '2400x2400>',
        'PNG:' + rendered,
      ],
      options,
    );
    return await imageText(rendered);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function pdfText(path: string) {
  const dir = await mkdtemp(join(tmpdir(), 'fsm-expense-pdf-'));
  try {
    const info = (await run('pdfinfo', [path], options)).stdout;
    const pages = Number(info.match(/^Pages:\s+(\d+)/m)?.[1]);
    if (!Number.isInteger(pages) || pages < 1 || pages > 60)
      throw Error('This document requires manual review.');
    const blocks: string[] = [];
    for (let n = 1; n <= pages; n++) {
      const flags = ['-f', String(n), '-l', String(n)];
      const embedded = (await run('pdftotext', [...flags, '-layout', path, '-'], options)).stdout.trim();
      if (embedded.replace(/\s/g, '').length >= 20) blocks.push(embedded);
      else {
        const prefix = join(dir, 'page');
        await run(
          'pdftocairo',
          [...flags, '-png', '-singlefile', '-scale-to', '2100', path, prefix],
          options,
        );
        blocks.push(await imageText(prefix + '.png'));
      }
    }
    return blocks.join('\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export class LocalExpenseExtractor implements ExpenseDocumentExtractor {
  readonly provider = 'tesseract-poppler-v1';
  async extract(i: ExpenseScan) {
    const output: ExtractedExpense[] = [];
    for (const f of i.files) {
      checkReceiptSize((await stat(f.path)).size);
      output.push(
        readExpenseText(
          f.mime === 'application/pdf' ? await pdfText(f.path) : await receiptImageText(f),
          i.currency,
        ),
      );
    }
    return combine(output);
  }
}
type AzureField = {
  valueString?: string;
  content?: string;
  valueDate?: string;
  valueNumber?: number;
  valueCurrency?: { amount: number; currencyCode?: string };
  confidence?: number;
};
type AzureResult = {
  status: string;
  analyzeResult?: { content: string; documents?: { fields: Record<string, AzureField> }[] };
};
export class AzureExpenseExtractor implements ExpenseDocumentExtractor {
  readonly provider = 'azure-document-intelligence-2024-11-30';
  async extract(i: ExpenseScan) {
    const base = new URL(process.env.FSM_AZURE_DOCUMENT_ENDPOINT ?? '');
    if (
      base.protocol !== 'https:' ||
      base.username ||
      base.password ||
      !base.hostname.endsWith('.cognitiveservices.azure.com')
    )
      throw Error('Configure the Azure document resource HTTPS endpoint.');
    const key = process.env.FSM_AZURE_DOCUMENT_KEY;
    if (!key) throw Error('Azure document credential is unavailable.');
    const headers = { 'Ocp-Apim-Subscription-Key': key },
      out: ExtractedExpense[] = [];
    for (const f of i.files) {
      const model = i.type === 'receipt' ? 'prebuilt-receipt' : 'prebuilt-invoice';
      const response = await fetch(
        new URL('/documentintelligence/documentModels/' + model + ':analyze?api-version=2024-11-30', base),
        {
          method: 'POST',
          headers: { ...headers, 'Content-Type': f.mime },
          body: await receiptBytes(f.path),
          redirect: 'error',
          signal: AbortSignal.timeout(40000),
        },
      );
      const location = response.headers.get('operation-location');
      if (response.status !== 202 || !location)
        throw Error('Azure document submission failed (' + response.status + ').');
      const url = new URL(location);
      if (url.origin !== base.origin) throw Error('Invalid Azure operation origin.');
      let result: AzureResult | undefined;
      for (let n = 0; n < 90; n++) {
        await delay(n === 0 ? 900 : 2000);
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000), redirect: 'error' });
        if (res.status === 429 || res.status >= 500) continue;
        if (!res.ok) throw Error('Azure document polling failed.');
        result = (await res.json()) as AzureResult;
        if (result.status === 'succeeded') break;
        if (result.status === 'failed') throw Error('Azure could not read this document.');
      }
      if (result?.status !== 'succeeded' || !result.analyzeResult)
        throw Error('Azure document processing timed out.');
      const fields = result.analyzeResult.documents?.[0]?.fields ?? {},
        v = readExpenseText(result.analyzeResult.content, i.currency);
      v.supplier = (fields.VendorName ?? fields.MerchantName)?.valueString ?? v.supplier;
      v.date = validDate((fields.InvoiceDate ?? fields.TransactionDate)?.valueDate) ?? v.date;
      v.invoiceReference = fields.InvoiceId?.valueString ?? v.invoiceReference;
      v.poReference = fields.PurchaseOrder?.valueString ?? v.poReference;
      const total = fields.InvoiceTotal ?? fields.Total,
        amount = total?.valueCurrency?.amount ?? total?.valueNumber;
      if (typeof amount === 'number' && Number.isFinite(amount)) v.amountMinor = cents(amount.toFixed(2));
      v.currency = total?.valueCurrency?.currencyCode ?? v.currency;
      v.confidence = total?.confidence ?? v.confidence;
      out.push(v);
    }
    return combine(out);
  }
}
export function expenseExtractor(): ExpenseDocumentExtractor {
  const mode =
    process.env.FSM_EXPENSE_OCR_MODE ??
    (process.env.NODE_ENV === 'production' ? 'production' : 'simulator');
  if (mode === 'production') return new AzureExpenseExtractor();
  if (mode === 'simulator' && process.env.NODE_ENV !== 'production') return new LocalExpenseExtractor();
  throw Error('Invalid expense OCR mode.');
}
