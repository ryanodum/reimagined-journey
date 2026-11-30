'use client';
import { useWebLocale } from '../WebLocale';
import { useEffect, useRef, useState } from 'react';
import { Alert, Feedback } from '../ui';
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
    const result = await fetch('/api/staff/invoice-imports/' + key.current, {
      method: 'POST',
      headers: { 'content-type': 'text/csv', 'x-invoice-filename': encodeURIComponent(file.name) },
      body: file
    });
    const output = await result.json();
    if (!result.ok) throw new Error(output.error?.message ?? 'Import failed.');
    setNotice(output.documentCount + t(' invoices imported.'));
    setFile(null);
    key.current = '';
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
              'Import historical invoices as UTF-8 CSV. Group line items by invoice number and identify each customer by ID, email or exact name. Enter each complete line price in currency minor units.'
            )}
          </p>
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
            <button className="primary" disabled={!file || busy}>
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
                          disabled={busy}
                          onClick={() =>
                            run(async () => {
                              await graph(
                                'mutation($b:ID!){revertInvoiceImport(batchId:$b){id state}}',
                                {
                                  b: b.id
                                }
                              );
                              setNotice(t('Import reversed.'));
                              setConfirm('');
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
