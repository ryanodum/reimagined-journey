'use client';
import { useEffect, useState, useRef, type FormEvent } from 'react';
import { graph, message } from '../../lib/staff';
type Invoice = { id: string; number: string; revision: number; dueOn: string; state: string };
type Home = { invoices: Invoice[]; clients: { id: string; name?: string; displayName?: string }[] };
type Row = { id: string; name: string; address: string; channel: 'email' | 'sms' };
type Settings = {
  administrative: boolean;
  mayRemind: boolean;
  settings: { audience: string; clientId: string | null; mode: string; name: string; days: number | null }[];
  rule: {
    firstDays: number | null;
    secondDays: number | null;
    firstMessage: string;
    secondMessage: string;
  } | null;
  recipients: Row[];
  deliveries: {
    id: string;
    kind: string;
    channel: string;
    recipient: string;
    state: string;
    phase: string | null;
    dueAt: string;
  }[];
};
const v = (f: FormData, name: string) => String(f.get(name) ?? '');
const reset = (e: FormEvent<HTMLFormElement>) => {
  delete e.currentTarget.dataset.command;
};
export default function InvoiceDelivery() {
  const [home, setHome] = useState<Home>(),
    [data, setData] = useState<Settings>(),
    [doc, setDoc] = useState(''),
    [which, setWhich] = useState(''),
    [section, setSection] = useState('Delivery'),
    [audience, setAudience] = useState('residential'),
    [client, setClient] = useState(''),
    [term, setTerm] = useState('0'),
    [working, setWorking] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const refreshSequence = useRef(0);
  const invoice = home?.invoices.find((i) => i.id === doc),
    recipient = data?.recipients.find((r) => r.id + '/' + r.channel === which);
  async function refresh(key: string) {
    const sequence = ++refreshSequence.current;
    const r = await graph<{ invoiceDeliveryWorkspace: Settings }>(
      'query($i:ID){invoiceDeliveryWorkspace(invoiceId:$i)}',
      { i: key || null }
    );
    if (sequence === refreshSequence.current) setData(r.invoiceDeliveryWorkspace);
  }
  useEffect(() => {
    Promise.all([
      graph<{ financialWorkspace: Home }>('{financialWorkspace}').then((r) => setHome(r.financialWorkspace)),
      refresh(''),
    ]).catch((e) => setError(message(e)));
  }, []);
  async function choose(k: string) {
    setDoc(k);
    setWhich('');
    setError('');
    setNotice('');
    setData(undefined);
    try {
      await refresh(k);
    } catch (e) {
      setError(message(e));
    }
  }
  async function send(
    e: FormEvent<HTMLFormElement>,
    name: string,
    type: string,
    args: (f: FormData) => object,
    ok: string
  ) {
    e.preventDefault();
    const form = e.currentTarget;
    setError('');
    setNotice('');
    setWorking(true);
    try {
      const i = { commandId: (form.dataset.command ??= crypto.randomUUID()), ...args(new FormData(form)) };
      await graph('mutation($i:' + type + '!){' + name + '(input:$i)}', { i });
      delete form.dataset.command;
      await refresh(doc);
      setNotice(ok);
    } catch (ex) {
      setError(message(ex));
    } finally {
      setWorking(false);
    }
  }
  return (
    <section className="wf-page">
      <header>
        <h1>Invoice delivery</h1>
        <a href="/billing">Back to billing</a>
      </header>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <nav className="wf-tabs" aria-label="Invoice tools">
        {[
          'Delivery',
          ...(data?.administrative ? ['Payment terms'] : []),
          ...(data?.mayRemind ? ['Overdue reminders'] : []),
        ].map((x) => (
          <button
            key={x}
            aria-current={section === x ? 'page' : undefined}
            onClick={() => {
              setSection(x);
              setNotice('');
              setError('');
            }}
          >
            {x}
          </button>
        ))}
      </nav>
      {section === 'Delivery' && (
        <>
          <label>
            Invoice
            <select aria-label="Invoice" value={doc} onChange={(e) => void choose(e.target.value)}>
              <option value="">Choose an invoice</option>
              {home?.invoices.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.number}
                </option>
              ))}
            </select>
          </label>
          {invoice && data && (
            <>
              <section className="book-card">
                <h2>{invoice.number}</h2>
                <p>
                  Due {invoice.dueOn} · {invoice.state}
                </p>
                {data.recipients.length ? (
                  <form
                    onInput={reset}
                    onSubmit={(e) =>
                      void send(
                        e,
                        'deliverInvoice',
                        'SendInvoiceInput',
                        (f) => ({
                          invoiceId: doc,
                          expectedRevision: invoice.revision,
                          contactId: recipient!.id,
                          channel: recipient!.channel,
                          message: v(f, 'message'),
                          includePdf: recipient!.channel === 'email' && f.has('pdf'),
                        }),
                        'Invoice queued for delivery.'
                      )
                    }
                  >
                    <label>
                      Billing recipient
                      <select
                        aria-label="Billing recipient"
                        required
                        value={which}
                        onChange={(e) => setWhich(e.target.value)}
                      >
                        <option value="">Choose recipient and channel</option>
                        {data.recipients.map((r) => (
                          <option value={r.id + '/' + r.channel} key={r.id + '/' + r.channel}>
                            {r.name} · {r.channel === 'sms' ? 'SMS' : 'Email'} · {r.address}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Customer message
                      <textarea
                        name="message"
                        maxLength={recipient?.channel === 'sms' ? 1500 : 6000}
                        placeholder="Your invoice is ready."
                      />
                    </label>
                    {recipient?.channel === 'email' && (
                      <label>
                        <input type="checkbox" name="pdf" />
                        Attach a PDF copy
                      </label>
                    )}
                    <button disabled={working || !recipient}>Send invoice</button>
                  </form>
                ) : (
                  <p>No eligible billing contacts for this invoice.</p>
                )}
              </section>
              <section className="book-card">
                <h2>Delivery history</h2>
                <button onClick={() => refresh(doc).catch((e) => setError(message(e)))}>Refresh history</button>
                {data.deliveries.length ? (
                  <table>
                    <thead>
                      <tr>
                        {['Type', 'Recipient', 'Channel', 'Status', 'Scheduled'].map((x) => (
                          <th key={x}>{x}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.deliveries.map((d) => (
                        <tr key={d.id}>
                          <td>
                            {d.kind === 'delivery'
                              ? 'Invoice'
                              : d.kind === 'overdue_1'
                                ? 'First reminder'
                                : 'Second reminder'}
                          </td>
                          <td>{d.recipient}</td>
                          <td>{d.channel}</td>
                          <td>{d.phase === 'unknown' ? 'Awaiting provider confirmation' : d.state}</td>
                          <td>{new Date(d.dueAt).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p>No direct deliveries yet.</p>
                )}
              </section>
            </>
          )}
        </>
      )}
      {section === 'Payment terms' && data?.administrative && (
        <section className="book-card">
          <h2>Payment terms</h2>
          <form
            onInput={reset}
            onSubmit={(e) =>
              void send(
                e,
                'setBillingTerms',
                'ConfigureBillingTermInput',
                (f) => ({
                  audience,
                  clientId: audience === 'client' ? client : null,
                  term:
                    term === 'inherit'
                      ? null
                      : term === 'month_end'
                        ? { mode: 'month_end' }
                        : { mode: 'net', days: term === 'custom' ? Number(v(f, 'days')) : Number(term) },
                }),
                'Payment terms saved.'
              )
            }
          >
            <label>
              Apply to
              <select
                value={audience}
                onChange={(e) => {
                  setAudience(e.target.value);
                  setTerm('0');
                }}
              >
                <option value="residential">Residential default</option>
                <option value="commercial">Commercial default</option>
                <option value="client">Individual client</option>
              </select>
            </label>
            {audience === 'client' && (
              <label>
                Client
                <select value={client} onChange={(e) => setClient(e.target.value)} required>
                  <option value="">Choose a client</option>
                  {home?.clients.map((c) => (
                    <option value={c.id} key={c.id}>
                      {c.name ?? c.displayName}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Payment term
              <select aria-label="Payment term" value={term} onChange={(e) => setTerm(e.target.value)}>
                {[
                  ...(audience === 'client' ? [['inherit', 'Use account default']] : []),
                  ['0', 'Due on receipt'],
                  ...['7', '15', '30', '45', '60'].map((x) => [x, 'Net ' + x]),
                  ['month_end', 'End of month'],
                  ['custom', 'Custom day count'],
                ].map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {term === 'custom' && (
              <label>
                Net days
                <input required type="number" name="days" min="0" max="32767" />
              </label>
            )}
            <button disabled={working}>Save payment terms</button>
          </form>
          <ul>
            {data.settings.map((s) => (
              <li key={s.audience + (s.clientId ?? '')}>
                {s.clientId ? (home?.clients.find((c) => c.id === s.clientId)?.name ?? 'Client') : s.audience} ·{' '}
                {s.name}
              </li>
            ))}
          </ul>
        </section>
      )}
      {section === 'Overdue reminders' && data?.mayRemind && (
        <section className="book-card">
          <h2>Overdue reminders</h2>
          <p>Send after 8 a.m. in the business time zone using the original recipient and delivery channel.</p>
          <form
            key={JSON.stringify(data.rule)}
            onInput={reset}
            onSubmit={(e) =>
              void send(
                e,
                'scheduleOverdueReminders',
                'ConfigureOverdueInput',
                (f) => ({
                  firstDays: v(f, 'first') ? Number(v(f, 'first')) : null,
                  secondDays: v(f, 'second') ? Number(v(f, 'second')) : null,
                  firstMessage: v(f, 'firstMessage'),
                  secondMessage: v(f, 'secondMessage'),
                }),
                'Overdue reminders saved.'
              )
            }
          >
            {(['first', 'second'] as const).map((key, i) => (
              <fieldset key={key}>
                <legend>{i ? 'Second reminder' : 'First reminder'}</legend>
                <label>
                  Days after due date
                  <input
                    type="number"
                    name={key}
                    min="1"
                    max="90"
                    defaultValue={data.rule?.[i ? 'secondDays' : 'firstDays'] ?? ''}
                    placeholder="Off"
                  />
                </label>
                <label>
                  Customer message
                  <textarea
                    name={key + 'Message'}
                    defaultValue={
                      data.rule?.[i ? 'secondMessage' : 'firstMessage'] ?? 'Your invoice is past due.'
                    }
                    maxLength={1450}
                  />
                </label>
              </fieldset>
            ))}
            <button disabled={working}>Save reminders</button>
          </form>
        </section>
      )}
    </section>
  );
}
