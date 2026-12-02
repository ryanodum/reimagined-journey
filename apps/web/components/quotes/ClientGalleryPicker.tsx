'use client';
import { useState } from 'react';
import { graph, message } from '../../lib/staff';
import {
  galleryChoicesQuery,
  galleryReuseCommand,
  type GalleryPage,
  type GallerySource,
} from '../../../../packages/contracts/src/quote-gallery';
export function ClientGalleryPicker({
  quote,
  selected,
  onSelect,
}: {
  quote: string;
  selected: string[];
  onSelect: (id: string) => void;
}) {
  const [page, setPage] = useState<GalleryPage | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function load(after: string | null) {
    setBusy(true);
    setError('');
    try {
      setPage(
        (await graph<{ quoteGalleryChoices: GalleryPage }>(galleryChoicesQuery, { quote, after }))
          .quoteGalleryChoices,
      );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function select(photo: GallerySource) {
    setBusy(true);
    setError('');
    try {
      const result = await graph<{ reuseGalleryPhoto: string }>(galleryReuseCommand, {
        input: { quoteId: quote, assetId: photo.assetId, originKey: photo.originKey },
      });
      onSelect(result.reuseGalleryPhoto);
      setPage(null);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <button type="button" disabled={busy} onClick={() => void load(null)}>
        Choose a client photo
      </button>
      {page && (
        <fieldset>
          <legend>Client photos</legend>
          {!page.items.length && <p>No available photos.</p>}
          {page.items.map((p) => (
            <button
              type="button"
              key={p.originKey}
              disabled={busy || selected.includes(p.assetId)}
              onClick={() => void select(p)}
            >
              {p.name} · {p.source} · {p.title}
            </button>
          ))}
          {page.nextCursor && (
            <button type="button" disabled={busy} onClick={() => void load(page.nextCursor)}>
              More photos
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => setPage(null)}>
            Close photo picker
          </button>
        </fieldset>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
