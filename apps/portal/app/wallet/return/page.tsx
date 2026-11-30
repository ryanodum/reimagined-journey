'use client';

import { useEffect, useRef, useState } from 'react';
import { errorText, hubApi } from '../../../components/model';

export default function WalletReturn() {
  const launched = useRef(false);
  const [result, setResult] = useState<'loading' | 'saved' | 'error'>('loading');
  const [detail, setDetail] = useState('');
  async function complete() {
    const params = new URLSearchParams(window.location.search);
    const setupId = params.get('setup');
    if (!setupId || !/^[a-f0-9-]{36}$/i.test(setupId)) {
      setDetail('This payment setup link is invalid.');
      setResult('error');
      return;
    }
    if (params.get('cancelled') === '1') {
      setDetail('Card setup was cancelled.');
      setResult('error');
      return;
    }
    setResult('loading');
    try {
      await hubApi('walletComplete', { setupId });
      setResult('saved');
    } catch (error) {
      const code = (error as { code?: string }).code;
      setDetail(
        code === 'UNAUTHORIZED' || code === 'REVERIFY'
          ? 'Open a fresh Client Hub sign-in link, then return to this page and try again.'
          : errorText(error)
      );
      setResult('error');
    }
  }
  useEffect(() => {
    if (launched.current) return;
    launched.current = true;
    void complete();
  }, []);
  return (
    <main className="access">
      <section className="access-inner">
        <h1>
          {result === 'loading'
            ? 'Verifying your card…'
            : result === 'saved'
              ? 'Your card was saved.'
              : 'Card setup'}
        </h1>
        {detail && result === 'error' && <p role="alert">{detail}</p>}
        <div className="wallet-actions">
          {result === 'error' && (
            <button className="secondary" onClick={() => void complete()}>
              Try again
            </button>
          )}
          <a className="back" href="/">
            Return to Client Hub
          </a>
        </div>
      </section>
    </main>
  );
}
