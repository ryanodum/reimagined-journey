'use client';
import { useWebLocale } from '../WebLocale';
import { useEffect, useRef, useState } from 'react';
import { Alert, Feedback } from '../ui';
import { OfficeOperations, useOfficeOperations } from '../OfficeOperations';
import { useWorkspaceActor } from '../WorkspaceActor';
import { expectedWorkspaceHeader } from '../../../../packages/contracts/src/workspace-actor';
import { graph, message } from '../../lib/staff';

type Batch = {
  id: string;
  filename: string;
  state: string;
  rowCount: number;
  documentCount: number;
  createdAt: string;
};
const fields = 'id filename state rowCount documentCount createdAt';
export function InvoiceImports() {
  const { t, systemValue } = useWebLocale();
  const [batches, setBatches] = useState<Batch[]>([]),
    [file, setFile] = useState<File | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [confirm, setConfirm] = useState('');
  const key = useRef(''),
    authorized = useRef(false);
  const reversal = useRef<{ batch: string; key: string } | null>(null);
  const operations = useOfficeOperations(
    'billing',
    (op) => {
      if (op.state === 'failed') {
        setError(op.errorMessage ?? t('Import failed.'));
        // A confirmed rejection has no financial effects. A corrected attempt needs a new receipt.
        if (op.id === key.current) key.current = '';
      } else if (op.kind === 'invoice-import') {
        setNotice(op.affected + t(' invoices imported.'));
        if (op.id === key.current) {
          setFile(null);
          key.current = '';
        }
      } else {
        setNotice(t('Import reversed.'));
        setConfirm('');
      }
      if (op.kind === 'invoice-revert') reversal.current = null;
      void load().catch((e) => setError(message(e)));
    },
    authorized.current
  );
  const actor = useWorkspaceActor();
  async function downloadReport(id: string) {
    try {
      const response = await fetch('/api/staff/operations/' + id, {
        cache: 'no-store',
        headers: actor ? { [expectedWorkspaceHeader]: actor } : {}
      });
      const result = await response.json();
      if (!response.ok || !result.errorReportCsv) throw Error(t('Error report unavailable.'));
      const url = URL.createObjectURL(new Blob([result.errorReportCsv], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'invoice-errors.csv';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(message(e));
    }
  }
  async function load() {
    const r = await graph<{ invoiceImports: Batch[] }>('{invoiceImports{' + fields + '}}');
    authorized.current = true;
    setBatches(r.invoiceImports);
  }
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, []);
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      await load();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function upload() {
    if (!file) return;
    if (!key.current) key.current = crypto.randomUUID();
    await operations.submit(key.current, file);
  }
  return (
    <section>
      <h1>{t('Invoice imports')}</h1>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      {authorized.current && (
        <>
          <p>
            {t(
              'Jobber CSV, Housecall Pro CSV and Excel / Spreadsheet CSV are detected automatically. Group lines by invoice number. Include the paid amount or remaining balance for partially paid invoices.'
            )}
          </p>
          <OfficeOperations rows={operations.rows} unavailable={operations.unavailable} />
          {operations.rows.map(
            (op) =>
              op.kind === 'invoice-import' &&
              'hasErrorReport' in op &&
              op.hasErrorReport === true && (
                <p key={op.id}>
                  {op.label} ·{' '}
                  <button type="button" onClick={() => void downloadReport(op.id)}>
                    {t('Download error report')}
                  </button>
                </p>
              )
          )}
          <a href="/invoice-import-template.csv" download>
            {t('Download CSV template')}
          </a>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run(upload);
            }}
          >
            <label>
              {t('Invoice CSV')}
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  key.current = '';
                }}
              />
            </label>
            <button className="primary" disabled={!file || busy || operations.pending}>
              {t('Import invoices')}
            </button>
          </form>
          <h2>{t('Import history')}</h2>
          {!batches.length ? (
            <p>{t('No invoice files have been imported.')}</p>
          ) : (
            <ul>
              {batches.map((b) => (
                <li key={b.id}>
                  <strong>{b.filename}</strong> · {b.documentCount}
                  {t(' invoices · ')}
                  {b.rowCount}
                  {t(' rows · ')}
                  {systemValue(b.state)}
                  {b.state === 'committed' &&
                    (confirm === b.id ? (
                      <div>
                        <p>{t('Reverse every unchanged invoice in this batch?')}</p>
                        <button
                          className="secondary"
                          disabled={busy || operations.pending}
                          onClick={() =>
                            run(async () => {
                              if (reversal.current?.batch !== b.id)
                                reversal.current = { batch: b.id, key: crypto.randomUUID() };
                              await operations.submit(reversal.current.key, {
                                kind: 'invoice-revert',
                                batchId: b.id
                              });
                            })
                          }
                        >
                          {t('Confirm reversal')}
                        </button>
                        <button onClick={() => setConfirm('')}>{t('Cancel')}</button>
                      </div>
                    ) : (
                      <button className="secondary" onClick={() => setConfirm(b.id)}>
                        {t('Reverse import')}
                      </button>
                    ))}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
