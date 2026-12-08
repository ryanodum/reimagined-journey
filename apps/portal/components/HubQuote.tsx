'use client';
import { useCallback, useEffect, useState } from 'react';
import type { PublicQuote, QuoteActionResult } from '../../../packages/contracts/src/quote-proposal';
import QuoteDeposit from './QuoteDeposit';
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
      depositPayment={!preview && ['approved','converted'].includes(quote.status) && quote.depositMode!=='none' && <QuoteDeposit quote={id}/>}
      key={quote.id + '-' + quote.revision}
      quote={quote}
      readOnly={preview}
      selectionEnabled={quote.canSelectOptions}
      assetUrl={(asset) => '/api/hub/quoteMedia' + suffix + '&asset=' + encodeURIComponent(asset)}
      logoUrl={'/api/hub/quoteLogo' + suffix}
      pdfUrl={'/api/hub/pdf?kind=quote&id=' + encodeURIComponent(id)}
      loadSelection={(selectedIds,selectedOptionId) =>
        hubApi<PublicQuote>('quoteSelection' + suffix, { expectedRevision: quote.revision, selectedIds,selectedOptionId })
      }
      approve={async (input) => {
        const approved=await hubApi<QuoteActionResult>('quoteApprove' + suffix, input);
        setQuote(previous=>previous && {...previous,status:approved.status,depositMinor:approved.depositMinor,totalMinor:approved.totalMinor});
        return approved;
      }}
      requestChanges={(input) => hubApi<QuoteActionResult>('quoteChanges' + suffix, input)}
    />
  );
}
