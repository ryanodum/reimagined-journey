'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { graph, message } from '../lib/staff';
import { useWorkspace } from './WorkspaceContext';
import { mutate } from './workforce/model';
type Choice = { id: string; name: string };
type Vendor = Choice & {
  active: boolean;
  code: string | null;
  contactName: string | null;
  email: string | null;
  phone: string | null;
  accountNumber: string | null;
  paymentTerms: string | null;
  notes: string | null;
};
type Stock = {
  id: string;
  locationId: string;
  catalogItemId: string;
  locationName: string;
  itemName: string;
  sku: string | null;
  quantityOnHand: string;
  quantityAllocated: string;
  reorderPoint: string;
};
type Alert = Stock & { status: string };
type Order = {
  id: string;
  number: string;
  vendorId: string;
  deliveryRef: string | null;
  vendorName: string;
  locationName: string;
  status: string;
  lines: { id: string; name: string; quantity: string; receivedQuantity: string }[];
};
type Data = {
  listInventoryLocations: (Choice & { kind: string; active: boolean })[];
  listStockLevels: Stock[];
  listInventoryAlerts: Alert[];
  inventoryChoices?: { items: Choice[]; members: Choice[] };
  jobs?: { id: string; title: string; number: string }[];
  listVendors?: Vendor[];
  listInternalPurchaseOrders?: Order[];
};
const options = (rows: Choice[]) =>
  rows.map((row) => (
    <option key={row.id} value={row.id}>
      {row.name}
    </option>
  ));
const pick = (label: string, name: string, rows: Choice[], optional = false) => (
  <label>
    {label}
    <select name={name} required={!optional} defaultValue="">
      <option value="">{optional ? 'Unassigned' : 'Choose…'}</option>
      {options(rows)}
    </select>
  </label>
);
const value = (f: FormData, k: string) => String(f.get(k) ?? '').trim();
export function InventoryPanel() {
  const { role } = useWorkspace(),
    admin = ['owner', 'admin'].includes(role),
    office = admin || role === 'manager';
  const [data, setData] = useState<Data>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [selected, setSelected] = useState(''),
    [search, setSearch] = useState(''),
    [low, setLow] = useState(false);
  const [editing, setEditing] = useState<Vendor>(),
    [lineIds, setLineIds] = useState(['first']),
    latest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++latest.current;
    const response = await graph<Data>(
      `query($f:InventoryFilter){
 listInventoryLocations{id name kind active} listStockLevels(input:$f){id locationId catalogItemId locationName itemName sku quantityOnHand quantityAllocated reorderPoint}
 listInventoryAlerts{id locationName itemName status quantityOnHand reorderPoint}
 ${office ? 'jobs(limit:100){id title number} inventoryChoices{items{id name} members{id name}} listVendors{id name active code contactName email phone accountNumber paymentTerms notes} listInternalPurchaseOrders{id number status vendorId deliveryRef vendorName locationName lines{id name receivedQuantity quantity}}' : ''}}`,
      { f: { locationId: selected || null, lowStockOnly: low } },
    );
    if (request === latest.current) setData(response);
  }, [office, selected, low]);
  useEffect(() => {
    refresh().catch((e) => setError(message(e)));
  }, [refresh]);
  async function run(op: string, type: string, input: Record<string, unknown>) {
    setError('');
    setBusy(true);
    try {
      await mutate(op, type, input, 'id');
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function submit(op: string, type: string, input: (f: FormData) => Record<string, unknown>) {
    return (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void run(op, type, input(new FormData(event.currentTarget)));
    };
  }
  const locations = data?.listInventoryLocations.filter((l) => l.active) ?? [],
    items = data?.inventoryChoices?.items ?? [],
    vendors = data?.listVendors?.filter((v) => v.active) ?? [];
  return (
    <main className="panel">
      <h1>Inventory</h1>
      {error && <p role="alert">{error}</p>}
      {data && (
        <fieldset disabled={busy}>
          <section>
            <h2>Warehouse and truck stock</h2>
            <label>
              Location
              <select value={selected} onChange={(e) => setSelected(e.target.value)}>
                <option value="">All accessible locations</option>
                {options(locations)}
              </select>
            </label>
            <label>
              <input type="checkbox" checked={low} onChange={(e) => setLow(e.target.checked)} /> Low stock
              only
            </label>
            <label>
              Find stock by item or SKU
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} />
            </label>
            <table>
              <thead>
                <tr>
                  <th>Location</th>
                  <th>Item</th>
                  <th>On hand</th>
                  <th>Allocated</th>
                  <th>Reorder point</th>
                </tr>
              </thead>
              <tbody>
                {data.listStockLevels
                  .filter((s) =>
                    (s.itemName + ' ' + (s.sku ?? '')).toLowerCase().includes(search.toLowerCase()),
                  )
                  .map((s) => (
                    <tr key={s.id}>
                      <td>{s.locationName}</td>
                      <td>{s.itemName}</td>
                      <td>{s.quantityOnHand}</td>
                      <td>{s.quantityAllocated}</td>
                      <td>{s.reorderPoint}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </section>
          <section>
            {office && (
              <>
                <form
                  onSubmit={submit('adjustStock', 'StockAdjustmentInput', (f) => ({
                    locationId: value(f, 'location'),
                    catalogItemId: value(f, 'item'),
                    quantity: value(f, 'qty'),
                    notes: value(f, 'notes'),
                  }))}
                >
                  <h2>Cycle count adjustment</h2>
                  {pick('Location', 'location', locations)}
                  {pick('Item', 'item', items)}
                  <label>
                    Quantity difference
                    <input required name="qty" type="number" step=".0001" />
                  </label>
                  <label>
                    Reason
                    <input required name="notes" />
                  </label>
                  <button>Post adjustment</button>
                </form>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    void run(value(f, 'op'), 'JobMaterialInput', {
                      jobId: value(f, 'job'),
                      locationId: value(f, 'location'),
                      catalogItemId: value(f, 'item'),
                      quantity: value(f, 'qty'),
                      billToJob: f.has('bill'),
                    });
                  }}
                >
                  <h2>Job materials</h2>
                  {pick(
                    'Job',
                    'job',
                    (data.jobs ?? []).map((j) => ({ id: j.id, name: j.number + ' · ' + j.title })),
                  )}
                  {pick('Location', 'location', locations)}
                  {pick('Item', 'item', items)}
                  <label>
                    Action
                    <select name="op">
                      <option value="allocateJobMaterial">Allocate</option>
                      <option value="releaseJobMaterial">Release</option>
                      <option value="deductJobMaterial">Consume</option>
                    </select>
                  </label>
                  <label>
                    Quantity
                    <input type="number" required name="qty" min=".0001" step=".0001" />
                  </label>
                  <label>
                    <input type="checkbox" name="bill" defaultChecked /> Bill consumed material to job
                  </label>
                  <button>Apply</button>
                </form>
              </>
            )}
            <h2>Low-stock alerts</h2>
            {data.listInventoryAlerts
              .filter((a) => a.status !== 'resolved')
              .map((a) => (
                <p key={a.id}>
                  {a.itemName} · {a.locationName} · {a.quantityOnHand} on hand · {a.status}
                  {a.status === 'open' && (
                    <button
                      onClick={() => run('acknowledgeInventoryAlert', 'InventoryRecordAction', { id: a.id })}
                    >
                      Acknowledge
                    </button>
                  )}
                </p>
              ))}
          </section>
          {office && (
            <>
              <section>
                <h2>Transfer stock</h2>
                <form onSubmit={submit('transferStock', 'StockTransferInput', (f) => Object.fromEntries(f))}>
                  {pick('From', 'locationId', locations)}
                  {pick('To', 'destinationLocationId', locations)}
                  {pick('Item', 'catalogItemId', items)}
                  <label>
                    Quantity
                    <input required type="number" min="0.0001" step="0.0001" name="quantity" />
                  </label>
                  <button>Transfer</button>
                </form>
              </section>
              {admin && (
                <section>
                  <h2>Stock settings</h2>
                  <form
                    onSubmit={submit('saveInventoryLocation', 'InventoryLocationInput', (f) => ({
                      ...Object.fromEntries(f),
                      memberId: value(f, 'memberId') || null,
                    }))}
                  >
                    <label>
                      Location name
                      <input name="name" required />
                    </label>
                    <label>
                      Kind
                      <select name="kind">
                        <option value="warehouse">Warehouse</option>
                        <option value="truck">Truck</option>
                      </select>
                    </label>
                    {pick('Truck technician', 'memberId', data.inventoryChoices!.members, true)}
                    <button>Add location</button>
                  </form>
                  <form
                    onSubmit={submit('configureStockLevel', 'InventoryLevelInput', (f) => ({
                      ...Object.fromEntries(f),
                      initialQuantity: value(f, 'initialQuantity') || null,
                    }))}
                  >
                    {pick('Location', 'locationId', locations)}
                    {pick('Item', 'catalogItemId', items)}
                    {[
                      ['initialQuantity', 'Opening quantity (new stock only)'],
                      ['reorderPoint', 'Reorder point'],
                      ['reorderQuantity', 'Reorder quantity'],
                    ].map(([k, s]) => (
                      <label key={k}>
                        {s}
                        <input
                          required={k !== 'initialQuantity'}
                          name={k}
                          type="number"
                          min="0"
                          step="0.0001"
                        />
                      </label>
                    ))}
                    <button>Save stock level</button>
                  </form>
                </section>
              )}
              <section>
                <h2>Vendors</h2>
                <ul>
                  {vendors.map((v) => (
                    <li key={v.id}>
                      {v.name} {admin && <button onClick={() => setEditing(v)}>Edit</button>}{' '}
                      {admin && (
                        <button onClick={() => run('archiveVendor', 'InventoryRecordAction', { id: v.id })}>
                          Archive
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
                {admin && (
                  <form
                    key={editing?.id ?? 'new'}
                    onSubmit={submit('saveVendor', 'InventoryVendorInput', (f) => ({
                      ...Object.fromEntries(f),
                      id: editing?.id,
                    }))}
                  >
                    <label>
                      Vendor name
                      <input required name="name" defaultValue={editing?.name} />
                    </label>
                    {(
                      [
                        ['code', 'Code'],
                        ['contactName', 'Contact'],
                        ['email', 'Email'],
                        ['phone', 'Phone'],
                        ['accountNumber', 'Account number'],
                        ['paymentTerms', 'Payment terms'],
                        ['notes', 'Notes'],
                      ] as const
                    ).map(([key, label]) => (
                      <label key={key}>
                        {label}
                        <input
                          name={key}
                          type={key === 'email' ? 'email' : 'text'}
                          defaultValue={editing?.[key] ?? ''}
                        />
                      </label>
                    ))}
                    <button>{editing ? 'Save vendor' : 'Add vendor'}</button>
                    {editing && (
                      <button type="button" onClick={() => setEditing(undefined)}>
                        New vendor
                      </button>
                    )}
                  </form>
                )}
              </section>
              <section>
                <h2>Purchase orders</h2>
                <form
                  onSubmit={submit('createInternalPurchaseOrder', 'InternalOrderInput', (f) => ({
                    vendorId: value(f, 'vendorId'),
                    destinationLocationId: value(f, 'destinationLocationId'),
                    expectedOn: value(f, 'expectedOn') || null,
                    notes: value(f, 'notes'),
                    lines: lineIds.map((key) => ({
                      catalogItemId: value(f, 'item-' + key),
                      quantity: value(f, 'qty-' + key),
                      unitCostMinor: value(f, 'cost-' + key),
                    })),
                  }))}
                >
                  {pick('Vendor', 'vendorId', vendors)}
                  {pick('Destination', 'destinationLocationId', locations)}
                  <label>
                    Expected on
                    <input type="date" name="expectedOn" />
                  </label>
                  <label>
                    Order notes
                    <input name="notes" />
                  </label>
                  {lineIds.map((key) => (
                    <fieldset key={key}>
                      <legend>Order line</legend>
                      {pick('Item', 'item-' + key, items)}
                      <label>
                        Quantity
                        <input name={'qty-' + key} type="number" step="0.0001" min=".0001" required />
                      </label>
                      <label>
                        Unit cost (minor units)
                        <input name={'cost-' + key} type="number" min="0" step="1" required />
                      </label>
                      {lineIds.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setLineIds((ids) => ids.filter((id) => id !== key))}
                        >
                          Remove line
                        </button>
                      )}
                    </fieldset>
                  ))}
                  <button type="button" onClick={() => setLineIds((ids) => [...ids, crypto.randomUUID()])}>
                    Add line
                  </button>
                  <button>Create order</button>
                </form>
                {data.listInternalPurchaseOrders?.map((p) => (
                  <article key={p.id}>
                    <h3>{p.number}</h3>
                    <a href={'/api/order-pdf/purchase-orders/' + p.id}>Download purchase order PDF</a>
                    <p>
                      {p.vendorName} → {p.locationName} · {p.status.replace('_', ' ')}
                      {p.deliveryRef && ' · Vendor email submitted'}
                    </p>
                    {p.status === 'draft' && (
                      <button
                        onClick={() =>
                          run('sendInternalPurchaseOrder', 'InternalOrderAction', { orderId: p.id })
                        }
                      >
                        {data.listVendors?.find((v) => v.id === p.vendorId)?.email
                          ? 'Email purchase order'
                          : 'Issue for manual delivery'}
                      </button>
                    )}
                    {['draft', 'sent'].includes(p.status) && (
                      <button
                        onClick={() =>
                          run('cancelInternalPurchaseOrder', 'InternalOrderAction', { orderId: p.id })
                        }
                      >
                        Cancel order
                      </button>
                    )}
                    {p.lines.map((l) => (
                      <div key={l.id}>
                        {l.name} · {l.receivedQuantity} of {l.quantity} received
                        {['sent', 'partially_received'].includes(p.status) &&
                          Number(l.quantity) > Number(l.receivedQuantity) && (
                            <form
                              onSubmit={submit(
                                'receiveInternalPurchaseOrder',
                                'InternalReceiptInput',
                                (f) => ({
                                  orderId: p.id,
                                  lines: [{ lineId: l.id, quantity: value(f, 'quantity') }],
                                }),
                              )}
                            >
                              <label>
                                Received now
                                <input
                                  name="quantity"
                                  required
                                  type="number"
                                  step=".0001"
                                  min=".0001"
                                  max={Number(l.quantity) - Number(l.receivedQuantity)}
                                />
                              </label>
                              <button>Receive</button>
                            </form>
                          )}
                      </div>
                    ))}
                  </article>
                ))}
              </section>
            </>
          )}
        </fieldset>
      )}
    </main>
  );
}
