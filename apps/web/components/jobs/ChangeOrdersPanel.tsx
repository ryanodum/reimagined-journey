'use client';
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
  const refresh = useCallback(
    async () =>
      setOrders(
        (
          await graph<{ listJobChangeOrders: Order[] }>(
            'query($id:ID!){listJobChangeOrders(jobId:$id){id number title status scopeSummary totalDeltaMinor}}',
            { id: job.id },
          )
        ).listJobChangeOrders,
      ),
    [job.id],
  );
  useEffect(() => {
    void refresh().catch(() => setOrders(undefined));
  }, [refresh]);
  useEffect(() => {
    void graph<{ quoteCatalogChoices: CatalogItem[] }>(
      'query($id:ID!){quoteCatalogChoices(clientId:$id){id name description currency unitPriceMinor unitCostMinor taxable}}',
      { id: job.clientId },
    )
      .then((r) => setCatalog(r.quoteCatalogChoices.filter((i) => i.currency === job.currency)))
      .catch(() => setCatalog([]));
  }, [job.clientId, job.currency]);
  async function save(op: string, type: string, input: object) {
    try {
      setError('');
      setNotice('');
      const result = await graph<Record<string, { notificationSent?: boolean; warning?: string }>>(
        'mutation($i:' + type + '!){' + op + '(input:$i){id notificationSent warning}}',
        {
          i: { ...input, requestId: crypto.randomUUID(), jobId: job.id },
        },
      );
      if (result[op].notificationSent === false)
        setNotice(
          'Published to the Client Hub. Delivery was not confirmed (' + (result[op].warning ?? 'unavailable').replaceAll('_', ' ') + '). Share the PDF for on-site approval.',
        );
      await Promise.all([refresh(), op === 'approveJobChangeOrder' && reloadJob()]);
    } catch (e) {
      setError(message(e));
    }
  }
  if (!orders) return null;
  return (
    <section className="job-card">
      <h2>Change orders</h2>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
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
                const name = new FormData(e.currentTarget).get('name');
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
              <button>Approve on site</button>
            </form>
          )}
          {['draft', 'sent'].includes(o.status) && (
            <button
              onClick={() =>
                void save('voidJobChangeOrder', 'ChangeOrderActionInput', { changeOrderId: o.id })
              }
            >
              Void change order
            </button>
          )}
        </article>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void save('createJobChangeOrder', 'CreateJobChangeOrderInput', {
            title: f.get('title'),
            scopeSummary: f.get('scope'),
            lines: items.map(({ key, action }) => ({
              action,
              catalogItemId: f.get(key + 'catalog') || null,
              ...(job.canCost && f.get(key + 'cost')
                ? { unitCostMinor: minor(String(f.get(key + 'cost')), job.currency) }
                : {}),
              targetJobLineId: f.get(key + 'target') || null,
              description: f.get(key + 'description'),
              quantity: String(f.get(key + 'quantity')),
              unitPriceMinor: minor(String(f.get(key + 'price')), job.currency),
              taxCode: f.get(key + 'tax'),
            })),
          });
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
                <select name={key + 'target'} required>
                  {job.lines.map((l) => (
                    <option value={l.id} key={l.id}>
                      {l.description}
                    </option>
                  ))}
                </select>
              </label>
            )}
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
              <input name={key + 'price'} type="number" min="0" step=".01" defaultValue="0" required />
            </label>
            <label>
              Tax
              <select name={key + 'tax'}>
                <option>taxable</option>
                <option>exempt</option>
              </select>
            </label>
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
    </section>
  );
}
