'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';

type Rule = { id: string; topic: string; action: string; template: string; count: number; active: boolean };
type View = {
  rules: Rule[];
  deliveries: {
    id: string;
    state: string;
    sourceId: string;
    action: string;
    detail: string | null;
    receipt: string | null;
  }[];
  site: { token: string; origin: string } | null;
  endpoint: string | null;
};
const labels: Record<string, string> = {
  contact: 'Sync contact',
  customer_mail: 'Mail customer',
  neighbor_mail: 'Mail neighbors',
  review: 'Enroll in review campaign',
  'client.changed': 'Contact changed',
  'job.closed': 'Job closed',
  'payment.settled': 'Payment received',
};
export function PartnerMarketingPanel({ provider }: { provider: string }) {
  const [view, setView] = useState<View | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const [action, setAction] = useState(provider === 'nicejob' ? 'review' : 'customer_mail'),
    [topic, setTopic] = useState('job.closed'),
    [template, setTemplate] = useState(''),
    [count, setCount] = useState(1),
    [origin, setOrigin] = useState(''),
    [active, setActive] = useState(true);
  const site = provider === 'nicejob_sites';
  async function load() {
    const r = await graph<{ marketingPartnerWorkspace: View }>(
      'query($p:String!){marketingPartnerWorkspace(provider:$p)}',
      { p: provider },
    );
    setView(r.marketingPartnerWorkspace);
    if (r.marketingPartnerWorkspace.site) setOrigin(r.marketingPartnerWorkspace.site.origin);
  }
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, [provider]);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (site) await graph('mutation($o:String!){configureNiceJobSite(origin:$o)}', { o: origin.trim() });
      else
        await graph('mutation($i:MarketingPartnerRuleInput!){configureMarketingPartner(input:$i)}', {
          i: {
            provider,
            topic: action === 'contact' ? 'client.changed' : action === 'review' ? 'job.closed' : topic,
            action,
            template: action === 'contact' ? '' : template,
            count: action === 'neighbor_mail' ? count : 1,
            active,
          },
        });
      await load();
      setNotice(site ? 'Site connection saved. Install the new embed on your form.' : 'Delivery rule saved.');
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  const siteUrl =
    view?.site && view.endpoint
      ? new URL('/v1/nicejob/forms/' + view.site.token + '/embed.js', view.endpoint).href
      : '';
  return (
    <section className="panel">
      <h2>{site ? 'Website request form' : 'Partner delivery rules'}</h2>
      <Alert>{error}</Alert>
      {notice && <p role="status">{notice}</p>}
      {site && (
        <p>
          Use your NiceJob Sites form’s name, email, phone and message fields. Add the{' '}
          <code>data-fieldwork-nicejob</code> attribute to the form and include the script after it. Saving
          rotates the installation link.
        </p>
      )}
      <form className="form" onSubmit={save}>
        {site ? (
          <label>
            NiceJob site origin
            <input
              type="url"
              required
              value={origin}
              placeholder="https://your-business.com"
              onChange={(e) => setOrigin(e.target.value)}
            />
          </label>
        ) : (
          <>
            {provider === 'sendjim' && (
              <label>
                Partner action
                <select value={action} onChange={(e) => setAction(e.target.value)}>
                  {['contact', 'customer_mail', 'neighbor_mail'].map((a) => (
                    <option key={a} value={a}>
                      {labels[a]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {['customer_mail', 'neighbor_mail'].includes(action) ? (
              <label>
                Trigger
                <select value={topic} onChange={(e) => setTopic(e.target.value)}>
                  <option value="job.closed">Job closed</option>
                  <option value="payment.settled">Payment received</option>
                </select>
              </label>
            ) : (
              <p>Trigger · {action === 'contact' ? 'Contact changed' : 'Job closed'}</p>
            )}
            {action !== 'contact' && (
              <label>
                {action === 'review' ? 'Campaign ID (blank uses Get Reviews)' : 'SendJim mailing template'}
                <input
                  required={action !== 'review'}
                  maxLength={200}
                  value={template}
                  onChange={(e) => setTemplate(e.target.value)}
                />
              </label>
            )}
            {action === 'neighbor_mail' && (
              <label>
                Neighbors per mailing
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={count}
                  onChange={(e) => setCount(Number(e.target.value))}
                />
              </label>
            )}
            <label>
              <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Rule
              enabled
            </label>
          </>
        )}
        <button disabled={busy}>{site ? 'Save site connection' : 'Save delivery rule'}</button>
      </form>
      {site && (
        <p>
          <a href="/requests">Review incoming requests</a>
        </p>
      )}
      {siteUrl && (
        <label>
          Site embed code
          <textarea readOnly value={'<script defer src="' + siteUrl + '"></script>'} />
        </label>
      )}
      {!site && !!view?.rules.length && (
        <>
          <h3>Saved rules</h3>
          <ul>
            {view.rules.map((r) => (
              <li key={r.id}>
                {labels[r.topic]} · {labels[r.action]} · {r.template || 'Default'} ·{' '}
                {r.active ? 'Enabled' : 'Paused'}
              </li>
            ))}
          </ul>
        </>
      )}
      {!site && (
        <>
          <h3>Delivery history</h3>
          <button onClick={() => void load().catch((e) => setError(message(e)))}>Refresh deliveries</button>
          {view?.deliveries.length ? (
            <ul>
              {view.deliveries.map((r) => (
                <li key={r.id}>
                  {labels[r.action]} · {r.state} {r.detail && <span> · {r.detail}</span>}
                  {r.receipt && <span> · {r.receipt}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p>No deliveries yet.</p>
          )}
        </>
      )}
    </section>
  );
}
