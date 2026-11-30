export type ReportFilter = {
  column: string;
  test: 'equals' | 'contains' | 'gte' | 'lte' | 'gt' | 'lt' | 'neq';
  value: string;
};
export type ReportMetric = {
  column: string;
  aggregate: 'count' | 'distinct' | 'sum' | 'mean' | 'min' | 'max';
};
export type ReportSeries = { dataset: string; metrics: ReportMetric[]; filters: ReportFilter[] };
export type CustomReportPlan = {
  kind: 'summary' | 'table';
  series: ReportSeries[];
  groupBy: string[];
  columns: string[];
  chart: 'bar' | 'line' | 'table';
  from?: string;
  to?: string;
};
export interface CustomReportSchema {
  key: string;
  label: string;
  columns: string[];
  monetary: string[];
}
export interface ReportOutput {
  columns: { key: string; label: string; kind: 'text' | 'money' | 'number' }[];
  rows: Record<string, string | null>[];
  totalRows: number;
  chart: 'bar' | 'line' | 'table';
  page: number;
  pageCount: number;
  asOf: string;
}
export type CustomReportRecord = {
  id: string;
  title: string;
  ownerId: string;
  visibility: 'private' | 'all_admins';
  revision: number;
  publishedRevision: number | null;
};
