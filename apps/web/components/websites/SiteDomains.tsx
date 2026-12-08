'use client';
import { useEffect, useState } from 'react';
import { graph } from '../../lib/staff';
import type { Release } from './model';
type Domain = {
  id: string;
  hostname: string;
  isPrimary: boolean;
  state: string;
  method: string;
  orderKey: string | null;
  renewalDate: string | null;
};
type Setup = {
  mode: string;
  action: 'manual' | 'connectDomain' | 'purchaseDomain';
  applicationId?: string;
  token?: string;
  userId: string;
  domain: string;
  records: { type: string; host: string; value: string; ttl: number }[];
};
type Entri = { connectDomain: (o: unknown) => void; purchaseDomain: (o: unknown) => void };
async function sdk() {
  const w = window as Window & { entri?: Entri };
  if (!w.entri)
    await new Promise<void>((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.goentri.com/entri.js';
      s.onload = () => resolve();
      s.onerror = () => reject(Error('Entri setup could not open.'));
      document.head.append(s);
    });
  if (!w.entri) throw Error('Entri setup unavailable.');
  return w.entri;
}
export function SiteDomains({ release }: { release: Release }) {
  const [rows, setRows] = useState<Domain[]>([]),
    [host, setHost] = useState(''),
    [method, setMethod] = useState('manual'),
    [consent, setConsent] = useState(false),
    [selected, setSelected] = useState(''),
    [setup, setSetup] = useState<Setup | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const load = async () =>
    setRows(
      (
        await graph<{ websiteDomains: Domain[] }>(
          'query($id:ID!){websiteDomains(siteId:$id){id hostname state method orderKey renewalDate isPrimary}}',
          { id: release.siteId }
        )
      ).websiteDomains
    );
  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [release.siteId]);
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function launch(id: string) {
    const cfg = (
      await graph<{ openSiteDomainSetup: Setup }>('mutation($id:ID!){openSiteDomainSetup(id:$id)}', { id })
    ).openSiteDomainSetup;
    setSetup(cfg);
    setSelected(id);
    if (cfg.mode === 'production' && cfg.action !== 'manual') {
      const entri = await sdk();
      entri[cfg.action]({
        applicationId: cfg.applicationId,
        token: cfg.token,
        userId: cfg.userId,
        domain: cfg.domain,
        dnsRecords: cfg.records
      });
    }
  }
  return (
    <section>
      <h2>Domains</h2>
      {error && <p role="alert">{error}</p>}
      <fieldset disabled={busy}>
        <legend>Connect a domain</legend>
        <label>
          Hostname
          <input value={host} placeholder="www.example.com" onChange={(e) => setHost(e.target.value)} />
        </label>
        <label>
          Setup method
          <select value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="manual">Manual DNS</option>
            <option value="entri">Assisted DNS with Entri</option>
            <option value="ionos">Purchase through IONOS</option>
          </select>
        </label>
        {method === 'ionos' && (
          <label>
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />I
            approve opening partner checkout. Purchase and renewal charges are billed by the registrar.
          </label>
        )}
        <button
          disabled={!host.trim() || (method === 'ionos' && !consent)}
          onClick={() =>
            run(async () => {
              const op = method === 'ionos' ? 'orderSiteDomain' : 'connectSiteHostname';
              const r = await graph<Record<string, Domain>>(
                'mutation($i:SiteHostname!){' + op + '(input:$i){id hostname state}}',
                {
                  i: {
                    host: undefined,
                    commandId: crypto.randomUUID(),
                    siteId: release.siteId,
                    hostname: host,
                    method,
                    approvePartnerBilling: consent
                  }
                }
              );
              await launch(r[op].id);
            })
          }
        >
          Start domain setup
        </button>
      </fieldset>
      {rows.map((d) => (
        <p key={d.id}>
          <strong>{d.hostname}</strong> · {d.state}
          {d.isPrimary ? ' · Primary' : d.state==='active' && <button disabled={busy} onClick={()=>run(async()=>{
            await graph('mutation($id:ID!,$command:ID!){setPrimarySiteDomain(id:$id,commandId:$command)}',{id:d.id,command:crypto.randomUUID()});
          })}>Set as primary</button>}
          {d.orderKey ? ' · Ordered' : ''}
          {d.renewalDate ? ' · Renewal ' + d.renewalDate : ''}{' '}
          <button disabled={busy} onClick={() => run(() => launch(d.id))}>
            Setup details
          </button>{' '}
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                await graph('mutation($id:ID!){verifySiteHostname(id:$id){id state}}', { id: d.id });
              })
            }
          >
            Verify DNS and TLS
          </button>
        </p>
      ))}
      {setup && (
        <article>
          <h3>DNS records for {setup.domain}</h3>
          <table>
            <thead>
              <tr>
                <th>Type</th>
                <th>Name</th>
                <th>Value</th>
              </tr>
            </thead>
            <tbody>
              {setup.records.map((v) => (
                <tr key={v.type}>
                  <td>{v.type}</td>
                  <td>{v.host}</td>
                  <td>{v.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {setup.mode === 'simulator' && (
            <div>
              {setup.action === 'purchaseDomain' && (
                <button
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await graph('mutation($id:ID!){simulateSitePurchase(id:$id)}', { id: selected });
                    })
                  }
                >
                  Complete local registrar checkout
                </button>
              )}{' '}
              <button
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await graph(
                      'mutation($id:ID!){simulateSiteDns(id:$id,dns:true,certificate:true){id state}}',
                      { id: selected }
                    );
                  })
                }
              >
                Publish local DNS and certificate
              </button>
            </div>
          )}
        </article>
      )}
    </section>
  );
}
