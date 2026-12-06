export type Send = (name: string, input: Record<string, unknown>) => Promise<unknown>;
export interface Workspace {
  simulationAvailable: boolean;
  engagement: {
    id: string;
    company: string;
    currency: string;
    today: string;
    state: string;
    quoteRef: string;
  };
  accounts: { id: string; code: string; name: string; kind: string }[];
  feeds: {
    id: string;
    itemId: string;
    accountId: string;
    name: string;
    mode: string;
    type: string;
    balanceMinor: string;
    disconnectedAt: string | null;
  }[];
  transactions: {
    id: string;
    feedId: string;
    date: string;
    memo: string;
    amountMinor: string;
    state: string;
    suggestedAccount: string | null;
    automaticallyCategorized: boolean;
    needsAmendment: boolean;
    removed: boolean;
    approvedAccount: string | null;
    payoutMatches: {
      entryId: string;
      sequence: number;
      accountId: string;
      reference: string;
      arrival: string;
    }[];
    sourceAmountMinor: string | null;
    sourceDate: string | null;
  }[];
  tasks: {
    id: string;
    transactionId: string | null;
    periodId: string | null;
    resolutionReason: string | null;
    description: string;
    answer: string | null;
    state: string;
    audience: string;
  }[];
  messages: { id: string; speaker: string; body: string; sentAt: string }[];
  periods: { id: string; from: string; to: string; state: string; dueAt: string }[];
  reconciliations: {
    periodId: string;
    feedId: string;
    name: string;
    statementMinor: string | null;
    ledgerMinor: string;
    reviewedAt: string | null;
    status: 'pending' | 'reviewed' | 'stale';
  }[];
  catchups: { id: string; firstMonth: string; months: number; quoteRef: string; state: string }[];
  trend: { month: string; incomeMinor: string; expenseMinor: string; profitMinor: string }[];
  summary: Report;
  activeQuickBooksConnections: number;
  ocr: {
    id: string;
    supplier: string | null;
    reference: string | null;
    totalMinor: string | null;
    state: string;
  }[];
}
export interface Report {
  kind: string;
  currency: string;
  from: string;
  to: string;
  metrics: Record<string, string>;
  lines: { group: string; label: string; amountMinor: string; debitMinor?: string; creditMinor?: string }[];
}
export const money = (v: string) => {
  const n = BigInt(v),
    a = n < 0n ? -n : n;
  return (
    (n < 0n ? '−' : '') + '$' + (a / 100n).toLocaleString('en-US') + '.' + String(a % 100n).padStart(2, '0')
  );
};
export function cents(value: string) {
  const m = /^(-?)(\d{1,16})(?:\.(\d{1,2}))?$/.exec(value);
  if (!m) throw Error('Enter a US dollar amount with up to two decimal places.');
  return ((BigInt(m[2]) * 100n + BigInt((m[3] ?? '').padEnd(2, '0'))) * (m[1] ? -1n : 1n)).toString();
}
export const value = (f: FormData, k: string) => String(f.get(k) ?? '');
export function download(r: { base64: string; filename: string; mime: string }) {
  const bytes = Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: r.mime }));
  const link = document.createElement('a');
  link.download = r.filename;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export interface PaneProps {
  w: Workspace;
  operator: boolean;
  send: Send;
  run: (name: string, input: Record<string, unknown>, ok: string) => Promise<void>;
}
