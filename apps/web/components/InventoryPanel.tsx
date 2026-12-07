'use client';
import { RecordPicker } from './RecordPicker';
import { ConfirmButton } from './ConfirmButton';
import { useCommandIntent } from './command-intent';
import { minor } from './quotes/model';
import { useOffice } from './workspace/OfficeContext';
import { useWebLocale } from './WebLocale';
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
  listVendors?: Vendor[];
  listInternalPurchaseOrders?: Order[];
};
const options = (rows: Choice[]) =>
  rows.map((row) => (
    <option key={row.id} value={row.id}>
      {row.name}
    </option>
  ));
const value = (f: FormData, k: string) => String(f.get(k) ?? '').trim();
export function InventoryPanel() {
  const { t, systemValue } = useWebLocale();
  const pick = (label: string, name: string, rows: Choice[], optional = false) => (
    <label>
      {t(label)}
      <select name={name} required={!optional} defaultValue="">
        <option value="">{optional ? t("Unassigned") : t("Choose…")}</option>
        {options(rows)}
      </select>
    </label>
  );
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
  const { card } = useOffice();
  const intent = useCommandIntent();
  const [notice, setNotice] = useState('');
  const refresh = useCallback(async () => {
    const request = ++latest.current;
    const response = await graph<Data>(
      `query($f:InventoryFilter){
 listInventoryLocations{id name kind active} listStockLevels(input:$f){id locationId catalogItemId locationName itemName sku quantityOnHand quantityAllocated reorderPoint}
 listInventoryAlerts{id locationName itemName status quantityOnHand reorderPoint}
 ${office ? 'inventoryChoices{items{id name} members{id name}} listVendors{id name active code contactName email phone accountNumber paymentTerms notes} listInternalPurchaseOrders{id number status vendorId deliveryRef vendorName locationName lines{id name receivedQuantity quantity}}' : ''}}`,
      { f: { locationId: selected || null, lowStockOnly: low } },
    );
    if (request === latest.current) setData(response);
    return response;
  }, [office, selected, low]);
  useEffect(() => {
    refresh().catch((e) => setError(message(e)));
  }, [refresh]);
  async function run(op: string, type: string, input: Record<string, unknown>, form?: HTMLFormElement) {
    if (busy) return;
    setNotice('');
    setError('');
    setBusy(true);
    try {
      const order = op === 'createInternalPurchaseOrder';
      const result = await mutate<{ id: string }>(
        op,
        type,
        { ...input, commandId: intent.id(op, input, form) },
        'id'
      );
      intent.acknowledge(op, form);
      if (form) {
        const label =
          {
            adjustStock: t('Post adjustment'),
            transferStock: t('Transfer'),
            allocateJobMaterial: t('Allocate'),
            releaseJobMaterial: t('Release'),
            deductJobMaterial: t('Consume'),
            receiveInternalPurchaseOrder: t('Receive'),
          }[op] ?? t('Saved');
        setNotice(order ? t('Purchase order') + ' ' + result.id : label + ' · ' + result.id);
        form.reset();
        if (order) setLineIds(['first']);
      }
      const response = await refresh();
      const posted = order && response.listInternalPurchaseOrders?.find((p) => p.id === result.id);
      if (posted) setNotice(t('Purchase order') + ' ' + posted.number);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function submit(op: string, type: string, input: (f: FormData) => Record<string, unknown>) {
    return (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      try {
        void run(op, type, input(new FormData(event.currentTarget)), event.currentTarget);
      } catch (e) {
        setError(message(e));
      }
    };
  }
  const locations = data?.listInventoryLocations.filter((l) => l.active) ?? [],
    items = data?.inventoryChoices?.items ?? [],
    vendors = data?.listVendors?.filter((v) => v.active) ?? [];
  return (
    <main className="panel">
      <h1>{t("Inventory")}</h1>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {data && (
        <fieldset disabled={busy}>
          <section>
            <h2>{t("Warehouse and truck stock")}</h2>
            <label>
              {t("Location")}
              <select value={selected} onChange={(e) => setSelected(e.target.value)}>
                <option value="">{t("All accessible locations")}</option>
                {options(locations)}
              </select>
            </label>
            <label>
              <input type="checkbox" checked={low} onChange={(e) => setLow(e.target.checked)} /> {t("Low stock only")}
            </label>
            <label>
              {t("Find stock by item or SKU")}
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} />
            </label>
            <table>
              <thead>
                <tr>
                  <th>{t("Location")}</th>
                  <th>{t("Item")}</th>
                  <th>{t("On hand")}</th>
                  <th>{t("Allocated")}</th>
                  <th>{t("Reorder point")}</th>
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
                  <h2>{t("Cycle count adjustment")}</h2>
                  {pick('Location', 'location', locations)}
                  {pick('Item', 'item', items)}
                  <label>
                    {t("Quantity difference")}
                    <input required name="qty" type="number" step=".0001" />
                  </label>
                  <label>
                    {t("Reason")}
                    <input required name="notes" />
                  </label>
                  <button>{t("Post adjustment")}</button>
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
                    }, e.currentTarget);
                  }}
                >
                  <h2>{t("Job materials")}</h2>
                  <RecordPicker kind="job" label={t('Job')} name="job" required />
                  {pick('Location', 'location', locations)}
                  {pick('Item', 'item', items)}
                  <label>
                    {t("Action")}
                    <select name="op">
                      <option value="allocateJobMaterial">{t("Allocate")}</option>
                      <option value="releaseJobMaterial">{t("Release")}</option>
                      <option value="deductJobMaterial">{t("Consume")}</option>
                    </select>
                  </label>
                  <label>
                    {t("Quantity")}
                    <input type="number" required name="qty" min=".0001" step=".0001" />
                  </label>
                  <label>
                    <input type="checkbox" name="bill" defaultChecked /> {t("Bill consumed material to job")}
                  </label>
                  <button>{t("Apply")}</button>
                </form>
              </>
            )}
            <h2>{t("Low-stock alerts")}</h2>
            {data.listInventoryAlerts
              .filter((a) => a.status !== 'resolved')
              .map((a) => (
                <p key={a.id}>
                  {a.itemName} · {a.locationName} · {a.quantityOnHand} {t("on hand ·")} {systemValue(a.status)}
                  {a.status === 'open' && (
                    <button
                      onClick={() => run('acknowledgeInventoryAlert', 'InventoryRecordAction', { id: a.id })}
                    >
                      {t("Acknowledge")}
                    </button>
                  )}
                </p>
              ))}
          </section>
          {office && (
            <>
              <section>
                <h2>{t("Transfer stock")}</h2>
                <form onSubmit={submit('transferStock', 'StockTransferInput', (f) => Object.fromEntries(f))}>
                  {pick('From', 'locationId', locations)}
                  {pick('To', 'destinationLocationId', locations)}
                  {pick('Item', 'catalogItemId', items)}
                  <label>
                    {t("Quantity")}
                    <input required type="number" min="0.0001" step="0.0001" name="quantity" />
                  </label>
                  <button>{t("Transfer")}</button>
                </form>
              </section>
              {admin && (
                <section>
                  <h2>{t("Stock settings")}</h2>
                  <form
                    onSubmit={submit('saveInventoryLocation', 'InventoryLocationInput', (f) => ({
                      ...Object.fromEntries(f),
                      memberId: value(f, 'memberId') || null,
                    }))}
                  >
                    <label>
                      {t("Location name")}
                      <input name="name" required />
                    </label>
                    <label>
                      {t("Kind")}
                      <select name="kind">
                        <option value="warehouse">{t("Warehouse")}</option>
                        <option value="truck">{t("Truck")}</option>
                      </select>
                    </label>
                    {pick('Truck technician', 'memberId', data.inventoryChoices!.members, true)}
                    <button>{t("Add location")}</button>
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
                        {t(s)}
                        <input
                          required={k !== 'initialQuantity'}
                          name={k}
                          type="number"
                          min="0"
                          step="0.0001"
                        />
                      </label>
                    ))}
                    <button>{t("Save stock level")}</button>
                  </form>
                </section>
              )}
              <section>
                <h2>{t("Vendors")}</h2>
                <ul>
                  {vendors.map((v) => (
                    <li key={v.id}>
                      {v.name} {admin && <button onClick={() => setEditing(v)}>{t("Edit")}</button>}{' '}
                      {admin && (
                        <ConfirmButton record={v.name} label={t("Archive")} onConfirm={() => run('archiveVendor', 'InventoryRecordAction', { id: v.id })} />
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
                      {t("Vendor name")}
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
                        {t(label)}
                        <input
                          name={key}
                          type={key === 'email' ? 'email' : 'text'}
                          defaultValue={editing?.[key] ?? ''}
                        />
                      </label>
                    ))}
                    <button>{editing ? t("Save vendor") : t("Add vendor")}</button>
                    {editing && (
                      <button type="button" onClick={() => setEditing(undefined)}>
                        {t("New vendor")}
                      </button>
                    )}
                  </form>
                )}
              </section>
              <section>
                <h2>{t("Purchase orders")}</h2>
                {card && <form
                  onSubmit={submit('createInternalPurchaseOrder', 'InternalOrderInput', (f) => ({
                    vendorId: value(f, 'vendorId'),
                    destinationLocationId: value(f, 'destinationLocationId'),
                    expectedOn: value(f, 'expectedOn') || null,
                    notes: value(f, 'notes'),
                    lines: lineIds.map((key) => ({
                      catalogItemId: value(f, 'item-' + key),
                      quantity: value(f, 'qty-' + key),
                      unitCostMinor: minor(value(f, 'cost-' + key), card.currency),
                    })),
                  }))}
                >
                  {pick('Vendor', 'vendorId', vendors)}
                  {pick('Destination', 'destinationLocationId', locations)}
                  <label>
                    {t("Expected on")}
                    <input type="date" name="expectedOn" />
                  </label>
                  <label>
                    {t("Order notes")}
                    <input name="notes" />
                  </label>
                  {lineIds.map((key) => (
                    <fieldset key={key}>
                      <legend>{t("Order line")}</legend>
                      {pick('Item', 'item-' + key, items)}
                      <label>
                        {t("Quantity")}
                        <input name={'qty-' + key} type="number" step="0.0001" min=".0001" required />
                      </label>
                      <label>
                        {t("Unit cost")} ({card?.currency})
                        <input name={'cost-' + key} type="number" min="0" step="any" required />
                      </label>
                      {lineIds.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setLineIds((ids) => ids.filter((id) => id !== key))}
                        >
                          {t("Remove line")}
                        </button>
                      )}
                    </fieldset>
                  ))}
                  <button type="button" onClick={() => setLineIds((ids) => [...ids, crypto.randomUUID()])}>
                    {t("Add line")}
                  </button>
                  <button>{t("Create order")}</button>
                </form>}
                {data.listInternalPurchaseOrders?.map((p) => (
                  <article key={p.id}>
                    <h3>{p.number}</h3>
                    <a href={'/api/order-pdf/purchase-orders/' + p.id}>{t("Download purchase order PDF")}</a>
                    <p>
                      {p.vendorName} → {p.locationName} · {systemValue(p.status)}
                      {p.deliveryRef && ' · Vendor email submitted'}
                    </p>
                    {p.status === 'draft' && (
                      <button
                        onClick={() =>
                          run('sendInternalPurchaseOrder', 'InternalOrderAction', { orderId: p.id })
                        }
                      >
                        {data.listVendors?.find((v) => v.id === p.vendorId)?.email
                          ? t("Email purchase order")
                          : t("Issue for manual delivery")}
                      </button>
                    )}
                    {['draft', 'sent'].includes(p.status) && (
                      <ConfirmButton label={t("Cancel order")} record={p.number}
                        onConfirm={() => run('cancelInternalPurchaseOrder', 'InternalOrderAction', {orderId:p.id})} />
                    )}
                    {p.lines.map((l) => (
                      <div key={l.id}>
                        {l.name} · {l.receivedQuantity} {t("of")} {l.quantity} {t("received")}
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
                                {t("Received now")}
                                <input
                                  name="quantity"
                                  required
                                  type="number"
                                  step=".0001"
                                  min=".0001"
                                  max={Number(l.quantity) - Number(l.receivedQuantity)}
                                />
                              </label>
                              <button>{t("Receive")}</button>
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
