'use client';
import { useEffect, useState } from 'react';

type FileEntry = { id: string; caption: string; filename: string };

export function InvoiceFileLanding({
  invoice,
  file,
  tenant,
}: {
  invoice: string;
  file: string;
  tenant?: string;
}) {
  const [entry, setEntry] = useState<FileEntry>();
  const [status, setStatus] = useState<'loading' | 'signin' | 'unavailable' | 'ready'>('loading');
  useEffect(() => {
    const abort = new AbortController();
    setStatus('loading');
    setEntry(undefined);
    (async () => {
      const response = await fetch('/api/hub/invoiceFiles?id=' + encodeURIComponent(invoice), {
        cache: 'no-store',
        signal: abort.signal,
      });
      if (response.status === 401) return setStatus('signin');
      if (!response.ok) return setStatus('unavailable');
      const result = ((await response.json()) as FileEntry[]).find((row) => row.id === file);
      if (!result) return setStatus('unavailable');
      setEntry(result);
      setStatus('ready');
    })().catch(() => {
      if (!abort.signal.aborted) setStatus('unavailable');
    });
    return () => abort.abort();
  }, [invoice, file]);
  const params = new URLSearchParams({ kind: 'invoice', document: invoice, attachment: file });
  if (tenant) params.set('tenant', tenant);
  return (
    <main>
      <h1>Invoice attachment</h1>
      {status === 'loading' && <p role="status">Opening attachment…</p>}
      {status === 'signin' && (
        <>
          <p>Sign in to access this invoice attachment.</p>
          <a href={'/?' + params}>Sign in to the Client Hub</a>
        </>
      )}
      {status === 'unavailable' && <p role="alert">This attachment is unavailable.</p>}
      {status === 'ready' && entry && (
        <>
          <h2>{entry.caption}</h2>
          <a
            href={'/api/hub/invoiceFile?' + new URLSearchParams({ id: invoice, file })}
            download={entry.filename}
          >
            Download {entry.filename}
          </a>
        </>
      )}
    </main>
  );
}
