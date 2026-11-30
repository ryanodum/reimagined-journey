'use client';
import { useCallback, useEffect, useState } from 'react';
import type { PublicQuote, QuoteActionResult } from '../../../packages/contracts/src/quote-proposal';
import QuoteProposal from '../../../packages/ui/src/QuoteProposal';
import type { DocumentSummary } from './model';
import { errorText, hubApi } from './model';

export default function HubQuote({ document, preview }: { document: DocumentSummary; preview: boolean }) {
  const id = document.id;
  const [quote, setQuote] = useState<(PublicQuote & { canSelectOptions: boolean }) | null>(null);
  const [error, setError] = useState('');
  const [historical, setHistorical] = useState(false);
  const suffix = '?id=' + encodeURIComponent(id);
  const load = useCallback(async () => {
    setError('');
    try {
      setQuote(await hubApi<PublicQuote & { canSelectOptions: boolean }>('quote' + suffix));
    } catch (e) {
      setHistorical((e as { code?: string }).code === 'CONFLICT');
      setError(errorText(e));
    }
  }, [suffix]);
  useEffect(() => {
    void load();
  }, [load]);
  if (!quote && historical)
    return (
      <section>
        <h2>Quote {document.number}</h2>
        <p>{error}</p>
        <a href={'/api/hub/pdf?kind=quote&id=' + encodeURIComponent(id)} target="_blank" rel="noopener">
          Open printable PDF
        </a>
      </section>
    );
  if (!quote)
    return error ? (
      <section>
        <p role="alert">{error}</p>
        <button className="secondary" onClick={() => void load()}>
          Reload quote
        </button>
      </section>
    ) : (
      <p role="status">Loading your quote…</p>
    );
  return (
    <QuoteProposal
      key={quote.id + '-' + quote.revision}
      quote={quote}
      readOnly={preview}
      selectionEnabled={quote.canSelectOptions}
      assetUrl={(asset) => '/api/hub/quoteMedia' + suffix + '&asset=' + encodeURIComponent(asset)}
      logoUrl={'/api/hub/quoteLogo' + suffix}
      pdfUrl={'/api/hub/pdf?kind=quote&id=' + encodeURIComponent(id)}
      loadSelection={(selectedIds) =>
        hubApi<PublicQuote>('quoteSelection' + suffix, { expectedRevision: quote.revision, selectedIds })
      }
      approve={(input) => hubApi<QuoteActionResult>('quoteApprove' + suffix, input)}
      requestChanges={(input) => hubApi<QuoteActionResult>('quoteChanges' + suffix, input)}
    />
  );
}
