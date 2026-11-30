'use client';
import './supplier-materials.css';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { graph, message } from '../lib/staff';
type Provider = 'home_depot' | 'ply';
type Offer = {
  id: string;
  name: string;
  sku: string;
  location: string;
  kind: string;
  available: string;
  unitPriceMinor: string;
  currency: string;
  observedAt: string;
  miles: number | null;
  specifications: Record<string, string>;
};
type Reservation = { id: string; state: string; name: string; location: string; quantity: string };
type Order = {
  id: string;
  number: string;
  status: string;
  lines: { id: string; name: string; quantity: string; remaining: string }[];
};
function decimal(amount: string, currency: string) {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(Number(amount) / 100);
}
export function MaterialWorkspace({
  provider: fixed,
  quoteId,
  jobId,
}: {
  provider?: Provider;
  quoteId?: string;
  jobId?: string;
}) {
  const [provider, setProvider] = useState<Provider>(fixed ?? (jobId ? 'ply' : 'home_depot')),
    [search, setSearch] = useState(''),
    [offers, setOffers] = useState<Offer[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [info, setInfo] = useState(''),
    [revision, setRevision] = useState(0),
    [location, setLocation] = useState<{ address: string; latitude: number; longitude: number } | null>(null),
    [reservations, setReservations] = useState<Reservation[]>([]),
    [orders, setOrders] = useState<Order[]>([]),
    [quantity, setQuantity] = useState<Record<string, string>>({});
  const ctx = { ...(quoteId ? { quoteId } : {}), ...(jobId ? { jobId } : {}) };
  const query = useCallback(
    async (s: string) => {
      const k = provider === 'ply' ? 'plyProducts' : 'homeDepotProducts';
      const data = await graph<Record<string, { offers: Offer[]; location: typeof location }>>(
        'query($s:String,$q:ID' +
          (provider === 'ply' ? ',$j:ID' : '') +
          '){' +
          k +
          '(search:$s,quoteId:$q' +
          (provider === 'ply' ? ',jobId:$j' : '') +
          ')}',
        { s, q: quoteId ?? null, ...(provider === 'ply' ? { j: jobId ?? null } : {}) },
      );
      setOffers(data[k]!.offers);
      setLocation(data[k]!.location);
      if (quoteId)
        setRevision(
          (
            await graph<{ quote: { revision: number } }>('query($id:ID!){quote(id:$id){revision}}', {
              id: quoteId,
            })
          ).quote.revision,
        );
      if (jobId)
        setReservations(
          (
            await graph<{ jobMaterialReservations: Reservation[] }>(
              'query($j:ID!){jobMaterialReservations(jobId:$j)}',
              { j: jobId },
            )
          ).jobMaterialReservations,
        );
      if (!jobId && !quoteId && provider === 'ply')
        setOrders(
          (await graph<{ inventoryPurchaseOrders: Order[] }>('{inventoryPurchaseOrders}'))
            .inventoryPurchaseOrders,
        );
    },
    [provider, quoteId, jobId],
  );
  useEffect(() => {
    setOffers([]);
    setInfo('');
    setError('');
    query('').catch((e) => setError(message(e)));
  }, [query]);
  function mutation<T>(key: string, type: string, input: unknown) {
    return graph<Record<string, T>>('mutation($i:' + type + '!){' + key + '(input:$i)}', { i: input }).then(
      (v) => v[key]!,
    );
  }
  async function task(work: () => Promise<string>) {
    setBusy(true);
    setInfo('');
    setError('');
    try {
      const text = await work();
      await query(search);
      setInfo(text);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const amount = (o: string) => quantity[o] ?? '1';
  const qtyInput = (o: string, label: string, max?: string) => (
    <input
      type="number"
      aria-label={label}
      value={amount(o)}
      min="0.0001"
      step="0.0001"
      max={max}
      onChange={(e) => setQuantity((v) => ({ ...v, [o]: e.target.value }))}
    />
  );
  return (
    <section className="supply-workspace">
      {quoteId && <Link href={'/quotes/' + quoteId}>← Quote</Link>}
      {jobId && <Link href={'/jobs/' + jobId}>← Job</Link>}
      {!fixed && (
        <header>
          <h1>{jobId ? 'Job materials' : 'Add quote materials'}</h1>
          {!jobId && (
            <label>
              Supplier
              <select value={provider} onChange={(e) => setProvider(e.target.value as Provider)}>
                <option value="home_depot">The Home Depot</option>
                <option value="ply">Ply</option>
              </select>
            </label>
          )}
        </header>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error} <Link href={'/integrations/' + provider}>Supplier connection</Link>
        </p>
      )}
      {info && <p role="status">{info}</p>}
      {fixed === 'home_depot' && (
        <details className="panel" key={location?.address ?? 'new'}>
          <summary>Company buying address</summary>
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void task(async () => {
                await mutation('setBuyingLocation', 'BuyingLocationInput', {
                  address: f.get('address'),
                  latitude: Number(f.get('latitude')),
                  longitude: Number(f.get('longitude')),
                });
                return 'Company buying address saved.';
              });
            }}
          >
            <label>
              Address
              <input name="address" defaultValue={location?.address} required />
            </label>
            <label>
              Latitude
              <input
                type="number"
                name="latitude"
                step="any"
                min="-90"
                max="90"
                defaultValue={location?.latitude}
                required
              />
            </label>
            <label>
              Longitude
              <input
                type="number"
                name="longitude"
                step="any"
                min="-180"
                max="180"
                defaultValue={location?.longitude}
                required
              />
            </label>
            <button className="button" disabled={busy}>
              Save buying address
            </button>
          </form>
        </details>
      )}
      <div className="panel">
        <h2>Material catalog</h2>
        {provider === 'home_depot' && (
          <p>
            {location
              ? 'Nearest in-stock store within 50 miles of ' + location.address + '.'
              : 'Set the company buying address to see local pricing.'}{' '}
            National online pricing applies when local stock is unavailable.
          </p>
        )}
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            void task(async () => {
              await mutation('refreshSupplierCatalog', 'SupplyCatalogInput', { provider, search, ...ctx });
              return 'Catalog refreshed.';
            });
          }}
        >
          <label>
            Search by product name or SKU
            <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
          <button className="button" disabled={busy}>
            Search catalog
          </button>
        </form>
        {offers.length === 0 && !error && <p>Search the supplier catalog for materials.</p>}
        {offers.map((o) => (
          <article key={o.id} className="supply-offer">
            <div>
              <h3>{o.name}</h3>
              <p>
                {o.sku} · {o.location}
                {o.miles !== null ? ' · ' + o.miles.toFixed(1) + ' mi' : ''}
              </p>
              <p>
                {Object.entries(o.specifications)
                  .map(([k, v]) => k + ' ' + v)
                  .join(' · ')}
              </p>
              <small>Observed {new Date(o.observedAt).toLocaleString()}</small>
            </div>
            <div>
              <strong>{decimal(o.unitPriceMinor, o.currency)}</strong>
              <p>{o.kind === 'online' ? 'National average' : o.available + ' available'}</p>
              {(quoteId || provider === 'ply') && (
                <label>Quantity{qtyInput(o.id, 'Quantity for ' + o.sku + ' at ' + o.location)}</label>
              )}
              {quoteId && (
                <button
                  className="primary"
                  disabled={busy || !revision}
                  onClick={() =>
                    task(async () => {
                      await mutation(
                        provider === 'ply' ? 'addPlyMaterial' : 'addHomeDepotMaterial',
                        'AddMaterialInput',
                        {
                          quoteId,
                          revision,
                          commandId: crypto.randomUUID(),
                          quantity: amount(o.id),
                          offerId: o.id,
                          unitPriceMinor: o.unitPriceMinor,
                        },
                      );
                      return o.name + ' added to the quote.';
                    })
                  }
                >
                  Add to quote
                </button>
              )}
              {jobId && (
                <button
                  className="button"
                  disabled={busy}
                  onClick={() =>
                    task(async () => {
                      const result = await mutation<{ state: string }>(
                        'reservePlyMaterials',
                        'ReserveMaterialsInput',
                        { jobId, commandId: crypto.randomUUID(), offerId: o.id, quantity: amount(o.id) },
                      );
                      return 'Reservation ' + result.state + '.';
                    })
                  }
                >
                  Reserve stock
                </button>
              )}
              {fixed === 'ply' && (
                <button
                  className="button"
                  disabled={busy}
                  onClick={() =>
                    task(async () => {
                      await mutation('createStockOrder', 'StockOrderInput', {
                        commandId: crypto.randomUUID(),
                        lines: [{ offerId: o.id, quantity: amount(o.id) }],
                      });
                      return 'Purchase order drafted.';
                    })
                  }
                >
                  Draft purchase order
                </button>
              )}
            </div>
          </article>
        ))}
      </div>
      {jobId && (
        <div className="panel">
          <h2>Material reservations</h2>
          {!reservations.length && <p>No material reservations for this job.</p>}
          {reservations.map((r) => (
            <article key={r.id}>
              <h3>{r.name}</h3>
              <p>
                {r.quantity} · {r.location} · {r.state}
              </p>
              {r.state === 'reserved' &&
                (['release', 'consume'] as const).map((action) => (
                  <button
                    key={action}
                    className="button"
                    disabled={busy}
                    onClick={() =>
                      task(async () => {
                        await mutation('closePlyReservation', 'CloseReservationInput', {
                          commandId: crypto.randomUUID(),
                          reservationId: r.id,
                          jobId,
                          action,
                        });
                        return action === 'release' ? 'Stock released.' : 'Consumption recorded.';
                      })
                    }
                  >
                    {action === 'release' ? 'Release stock' : 'Record consumption'}
                  </button>
                ))}
            </article>
          ))}
        </div>
      )}
      {fixed === 'ply' && (
        <div className="panel">
          <h2>Purchase orders</h2>
          {!orders.length && <p>No purchase orders for this supplier.</p>}
          {orders.map((o) => (
            <article key={o.id}>
              <h3>{o.number}</h3>
              <p>{o.status.replaceAll('_', ' ')}</p>
              {o.status === 'draft' && (
                <button
                  className="button"
                  disabled={busy}
                  onClick={() =>
                    task(async () => {
                      await mutation('issueStockOrder', 'IssueStockOrderInput', {
                        orderId: o.id,
                        commandId: crypto.randomUUID(),
                      });
                      return 'Purchase order issued.';
                    })
                  }
                >
                  Issue order
                </button>
              )}
              {o.lines.map((l) => (
                <div key={l.id}>
                  <p>
                    {l.name} · {l.remaining} outstanding
                  </p>
                  {['sent', 'partially_received'].includes(o.status) && Number(l.remaining) > 0 && (
                    <form
                      onSubmit={(e: FormEvent) => {
                        e.preventDefault();
                        void task(async () => {
                          await mutation('receiveStockOrder', 'ReceiveStockInput', {
                            commandId: crypto.randomUUID(),
                            orderId: o.id,
                            lineId: l.id,
                            quantity: amount(l.id),
                          });
                          return 'Stock receipt recorded.';
                        });
                      }}
                    >
                      <label>
                        Received quantity{qtyInput(l.id, 'Received quantity for ' + l.name, l.remaining)}
                      </label>
                      <button disabled={busy}>Record receipt</button>
                    </form>
                  )}
                </div>
              ))}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
