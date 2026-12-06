'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import QuoteProposal from '../../../../packages/ui/src/QuoteProposal';
import { previewQuote, assetUrl, type PublicQuote } from './model';
import { message } from '../../lib/staff';
import { Alert } from '../ui';
export function QuotePreview({ id }: { id: string }) {
  const [quote, setQuote] = useState<PublicQuote | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    previewQuote(id)
      .then((q) => {
        if (live) setQuote(q);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [id]);
  return (
    <section className="quote-screen">
      <Link href={'/quotes/' + id}>← Back to quote</Link>
      <Alert>{error}</Alert>
      {quote ? (
        <QuoteProposal
          key={quote.id + quote.revision}
          quote={quote}
          readOnly
          logoUrl={'/api/quote-logo/' + encodeURIComponent(id)}
          assetUrl={(a) => assetUrl(id, a)}
          loadSelection={(selected,option) => previewQuote(id, selected,option)}
        />
      ) : (
        !error && <p role="status">Loading preview…</p>
      )}
    </section>
  );
}
