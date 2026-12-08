'use client';
import { useEffect, useState } from 'react';
import {BrandHeading,brandStyle,type Brand} from './CustomerBrand';
import { errorText, hubApi } from './model';
type Intent = {
  id: string;
  active: boolean;
  pending: boolean;
  terms: {
    title: string;
    amountMinor: string | null;
    lineAmountMinor: string | null;
    currency: string;
    mode: string;
    rrule: string | null;
    anchorDate: string;
    tzid: string;
  };
};
type Model = {
  requests: Intent[];
  methods: { id: string; brand: string | null; type: string; lastFour: string }[];
  consentText: string;
};
export default function RecurringAuthorizations() {
  const [model, setModel] = useState<Model | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const [brand,setBrand]=useState<Brand|null>(null);
  useEffect(()=>{
    let live=true;
    hubApi<Brand>('business').then(value=>{if(live)setBrand(value);}).catch(()=>{});
    return ()=>{live=false;};
  },[]);
  const refresh = () => hubApi<Model>('recurring').then(setModel);
  useEffect(() => {
    void refresh().catch((e) => {
      if ((e as { status?: number }).status === 401) {
        const q = new URLSearchParams(window.location.search);
        if (q.get('request'))
          try {
            localStorage.setItem('fsm_requested_mandate', JSON.stringify({
              request:q.get('request'), tenant:q.get('tenant'), until:Date.now()+30*60000
            }));
          } catch { /* Verification also works without a saved destination. */ }
        window.location.replace('/?tenant=' + encodeURIComponent(q.get('tenant') ?? ''));
      } else setError(errorText(e));
    });
  }, []);
  async function act(requestId: string, action: 'authorize' | 'withdraw', f: FormData) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await hubApi('recurringConsent', {
        requestId,
        action,
        ...(action === 'authorize' ? { methodId: f.get('method'), consent: f.has('confirm') } : {}),
      });
      await refresh();
      setNotice(action === 'authorize' ? 'Automatic payments authorized.' : 'Automatic payments withdrawn.');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const requested = model ? new URLSearchParams(window.location.search).get('request') : null;
  return (
    <main className="hub-main" style={brandStyle(brand)}><BrandHeading brand={brand}/>
      <p>
        <a href="/">Back to Client Hub</a>
      </p>
      <h1>Automatic payments</h1>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {requested && !model?.requests.some(r=>r.id===requested) && <p role="status">This authorization is unavailable or expired. Contact your service team for a new request.</p>}
      {!requested && model?.requests.length === 0 && <p>You have no pending or active automatic payment authorizations.</p>}
      {model?.requests
        .filter(
          (r) =>
            !new URLSearchParams(window.location.search).get('request') ||
            new URLSearchParams(window.location.search).get('request') === r.id,
        )
        .map((r) => (
          <form
            key={r.id}
            className="card"
            onSubmit={(e) => {
              e.preventDefault();
              void act(r.id, r.active ? 'withdraw' : 'authorize', new FormData(e.currentTarget));
            }}
          >
            <h2>{r.terms.title}</h2>
            <p>
              {new Intl.NumberFormat(undefined, { style: 'currency', currency: r.terms.currency }).format(
                Number(r.terms.amountMinor ?? r.terms.lineAmountMinor ?? '0') / 100,
              )}{' '}
              plus applicable taxes{' '}
              {r.terms.mode === 'per_visit' ? 'per completed visit' : label(r.terms.rrule)} from{' '}
              {r.terms.anchorDate}.
            </p>
            {r.active ? (
              <p>Automatic payments are active.</p>
            ) : (
              <>
                <label>
                  Payment method
                  <select required name="method" aria-label="Payment method">
                    <option value="">Choose a saved method</option>
                    {model.methods.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.brand ?? m.type} ending in {m.lastFour}
                      </option>
                    ))}
                  </select>
                </label>
                {!model.methods.length && (
                  <p>
                    Add a payment method in your <a href="/?tab=Wallet">Client Hub wallet</a>.
                  </p>
                )}
                <label>
                  <input name="confirm" type="checkbox" required /> {model.consentText}
                </label>
              </>
            )}
            <button disabled={busy || (!r.active && !model.methods.length)}>
              {r.active ? 'Withdraw authorization' : 'Authorize automatic payments'}
            </button>
          </form>
        ))}
    </main>
  );
}
function label(rule: string | null) {
  const bits = Object.fromEntries((rule ?? 'FREQ=MONTHLY;INTERVAL=1').split(';').map((x) => x.split('=')));
  const units: Record<string, string> = { DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month', YEARLY: 'year' };
  const n = Number(bits.INTERVAL ?? 1);
  return 'every ' + (n === 1 ? '' : n + ' ') + units[bits.FREQ] + (n === 1 ? '' : 's');
}
