'use client';
import { useEffect, useRef, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert } from '../ui';
export function SocialConsent() {
  const [params, setParams] = useState<URLSearchParams | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    once = useRef(false);
  const finish = async (p: URLSearchParams) => {
    setBusy(true);
    try {
      await graph('mutation($i:SocialConsentInput!){finishSocialConsent(input:$i){count}}', {
        i: { state: p.get('state'), code: p.get('code'), simulate: p.has('simulate') }
      });
      location.replace('/marketing?tab=social');
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };
  useEffect(() => {
    if (once.current) return;
    once.current = true;
    const p = new URLSearchParams(location.search);
    history.replaceState({}, '', location.pathname);
    setParams(p);
    if (p.has('error')) setError('The account connection was declined.');
    else if (!p.has('simulate')) {
      if (p.has('state') && p.has('code')) void finish(p);
      else setError('Open the authorization link from your marketing workspace.');
    }
  }, []);
  return (
    <main className="studio">
      <section className="studio-panel">
        <h1>Connect publishing destinations</h1>
        <Alert>{error}</Alert>
        {params?.has('simulate') && !error ? (
          <>
            <p>
              Authorize this workspace to publish approved posts to local{' '}
              {params.get('simulate') === 'meta' ? 'Facebook and Instagram' : 'Google Business Profile'}{' '}
              destinations.
            </p>
            <button className="primary" disabled={busy} onClick={() => finish(params)}>
              Authorize local connection
            </button>
          </>
        ) : (
          !error && <p>Completing authorization…</p>
        )}
        <p>
          <a href="/marketing">Return to marketing</a>
        </p>
      </section>
    </main>
  );
}
