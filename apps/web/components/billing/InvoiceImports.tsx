'use client';
import { useWebLocale } from '../WebLocale';
import { useEffect, useRef, useState } from 'react';
import { Alert, Feedback } from '../ui';
import { OfficeOperations, useOfficeOperations } from '../OfficeOperations';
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
  const reversal = useRef<{batch:string;key:string}|null>(null);
  const operations = useOfficeOperations('billing', op => {
    if (op.state === 'failed') {
      setError(op.errorMessage ?? t('Import failed.'));
      // A confirmed rejection has no financial effects. A corrected attempt needs a new receipt.
      if (op.id === key.current) key.current = '';
    }
    else if (op.kind==='invoice-import') {
      setNotice(op.affected+t(' invoices imported.'));
      if (op.id===key.current) { setFile(null);key.current=''; }
    } else { setNotice(t('Import reversed.'));setConfirm(''); }
    if (op.kind==='invoice-revert') reversal.current=null;
    void load().catch(e=>setError(message(e)));
  },authorized.current);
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
    await operations.submit(key.current,file);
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
          <OfficeOperations rows={operations.rows} unavailable={operations.unavailable} />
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
                              if (reversal.current?.batch!==b.id)
                                reversal.current={batch:b.id,key:crypto.randomUUID()};
                              await operations.submit(reversal.current.key,{kind:'invoice-revert',batchId:b.id});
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
