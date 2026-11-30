'use client';
import { useEffect, useState } from 'react';
export function InvoiceFiles({ id }: { id: string }) {
  const [files, setFiles] = useState<{ id: string; caption: string; filename: string }[]>([]),
    [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setFiles([]);
    setError('');
    fetch('/api/hub/invoiceFiles?id=' + encodeURIComponent(id), {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (r) => {
        if (!r.ok) throw Error('Invoice attachments are unavailable.');
        setFiles(await r.json());
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [id]);
  if (error) return <p role="alert">{error}</p>;
  if (!files.length) return null;
  return (
    <section>
      <h3>Invoice attachments</h3>
      <ul>
        {files.map((f) => (
          <li key={f.id}>
            <a
              href={'/api/hub/invoiceFile?id=' + encodeURIComponent(id) + '&file=' + encodeURIComponent(f.id)}
              download={f.filename}
            >
              {f.caption}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
