'use client';
import { useEffect, useRef, useState } from 'react';
function randomSecret() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}
export function VisitConsent({ host, slug, forms }: { host: string; slug: string; forms: string[] }) {
  const prefix = 'fieldwork-site-analytics:' + host + ':',
    pageView = useRef(''),
    [consented, setConsent] = useState(false),
    [ready, setReady] = useState(false),
    formList = forms.join(',');
  useEffect(() => {
    try {
      setConsent(localStorage.getItem(prefix + 'consent') === 'yes');
      setReady(true);
    } catch {
      setReady(false);
    }
  }, [prefix]);
  useEffect(() => {
    if (!ready || !consented) return;
    let disposed = false;
    const controller = new AbortController();
    const visitor = localStorage.getItem(prefix + 'visitor') ?? randomSecret(),
      session = sessionStorage.getItem(prefix + 'session') ?? randomSecret();
    localStorage.setItem(prefix + 'visitor', visitor);
    sessionStorage.setItem(prefix + 'session', session);
    const path = '/api/sites/' + encodeURIComponent(host) + '/visits',
      key = prefix + 'receipt:' + slug;
    if (!pageView.current) pageView.current = crypto.randomUUID();
    let visit: { visitId: string; visitToken: string } | null = null;
    const source = new URLSearchParams(location.search).get('utm_source');
    const recording = fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug,
        consent: true,
        visitorKey: visitor,
        sessionKey: session,
        viewId: pageView.current,
        ...(source ? { source: source.slice(0, 120) } : {})
      }),
      signal: controller.signal
    })
      .then(async (r) => {
        if (r.ok && !disposed) {
          visit = await r.json();
          sessionStorage.setItem(key, JSON.stringify(visit));
        }
      })
      .catch(() => {});
    async function linked(data: unknown, source?: MessageEventSource | null) {
      if (disposed || localStorage.getItem(prefix + 'consent') !== 'yes' || !data || typeof data !== 'object')
        return;
      const d = data as Record<string, string>;
      if (
        d.type !== 'fieldwork-booking-receipt' ||
        !formList.split(',').includes(d.formToken) ||
        !/^[a-f0-9-]{36}$/i.test(d.requestId) ||
        !/^[a-f0-9]{64}$/.test(d.receiptToken)
      )
        return;
      if (
        source &&
        !Array.from(document.querySelectorAll<HTMLIFrameElement>('.site-intake')).some(
          (frame) => frame.contentWindow === source && new URL(frame.src).pathname === '/book/' + d.formToken
        )
      )
        return;
      await recording;
      if (!visit || disposed) return;
      try {
        await fetch(path + '/' + visit.visitId + '/receipt', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            visitToken: visit.visitToken,
            sessionKey: session,
            formToken: d.formToken,
            requestId: d.requestId,
            receiptToken: d.receiptToken
          }),
          signal: controller.signal
        });
      } catch {
        /* A network interruption must not invalidate an already confirmed appointment. */
      }
    }
    const receive = (e: MessageEvent) => {
      if (e.origin === location.origin) void linked(e.data, e.source);
    };
    const direct = (e: Event) => void linked((e as CustomEvent).detail);
    window.addEventListener('message', receive);
    window.addEventListener('fieldwork-booking-receipt', direct);
    return () => {
      disposed = true;
      controller.abort();
      window.removeEventListener('message', receive);
      window.removeEventListener('fieldwork-booking-receipt', direct);
    };
  }, [host, slug, formList, consented, ready, prefix]);
  if (!ready) return null;
  return (
    <button
      className="site-statistics"
      onClick={() => {
        if (consented) {
          for (const store of [localStorage, sessionStorage])
            for (const k of Object.keys(store)) if (k.startsWith(prefix)) store.removeItem(k);
          pageView.current = '';
          setConsent(false);
        } else {
          localStorage.setItem(prefix + 'consent', 'yes');
          setConsent(true);
        }
      }}
    >
      {consented ? 'Turn off website analytics' : 'Allow anonymous website analytics'}
    </button>
  );
}
