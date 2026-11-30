'use client';
import { useState } from 'react';
import { graph, message } from '../../../../lib/staff';
export default function DataExportPage() {
  const [working, setWorking] = useState(false),
    [err, setError] = useState(''),
    [file, setFile] = useState<{ id: string; digest: string } | null>(null);
  async function prepare() {
    setWorking(true);
    setError('');
    try {
      const r = await graph<{ requestDataExport: { id: string; digest: string } }>(
        'mutation($i:DataExportInput!){requestDataExport(input:$i){id digest}}',
        { i: { commandId: crypto.randomUUID() } },
      );
      setFile(r.requestDataExport);
    } catch (e) {
      setError(message(e));
    } finally {
      setWorking(false);
    }
  }
  return (
    <main>
      <div className="pagehead">
        <h1>Data exports</h1>
      </div>
      <section className="panel">
        <h2>Download workspace records</h2>
        <p>
          Get customer CSV and vCard files, work and payment ledgers, document PDFs, and invoice attachment
          originals. The archive preserves record IDs and includes file checksums.
        </p>
        <button className="primary" disabled={working} onClick={prepare}>
          {working ? 'Preparing archive…' : 'Prepare workspace archive'}
        </button>
        {err && <p role="alert">{err}</p>}
        {file && (
          <div className="detail-row">
            <a href={'/api/exports/' + file.id} download>
              Download ZIP archive
            </a>
            <p>
              SHA-256 <code>{file.digest}</code>
            </p>
          </div>
        )}
      </section>
    </main>
  );
}
