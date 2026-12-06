export interface ReportSelection {
  dataset: string;
  columns: string[];
  dateBasis: string;
  from?: string;
  to?: string;
  clientId?: string;
  status?: string;
  workerId?: string;
  jobId?: string;
  accountingCode?: string;
  checklistId?: string;
  questionIds?: string[];
  includeAccountBenchmark?: boolean;
}
type Dataset = { key: string; columns: string[]; dateBases: string[] };
const hiddenByDefault = ['id', 'clientId', 'jobId', 'actorId', 'objectId'];
const textFilters = ['from', 'to', 'clientId', 'status', 'workerId', 'jobId', 'accountingCode', 'checklistId'] as const;

export function restoreReportSelection(dataset: Dataset, params: URLSearchParams): ReportSelection {
  const selected = [...new Set(params.getAll('column'))].filter(key => dataset.columns.includes(key));
  const basis = params.get('dateBasis');
  const selection: ReportSelection = {
    dataset: dataset.key,
    columns: selected.length ? selected : dataset.columns.filter(key => !hiddenByDefault.includes(key)),
    dateBasis: basis && dataset.dateBases.includes(basis) ? basis : dataset.dateBases[0],
    includeAccountBenchmark: params.get('benchmark') === '1',
  };
  for (const key of textFilters) {
    const value = params.get(key);
    if (value) selection[key] = value;
  }
  if (selection.checklistId) selection.questionIds = params.getAll('question');
  return selection;
}

export function updateReportUrl(url: URL, dataset: Dataset, selection: ReportSelection) {
  const params = url.searchParams;
  for (const key of textFilters) {
    if (selection[key]) params.set(key, selection[key]);
    else params.delete(key);
  }
  if (selection.dateBasis === dataset.dateBases[0]) params.delete('dateBasis');
  else params.set('dateBasis', selection.dateBasis);
  if (selection.includeAccountBenchmark) params.set('benchmark', '1');
  else params.delete('benchmark');
  params.delete('question');
  for (const id of selection.questionIds ?? []) params.append('question', id);
  params.delete('column');
  const defaults = dataset.columns.filter(key => !hiddenByDefault.includes(key));
  if (defaults.join(',') !== selection.columns.join(',')) {
    for (const key of selection.columns) params.append('column', key);
  }
  return url;
}
