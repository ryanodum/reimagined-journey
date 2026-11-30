'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import { Alert, Feedback } from './ui';
type Transfer = { transferId: string; status: string; rowCount: number; quoteCount: number };
const fields = 'transferId status rowCount quoteCount';
const actions = { commit: 'commitQuoteCsv', cancel: 'cancelQuoteCsv', revert: 'revertQuoteCsv' } as const;
const template = 'quoteNumber,clientEmail,currency,itemName,quantity,unitPriceMinor\r\n';
export function QuoteImports() {
  const [batches, setBatches] = useState<Transfer[]>([]),
    [file, setFile] = useState<File | null>(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(''),
    [error, setError] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null),
    key = useRef<string | null>(null),
    upload = useRef<HTMLInputElement>(null);
  const load = useCallback(async () => {
    try {
      const data = await graph<{ quoteImportHistory: Transfer[] }>('{quoteImportHistory{' + fields + '}}');
      setBatches(data.quoteImportHistory);
    } catch (e) {
      setError(message(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  async function stage() {
    if (!file) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      key.current ??= crypto.randomUUID();
      const res = await fetch('/api/staff/quote-imports/' + key.current, {
        method: 'POST',
        body: file,
        headers: { 'content-type': 'text/csv' }
      });
      if (res.status === 401) {
        window.location.assign('/login');
        return;
      }
      const result = await res.json();
      if (!res.ok) throw Error(result.error?.message ?? 'The CSV upload failed.');
      setNotice(
        'Validated ' +
          result.rowCount +
          (result.rowCount === 1 ? ' row.' : ' rows.') +
          ' Review the batch before importing.'
      );
      setFile(null);
      key.current = null;
      if (upload.current) upload.current.value = '';
      await load();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function change(action: keyof typeof actions, id: string) {
    setBusy(true);
    setError('');
    setNotice('');
    const name = actions[action];
    try {
      await graph('mutation($input:QuoteImportActionInput!){' + name + '(input:$input){' + fields + '}}', {
        input: { transferId: id }
      });
      setConfirm(null);
      await load();
      setNotice(
        action === 'commit'
          ? 'Quotes imported.'
          : action === 'cancel'
            ? 'Import cancelled.'
            : 'Imported quotes reverted.'
      );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      <section className="builder-panel">
        <h2>Import historical quotes</h2>
        <p>
          Match customers by email, customer ID, or an unambiguous name. Use one row per line item and repeat
          the quote number for related rows.
        </p>
        <a
          href={'data:text/csv;charset=utf-8,' + encodeURIComponent(template)}
          download="quote-import-template.csv"
        >
          Download CSV template
        </a>
        <details>
          <summary>Accepted columns and limits</summary>
          <p>
            Include quoteNumber, clientEmail (or clientId or clientName), currency, itemName, quantity and
            unitPriceMinor. Prices use minor currency units. For example, 1250 USD represents $12.50.
          </p>
          <p>
            Optional columns include description, unitCostMinor, taxBps, discountBps, issuedAt, status and
            approvedAt. Enter percentage rates in basis points, such as 750 for 7.5%. The file supports 5,000
            rows and 100 lines per quote. An approved historical quote requires its approval date.
          </p>
        </details>
        <div className="pricebook-filter">
          <label>
            Quote CSV
            <input
              ref={upload}
              type="file"
              accept=".csv,text/csv"
              disabled={busy}
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                key.current = null;
                setError('');
              }}
            />
          </label>
          <button className="primary" disabled={busy || !file} onClick={stage}>
            Validate CSV
          </button>
        </div>
      </section>
      <section className="builder-panel">
        <h2>Import history</h2>
        {!batches.length && !error && <p>No quote imports yet.</p>}
        {batches.map((b) => (
          <div key={b.transferId} className="quote-import-item">
            <div>
              <strong>
                {titleCase(b.status)} · {b.quoteCount} {b.quoteCount === 1 ? 'quote' : 'quotes'}
              </strong>
              <small>
                {b.rowCount} {b.rowCount === 1 ? 'row' : 'rows'} · {b.transferId}
              </small>
            </div>
            <div className="builder-tools">
              {b.status === 'validated' && (
                <>
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={() => change('cancel', b.transferId)}
                  >
                    Cancel import
                  </button>
                  <button className="primary" disabled={busy} onClick={() => change('commit', b.transferId)}>
                    Import quotes
                  </button>
                </>
              )}
              {b.status === 'committed' &&
                (confirm === b.transferId ? (
                  <>
                    <button className="text-button" disabled={busy} onClick={() => setConfirm(null)}>
                      Keep quotes
                    </button>
                    <button
                      className="secondary"
                      disabled={busy}
                      onClick={() => change('revert', b.transferId)}
                    >
                      Confirm revert
                    </button>
                  </>
                ) : (
                  <button className="secondary" disabled={busy} onClick={() => setConfirm(b.transferId)}>
                    Revert batch
                  </button>
                ))}
            </div>
          </div>
        ))}
      </section>
    </>
  );
}
