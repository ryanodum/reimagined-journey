'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import { Performance } from './Performance';
import { Showcases } from './Showcases';
import { Merchant, type Listing } from './Merchant';
import { BrandCenter } from './BrandCenter';
import { Social } from './Social';
import { Calendar } from './Calendar';
import { brandFields, type Brand, type Account, type Line } from './data';
import './studio.css';
type Data = {
  merchantProfiles: Listing[];
  merchantForms: { id: string; name: string }[];
  suite: boolean;
  marketingBrand: Brand | null;
  publishingAccounts: Account[];
  marketingLines: Line[];
  marketingServices: { id: string; name: string }[];
};
export function Studio() {
  const [tab, setTab] = useState('Brand Center'),
    [v, refresh] = useState(0),
    [data, setData] = useState<Data | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [info, setInfo] = useState('');
  useEffect(() => {
    let live = true;
    graph<{
      merchantProfiles: Listing[];
      merchantForms: { id: string; name: string }[];
      retentionAvailable: boolean;
    }>(
      'query{merchantProfiles{id localPending name description categories services revision state bookingFormId} merchantForms{id name} retentionAvailable}'
    )
      .then(async (base) => {
        const paid = base.retentionAvailable
          ? await graph<Data>(
              'query{marketingBrand{' +
                brandFields +
                '} publishingAccounts{id name channel} marketingLines{id name revision emailFrequency socialFrequency priorityIds services} marketingServices{id name}}'
            )
          : { marketingBrand: null, publishingAccounts: [], marketingLines: [], marketingServices: [] };
        if (live) {
          setData({ ...base, ...paid, suite: base.retentionAvailable });
          if (!base.retentionAvailable) setTab('Google Business Profile');
        }
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [v]);
  async function run(f: () => Promise<unknown>, msg: string) {
    setBusy(true);
    setInfo('');
    setError('');
    try {
      await f();
      refresh((n) => n + 1);
      setInfo(msg);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="studio">
      <header className="pagehead">
        <h1>Marketing</h1>
        {data?.suite && <a href="/marketing/retention">Campaigns, reviews and referrals</a>}
      </header>
      <nav className="studio-row" aria-label="Marketing workspaces">
        {(data?.suite
          ? [
              'Brand Center',
              'Social publishing',
              'Marketing calendar',
              'Showcases',
              'Google Business Profile',
              'Performance'
            ]
          : ['Google Business Profile', 'Performance']
        ).map((k) => (
          <button
            key={k}
            className={k === tab ? 'primary' : 'secondary'}
            aria-pressed={tab === k}
            onClick={() => {
              setTab(k);
              setInfo('');
              setError('');
            }}
          >
            {k}
          </button>
        ))}
      </nav>
      <Alert>{error}</Alert>
      <Feedback>{info}</Feedback>
      {data &&
        (tab === 'Performance' ? (
          <Performance choose={setTab} />
        ) : tab === 'Showcases' ? (
          <Showcases
            accounts={data.publishingAccounts}
            profiles={data.merchantProfiles}
            rev={v}
            {...{ run, busy }}
          />
        ) : tab === 'Google Business Profile' ? (
          <Merchant
            profiles={data.merchantProfiles}
            forms={data.merchantForms}
            suite={data.suite}
            rev={v}
            {...{ run, busy }}
          />
        ) : tab === 'Brand Center' && data.marketingBrand ? (
          <BrandCenter key={data.marketingBrand.revision} brand={data.marketingBrand} {...{ run, busy }} />
        ) : tab === 'Social publishing' ? (
          <Social accounts={data.publishingAccounts} rev={v} {...{ run, busy }} />
        ) : (
          <Calendar
            accounts={data.publishingAccounts}
            lines={data.marketingLines}
            services={data.marketingServices}
            rev={v}
            {...{ run, busy }}
          />
        ))}
    </main>
  );
}
