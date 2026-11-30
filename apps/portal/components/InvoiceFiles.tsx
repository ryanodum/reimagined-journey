'use client';
import { useEffect, useState } from 'react';
export function InvoiceFiles({ id }: { id: string }) {
  const [files, setFiles] = useState<{ id: string; caption: string; filename: string; mimeType: string }[]>(
      []
    ),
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
  const images = files.filter((f) => f.mimeType.startsWith('image/')),
    documents = files.filter((f) => !f.mimeType.startsWith('image/'));
  return (
    <>
      {[
        { heading: 'Invoice images', files: images },
        { heading: 'Invoice attachments', files: documents },
      ].map(
        (group) =>
          group.files.length > 0 && (
            <section key={group.heading}>
              <h3>{group.heading}</h3>
              <ul>
                {group.files.map((f) => {
                  const url = '/api/hub/invoiceFile?' + new URLSearchParams({ id, file: f.id });
                  return (
                    <li key={f.id}>
                      <a href={url} download={f.filename}>
                        {['image/jpeg', 'image/png', 'image/webp'].includes(f.mimeType) && (
                          <img
                            src={url}
                            alt=""
                            loading="lazy"
                            style={{
                              display: 'block',
                              maxWidth: '100%',
                              maxHeight: 160,
                              objectFit: 'contain',
                            }}
                          />
                        )}
                        {f.caption}
                      </a>
                    </li>
                  );
                })}
              </ul>
            </section>
          )
      )}
    </>
  );
}
