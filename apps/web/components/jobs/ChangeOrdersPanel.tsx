'use client';
import { ConfirmButton } from '../ConfirmButton';
import { useCommandIntent } from '../command-intent';
import { useCallback, useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import type { Job } from './model';
import { major, money, minor, type CatalogItem } from '../quotes/model';
type Order = {
  id: string;
  number: string;
  title: string;
  status: string;
  scopeSummary: string;
  totalDeltaMinor: string;
};
export function ChangeOrdersPanel({ job, reloadJob }: { job: Job; reloadJob: () => Promise<void> }) {
  const [orders, setOrders] = useState<Order[]>(),
    [catalog, setCatalog] = useState<CatalogItem[]>([]),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [items, setItems] = useState([{ key: 'first', action: 'add' }]);
  const intent = useCommandIntent();
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(
    async () =>
      setOrders(
        (
          await graph<{ listJobChangeOrders: Order[] }>(
            'query($id:ID!){listJobChangeOrders(jobId:$id){id number title status scopeSummary totalDeltaMinor}}',
            { id: job.id }
          )
        ).listJobChangeOrders
      ),
    [job.id]
  );
  useEffect(() => {
    void refresh().catch((e) => setError(message(e)));
  }, [refresh]);
  useEffect(() => {
    void graph<{ quoteCatalogChoices: CatalogItem[] }>(
      'query($id:ID!){quoteCatalogChoices(clientId:$id){id name description currency unitPriceMinor unitCostMinor taxable}}',
      { id: job.clientId }
    )
      .then((r) => setCatalog(r.quoteCatalogChoices.filter((i) => i.currency === job.currency)))
      .catch(() => setCatalog([]));
  }, [job.clientId, job.currency]);
  async function save(op: string, type: string, input: object, form?: HTMLFormElement) {
    if (busy) return;
    setBusy(true);
    try {
      setError('');
      setNotice('');
      const result = await graph<Record<string, { notificationSent?: boolean; warning?: string }>>(
        'mutation($i:' + type + '!){' + op + '(input:$i){id notificationSent warning}}',
        {
          i: { ...input, requestId: intent.id(op, { jobId: job.id, ...input }), jobId: job.id },
        }
      );
      intent.acknowledge(op);
      if (form) {
        form.reset();
        setItems([{ key: 'first', action: 'add' }]);
        setNotice('Change order draft created.');
      }
      if (result[op].notificationSent === false)
        setNotice(
          'Published to the Client Hub. Delivery was not confirmed (' +
            (result[op].warning ?? 'unavailable').replaceAll('_', ' ') +
            '). Share the PDF for on-site approval.'
        );
      await Promise.all([refresh(), op === 'approveJobChangeOrder' && reloadJob()]);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  if (!orders)
    return (
      <section className="job-card">
        <h2>Change orders</h2>
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button
              onClick={() => {
                setError('');
                void refresh().catch((e) => setError(message(e)));
              }}
            >
              Retry
            </button>
          </>
        ) : (
          <p>Loading change orders…</p>
        )}
      </section>
    );
  return (
    <section className="job-card">
      <h2>Change orders</h2>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <fieldset disabled={busy}>
        {orders.map((o) => (
          <article key={o.id}>
            <strong>
              {o.number} · {o.title}
            </strong>
            <p>{o.scopeSummary}</p>
            <a href={'/api/order-pdf/change-orders/' + o.id}>Download PDF</a>
            <p>
              {o.status} · {money(o.totalDeltaMinor, job.currency)}
            </p>
            {o.status === 'draft' && (
              <button
                onClick={() =>
                  void save('sendJobChangeOrder', 'ChangeOrderActionInput', { changeOrderId: o.id })
                }
              >
                Send to Client Hub
              </button>
            )}
            {o.status === 'sent' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  if (!f.has('consent')) return;
                  const name = f.get('name');
                  void save('approveJobChangeOrder', 'ChangeOrderActionInput', {
                    changeOrderId: o.id,
                    name,
                    signature: name,
                    consent: true,
                  });
                }}
              >
                <label>
                  Customer signature
                  <input name="name" required />
                </label>
                <label>
                  <input type="checkbox" name="consent" required /> I approve the scope and price of change
                  order {o.number}.
                </label>
                <button>Approve on site</button>
                <button
                  type="button"
                  onClick={() =>
                    void save('declineJobChangeOrder', 'ChangeOrderActionInput', { changeOrderId: o.id })
                  }
                >
                  Customer declined
                </button>
              </form>
            )}
            {['draft', 'sent'].includes(o.status) && (
              <ConfirmButton
                label="Void change order"
                record={o.number + ' · ' + o.title}
                onConfirm={() =>
                  void save('voidJobChangeOrder', 'ChangeOrderActionInput', { changeOrderId: o.id })
                }
              />
            )}
          </article>
        ))}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            try {
              void save(
                'createJobChangeOrder',
                'CreateJobChangeOrderInput',
                {
                  title: f.get('title'),
                  scopeSummary: f.get('scope'),
                  lines: items.map(({ key, action }) => ({
                    action,
                    catalogItemId: f.get(key + 'catalog') || null,
                    ...(job.canCost && f.get(key + 'cost')
                      ? { unitCostMinor: minor(String(f.get(key + 'cost')), job.currency) }
                      : {}),
                    targetJobLineId: f.get(key + 'target') || null,
                    description:
                      action === 'remove'
                        ? job.lines.find((l) => l.id === f.get(key + 'target'))!.description
                        : f.get(key + 'description'),
                    quantity: action === 'remove' ? '1' : String(f.get(key + 'quantity')),
                    unitPriceMinor:
                      action === 'remove' ? '0' : minor(String(f.get(key + 'price')), job.currency),
                    taxCode: f.get(key + 'tax'),
                  })),
                },
                e.currentTarget
              );
            } catch (e) {
              setError(message(e));
            }
          }}
        >
          <label>
            Title
            <input name="title" required />
          </label>
          <label>
            Scope change
            <textarea name="scope" required />
          </label>
          {items.map(({ key, action }) => (
            <fieldset key={key}>
              <legend>Scope item</legend>
              {action !== 'remove' && (
                <label>
                  Pricebook item{' '}
                  <select
                    name={key + 'catalog'}
                    onChange={(e) => {
                      const item = catalog.find((i) => i.id === e.target.value),
                        form = e.target.form;
                      if (!item || !form) return;
                      for (const [suffix, val] of Object.entries({
                        description: item.name,
                        price: major(item.unitPriceMinor, job.currency),
                        cost: major(item.unitCostMinor, job.currency),
                        tax: item.taxable ? 'taxable' : 'exempt',
                      })) {
                        const field = form.elements.namedItem(key + suffix);
                        if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement)
                          field.value = val;
                      }
                    }}
                  >
                    <option value="">Custom item</option>
                    {catalog.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {job.canCost && action !== 'remove' && (
                <label>
                  Internal unit cost
                  <input name={key + 'cost'} type="number" min="0" step="any" />
                </label>
              )}
              <label>
                Line action
                <select
                  value={action}
                  onChange={(e) =>
                    setItems(items.map((x) => (x.key === key ? { ...x, action: e.target.value } : x)))
                  }
                >
                  {['add', 'modify', 'remove'].map((a) => (
                    <option key={a}>{a}</option>
                  ))}
                </select>
              </label>
              {action !== 'add' && (
                <label>
                  Existing line
                  <select
                    key={action}
                    name={key + 'target'}
                    required
                    defaultValue=""
                    onChange={(e) => {
                      const line = job.lines.find((l) => l.id === e.target.value);
                      if (action !== 'modify' || !line || !e.target.form) return;
                      for (const [suffix, value] of Object.entries({
                        description: line.description,
                        quantity: line.quantity,
                        price: major(line.unitPriceMinor, job.currency),
                        cost: major(line.unitCostMinor, job.currency),
                      })) {
                        const field = e.target.form.elements.namedItem(key + suffix);
                        if (field instanceof HTMLInputElement) field.value = value;
                      }
                    }}
                  >
                    <option value="">Choose an existing line</option>
                    {job.lines.map((l) => (
                      <option value={l.id} key={l.id}>
                        {l.description}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {action !== 'remove' && (
                <>
                  <label>
                    Description
                    <input name={key + 'description'} required />
                  </label>
                  <label>
                    Quantity
                    <input
                      name={key + 'quantity'}
                      type="number"
                      min=".0001"
                      step=".0001"
                      defaultValue="1"
                      required
                    />
                  </label>
                  <label>
                    Unit price ({job.currency})
                    <input name={key + 'price'} type="number" min="0" step="any" defaultValue="0" required />
                  </label>
                  <label>
                    Tax
                    <select name={key + 'tax'}>
                      <option>taxable</option>
                      <option>exempt</option>
                    </select>
                  </label>
                </>
              )}
              {items.length > 1 && (
                <button type="button" onClick={() => setItems(items.filter((x) => x.key !== key))}>
                  Remove scope item
                </button>
              )}
            </fieldset>
          ))}
          <button
            type="button"
            onClick={() => setItems([...items, { key: crypto.randomUUID(), action: 'add' }])}
          >
            Add another scope item
          </button>
          <button>Create draft</button>
        </form>
      </fieldset>
    </section>
  );
}
