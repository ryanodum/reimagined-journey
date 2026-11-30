'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { graph, message } from '../lib/staff';
type Roof = {
  id: string;
  phase: string;
  minimum: string;
  maximum: string;
  currency: string;
  report: string | null;
  status: string | null;
  current: boolean;
  roofData: {
    pitch?: string;
    facets?: number;
    measurements?: { key: string; quantity: string; unit: string }[];
  };
};
type RoofView = {
  revision: number;
  products: { id: number; name: string; deliveries: { id: number; name: string }[] }[];
  orders: Roof[];
};
type Option = { id: string; name: string };
async function mutation<T>(op: string, inputName: string, input: object) {
  return (
    await graph<Record<string, T>>('mutation($i:' + inputName + '!){' + op + '(input:$i)}', { i: input })
  )[op];
}
function money(s: string, c: string) {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: c }).format(Number(s) / 100);
}
export function RoofReports({ propertyId }: { propertyId: string }) {
  const [v, set] = useState<RoofView>(),
    [product, setProduct] = useState(''),
    [error, setError] = useState(''),
    [busy, working] = useState(false);
  const refresh = useCallback(async () => {
    const { eagleviewProperty: data } = await graph<{ eagleviewProperty: RoofView }>(
      'query($id:ID!){eagleviewProperty(propertyId:$id)}',
      { id: propertyId }
    );
    set(data);
  }, [propertyId]);
  useEffect(() => {
    refresh().catch((e) => setError(message(e)));
  }, [refresh]);
  async function submit(e: FormEvent<HTMLFormElement>, op: string, type: string, fn: (f: FormData) => object) {
    e.preventDefault();
    const f = e.currentTarget;
    working(true);
    setError('');
    try {
      await mutation(op, type, { commandId: (f.dataset.key ??= crypto.randomUUID()), ...fn(new FormData(f)) });
      delete f.dataset.key;
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      working(false);
    }
  }
  async function download(orderId: string) {
    setError('');
    try {
      const { eagleviewReportFile: file } = await graph<{
        eagleviewReportFile: { url?: string; contents?: string; name?: string };
      }>('query($o:ID!){eagleviewReportFile(orderId:$o)}', { o: orderId });
      if (file.url) {
        window.location.assign(file.url);
        return;
      }
      const bytes = Uint8Array.from(atob(file.contents ?? ''), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name ?? 'roof-measurements.pdf';
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(message(e));
    }
  }
  const choose = v?.products.find((x) => String(x.id) === product);
  return (
    <section className="panel">
      <h1>Roof measurements</h1>
      <Link href="/integrations/eagleview">EagleView account</Link>
      {error && <p role="alert">{error}</p>}
      {v && (
        <>
          <form
            onInput={(e) => {
              delete e.currentTarget.dataset.key;
            }}
            onSubmit={(e) =>
              submit(e, 'estimateRoofReport', 'RoofEstimateInput', (f) => ({
                propertyId,
                revision: v.revision,
                product: Number(product),
                delivery: Number(f.get('delivery')),
              }))
            }
          >
            <h2>Request a price estimate</h2>
            <label>
              Roof report
              <select
                aria-label="Roof report"
                required
                value={product}
                onChange={(e) => setProduct(e.target.value)}
              >
                <option value="">Choose product</option>
                {v.products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Delivery service
              <select required name="delivery" key={product}>
                <option value="">Choose delivery</option>
                {choose?.deliveries.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
            <button disabled={busy}>Get estimate</button>
          </form>
          <h2>Property reports</h2>
          <button onClick={() => refresh().catch((e) => setError(message(e)))}>Refresh reports</button>
          {!v.orders.length && <p>No reports have been requested.</p>}
          {v.orders.map((r) => (
            <article key={r.id}>
              <h3>{r.report ? 'Report ' + r.report : 'Report estimate'}</h3>
              <p>
                {r.phase} · {money(r.minimum, r.currency)}–{money(r.maximum, r.currency)}
                {!r.current ? ' · Prior property address' : ''}
              </p>
              {r.status && <p>{r.status}</p>}
              {r.phase === 'estimate' && r.current && (
                <form
                  onSubmit={(e) =>
                    submit(e, 'orderEagleviewReport', 'RoofOrderInput', () => ({
                      estimateId: r.id,
                      maxChargeMinor: r.maximum,
                      acceptCharge: true,
                    }))
                  }
                >
                  <label>
                    <input required type="checkbox" />I authorize the provider charge up to{' '}
                    {money(r.maximum, r.currency)}
                  </label>
                  <button disabled={busy}>Order roof report</button>
                </form>
              )}
              {['unknown', 'sending'].includes(r.phase) && (
                <form
                  onSubmit={(e) =>
                    submit(e, 'reconcileEagleviewOrder', 'RoofReconcileInput', (f) => ({
                      id: r.id,
                      report: String(f.get('report')),
                    }))
                  }
                >
                  <label>
                    Existing EagleView report ID
                    <input required name="report" inputMode="numeric" />
                  </label>
                  <button disabled={busy}>Verify existing order</button>
                </form>
              )}
              {r.phase === 'complete' && (
                <>
                  <p>
                    {r.roofData.facets ?? '—'} facets · Pitch {r.roofData.pitch ?? '—'}
                  </p>
                  <button onClick={() => void download(r.id)}>View full report</button>
                  <ul>
                    {r.roofData.measurements?.map((m) => (
                      <li key={m.key}>
                        {m.key.replaceAll('_', ' ')} · {m.quantity} {m.unit === 'sq_ft' ? 'ft²' : 'ft'}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </article>
          ))}
        </>
      )}
    </section>
  );
}
type Bid = {
  id: string;
  version: number;
  ref: string;
  jobId: string | null;
  payload: {
    title: string;
    person: { first: string; last: string; email: string; phone: string };
    address: { street: string; city: string };
    lines: { description: string; unitPriceMinor: string }[];
    booking: { day: string; localTime: string; durationMinutes: number } | null;
  };
};
type Bids = {
  bids: Bid[];
  contacts: (Option & { clientId: string; syncError: string | null })[];
  properties: { id: string; clientId: string; address: string }[];
  members: Option[];
};
export function PropertyBidsPanel({
  provider,
  properties,
  local,
}: {
  provider: string;
  properties: Option[];
  local: boolean;
}) {
  const [v, set] = useState<Bids>(),
    [ref, select] = useState(''),
    [contact, pick] = useState(''),
    [url, setUrl] = useState(''),
    [error, setError] = useState(''),
    [notice, ack] = useState(''),
    [busy, working] = useState(false),
    key = useRef('');
  const refresh = useCallback(async () => {
    if (provider === 'responsibid')
      set((await graph<{ responsibidWorkspace: Bids }>('{responsibidWorkspace}')).responsibidWorkspace);
  }, [provider]);
  useEffect(() => {
    refresh().catch((e) => setError(message(e)));
  }, [refresh]);
  if (provider === 'eagleview')
    return (
      <section className="panel">
        <h2>Service properties</h2>
        {properties.length ? (
          <ul>
            {properties.map((p) => (
              <li key={p.id}>
                <Link href={'/properties/' + p.id + '/measurements'}>{p.name}</Link>
              </li>
            ))}
          </ul>
        ) : (
          <p>No eligible US or Canadian service properties.</p>
        )}
      </section>
    );
  const selected = v?.bids.find((b) => b.id === ref),
    who = v?.contacts.find((c) => c.id === contact);
  async function action(fn: () => Promise<void>, ok: string) {
    setError('');
    ack('');
    working(true);
    try {
      await fn();
      await refresh();
      ack(ok);
      key.current = '';
    } catch (e) {
      setError(message(e));
    } finally {
      working(false);
    }
  }
  return (
    <section className="panel">
      <h2>Proposal transfers</h2>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <p>
        Connect a ResponsiBid Follow-up Builder webhook to receive selected packages, contact changes and
        CrewCal appointment times.
      </p>
      <button
        disabled={busy}
        onClick={() =>
          void action(async () => {
            const r = await graph<{ rotateResponsibidFeed: { url: string } }>(
              'mutation{rotateResponsibidFeed}'
            );
            setUrl(r.rotateResponsibidFeed.url);
          }, 'A new private feed URL is ready. The previous address has expired.')
        }
      >
        Create or rotate private feed URL
      </button>
      {url && (
        <label>
          Private feed URL
          <input readOnly value={url} onFocus={(e) => e.target.select()} />
        </label>
      )}
      {local && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void action(async () => {
              await graph('mutation($p:Answers!){simulateResponsibidBid(proposal:$p)}', {
                p: JSON.parse(String(f.get('payload'))),
              });
            }, 'Bid received.');
          }}
        >
          <label>
            Simulator proposal JSON
            <textarea required name="payload" />
          </label>
          <button disabled={busy}>Receive simulated bid</button>
        </form>
      )}
      {v?.contacts
        .filter((c) => c.syncError)
        .map((c) => (
          <p role="alert" key={c.id}>
            {c.name} · {c.syncError}
          </p>
        ))}
      <button onClick={() => refresh().catch((e) => setError(message(e)))}>Refresh bids</button>
      <label>
        Incoming bid
        <select
          value={ref}
          onChange={(e) => {
            select(e.target.value);
            pick('');
            key.current = '';
          }}
        >
          <option value="">Choose a bid</option>
          {v?.bids.map((b) => (
            <option key={b.id} value={b.id}>
              {b.payload.title} · {b.ref}
            </option>
          ))}
        </select>
      </label>
      {selected && (
        <>
          <p>
            {selected.payload.person.first} {selected.payload.person.last} · {selected.payload.address.street},{' '}
            {selected.payload.address.city}
          </p>
          <ul>
            {selected.payload.lines.map((l, i) => (
              <li key={i}>
                {l.description} · {(Number(l.unitPriceMinor) / 100).toFixed(2)}
              </li>
            ))}
          </ul>
          {selected.payload.booking && (
            <p>
              CrewCal appointment · {selected.payload.booking.day} at {selected.payload.booking.localTime} ·{' '}
              {selected.payload.booking.durationMinutes} minutes
            </p>
          )}
          {selected.jobId ? (
            <>
              <Link href={'/jobs/' + selected.jobId}>Open transferred job</Link>
              {['inbound', 'outbound'].map((d) => (
                <button
                  key={d}
                  disabled={busy}
                  onClick={() =>
                    void action(async () => {
                      await mutation('syncResponsibidContact', 'BidContactInput', {
                        commandId: crypto.randomUUID(),
                        bidId: ref,
                        version: selected.version,
                        direction: d,
                      });
                    }, 'Contact synchronized.')
                  }
                >
                  {d === 'inbound' ? 'Apply partner contact details' : 'Send current local contact'}
                </button>
              ))}
            </>
          ) : (
            <form
              onInput={() => {
                key.current = '';
              }}
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void action(async () => {
                  await mutation('importResponsiBidProposal', 'TransferBidInput', {
                    commandId: (key.current ||= crypto.randomUUID()),
                    bidId: ref,
                    revision: selected.version,
                    propertyId: f.get('property'),
                    contactId: contact,
                    memberId: f.get('member') || undefined,
                    acceptContactSync: f.has('sync'),
                  });
                }, 'Proposal transferred to a job.');
              }}
            >
              <label>
                Local contact
                <select required value={contact} onChange={(e) => pick(e.target.value)}>
                  <option value="">Choose an existing contact</option>
                  {v?.contacts.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Matching property
                <select required name="property" key={contact}>
                  <option value="">Choose the same service address</option>
                  {v?.properties
                    .filter((p) => p.clientId === who?.clientId)
                    .map((p) => (
                      <option value={p.id} key={p.id}>
                        {p.address}
                      </option>
                    ))}
                </select>
              </label>
              {selected.payload.booking && (
                <label>
                  Assigned worker
                  <select name="member" required>
                    <option value="">Choose an available team member</option>
                    {v?.members.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                <input required type="checkbox" name="sync" />
                Link this contact and synchronize their name, email and phone with ResponsiBid.
              </label>
              <button disabled={busy}>Transfer proposal to job</button>
            </form>
          )}
        </>
      )}
    </section>
  );
}
