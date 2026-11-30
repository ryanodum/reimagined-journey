'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { graph, message, titleCase } from '../../lib/staff';
type Product = 'wisetack' | 'capital' | 'treasury' | 'fundbox' | 'alternative';
interface MoneyHome {
  products: { product: Product; mode: string; partner: string }[];
  eligibleJobs: { id: string; title: string; clientName: string }[];
  openInvoices: { id: string; number: string; clientName: string; openMinor: string }[];
  loans: {
    id: string;
    title: string;
    amountMinor: string;
    state: string;
    completeBy: string | null;
    href: string | null;
  }[];
  capital: {
    id: string;
    ref: string;
    principalMinor: string;
    feeMinor: string;
    remainingMinor: string;
    status: string;
    repaymentMode: string;
    href: string | null;
  }[];
  repayments: { offerId: string; kind: string; date: string; principalMinor: string; feeMinor: string }[];
  treasury: { id: string; balanceMinor: string; availableMinor: string; currency: string }[];
  destinations: { id: string; accountId: string; name: string }[];
  transfers: { id: string; accountId: string; amountMinor: string; state: string }[];
  cardholders: { id: string; name: string }[];
  cards: {
    id: string;
    lastFour: string;
    dailyMinor: string;
    monthlyMinor: string;
    atmMinor: string;
    allowedCategories: string[];
    frozen: boolean;
  }[];
  applications: { id: string; state: string; href: string | null }[];
  gateways: { id: string; provider: string; enabled: boolean; country: string }[];
}
const captions: Record<Product, string> = {
  wisetack: 'Consumer financing',
  capital: 'Capital',
  treasury: 'Treasury and spend cards',
  fundbox: 'Fundbox',
  alternative: 'Online gateways',
};
const usd = (s: string) => {
  const n = BigInt(s);
  return '$' + (n / 100n).toLocaleString('en-US') + '.' + String(n % 100n).padStart(2, '0');
};
const amount = (f: FormData, name: string) => {
  const m = /^(\d{1,16})(?:\.(\d{1,2}))?$/.exec(String(f.get(name) ?? ''));
  if (!m) throw Error('Enter a dollar value with up to two decimal places.');
  return (BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'))).toString();
};
export default function Money() {
  const [home, setHome] = useState<MoneyHome>(),
    [tab, setTab] = useState<Product>(),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(''),
    [failure, setFailure] = useState('');
  async function refresh() {
    const v = await graph<{ moneyServicesWorkspace: MoneyHome }>('{moneyServicesWorkspace}');
    setHome(v.moneyServicesWorkspace);
    setTab((old) => old ?? v.moneyServicesWorkspace.products[0]?.product);
  }
  useEffect(() => {
    refresh().catch((e) => setFailure(message(e)));
  }, []);
  async function act(
    e: FormEvent<HTMLFormElement>,
    name: string,
    kind: string,
    build: (f: FormData) => Record<string, unknown>,
    success: string
  ) {
    e.preventDefault();
    const form = e.currentTarget,
      f = new FormData(form),
      key = form.dataset.command ?? crypto.randomUUID();
    form.dataset.command = key;
    setBusy(true);
    setFailure('');
    setNotice('');
    try {
      const r = await graph<Record<string, { href?: string }>>(`mutation($i:${kind}!){${name}(input:$i)}`, {
        i: { commandId: key, ...build(f) },
      });
      delete form.dataset.command;
      if (r[name]?.href) window.open(r[name].href, '_blank', 'noopener,noreferrer');
      await refresh();
      form.reset();
      setNotice(success);
    } catch (err) {
      setFailure(message(err));
    } finally {
      setBusy(false);
    }
  }
  const resetKey = (e: FormEvent<HTMLFormElement>) => {
    delete e.currentTarget.dataset.command;
  };
  return (
    <section className="wf-page">
      <header>
        <h1>Financial services</h1>
        <a href="/billing">Back to billing</a>
      </header>
      {failure && <p role="alert">{failure}</p>}
      {notice && <p role="status">{notice}</p>}
      {!home && !failure && <p role="status">Loading financial services…</p>}
      {home && !home.products.length && <p>No financial programs are enrolled for this account.</p>}
      {home && (
        <>
          <nav className="wf-tabs" aria-label="Financial products">
            {home.products.map((p) => (
              <button
                key={p.product}
                aria-current={tab === p.product ? 'page' : undefined}
                onClick={() => {
                  setTab(p.product);
                  setNotice('');
                  setFailure('');
                }}
              >
                {captions[p.product]}
              </button>
            ))}
          </nav>
          {tab === 'wisetack' && (
            <>
              <section className="book-card">
                <h2>Offer financing</h2>
                {home.eligibleJobs.length ? (
                  <form
                    onInput={resetKey}
                    onSubmit={(e) =>
                      act(
                        e,
                        'requestConsumerFinancing',
                        'MoneyRequest',
                        (f) => ({
                          jobId: f.get('job'),
                          completionOn: f.get('due'),
                          residential: f.has('residential'),
                        }),
                        'Financing application created.'
                      )
                    }
                  >
                    <label>
                      Job
                      <select name="job">
                        {home.eligibleJobs.map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.title} · {x.clientName}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Planned completion
                      <input name="due" type="date" required />
                    </label>
                    <label>
                      <input name="residential" type="checkbox" required />
                      This is residential, one-off work.
                    </label>
                    <button disabled={busy}>Create financing application</button>
                  </form>
                ) : (
                  <p>No eligible uninvoiced jobs.</p>
                )}
              </section>
              <section className="book-card">
                <h2>Customer applications</h2>
                {home.loans.map((l) => (
                  <article key={l.id}>
                    <strong>{l.title}</strong> · {usd(l.amountMinor)} · {titleCase(l.state)}{' '}
                    {l.href && (
                      <a href={l.href} rel="noopener noreferrer">
                        Lender application
                      </a>
                    )}
                  </article>
                ))}
              </section>
            </>
          )}
          {tab === 'capital' && (
            <section className="book-card">
              <h2>Capital offers</h2>
              <button
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await graph('mutation($id:ID!){refreshCapitalOffers(commandId:$id)}', {
                      id: crypto.randomUUID(),
                    });
                    await refresh();
                  } catch (e) {
                    setFailure(message(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Check lender offers
              </button>
              {home.capital.map((o) => (
                <article key={o.id}>
                  <h3>
                    {usd(o.principalMinor)} · {titleCase(o.status)}
                  </h3>
                  <p>
                    Fixed fee {usd(o.feeMinor)} · Balance {usd(o.remainingMinor)} ·{' '}
                    {o.repaymentMode.replace('_', ' ')}
                  </p>
                  {o.href && (
                    <a href={o.href} rel="noopener noreferrer">
                      Review lender terms
                    </a>
                  )}
                  {o.status === 'offered' && (
                    <form
                      onInput={resetKey}
                      onSubmit={(e) =>
                        act(
                          e,
                          'acceptCapitalOffer',
                          'CapitalAccept',
                          (f) => ({
                            offerId: o.id,
                            principalMinor: o.principalMinor,
                            feeMinor: o.feeMinor,
                            consent: f.has('consent'),
                            password: f.get('password'),
                          }),
                          'Offer submitted to the lender.'
                        )
                      }
                    >
                      <label>
                        <input type="checkbox" required name="consent" />I accept the displayed capital offer
                        and fee subject to lender approval.
                      </label>
                      <label>
                        Confirm owner password
                        <input name="password" type="password" autoComplete="current-password" required />
                      </label>
                      <button disabled={busy}>Continue with lender</button>
                    </form>
                  )}
                  {o.status === 'funded' && (
                    <form
                      onInput={resetKey}
                      onSubmit={(e) =>
                        act(
                          e,
                          'requestCapitalRepayment',
                          'CapitalRepay',
                          (f) => ({
                            offerId: o.id,
                            amountMinor: amount(f, 'amount'),
                            password: f.get('password'),
                          }),
                          'Repayment requested.'
                        )
                      }
                    >
                      <label>
                        Voluntary payment (USD)
                        <input name="amount" required inputMode="decimal" />
                      </label>
                      <label>
                        Confirm owner password
                        <input name="password" type="password" autoComplete="current-password" required />
                      </label>
                      <button disabled={busy}>Request repayment</button>
                    </form>
                  )}
                  {home.repayments
                    .filter((r) => r.offerId === o.id)
                    .map((r, index) => (
                      <p key={index}>
                        {r.date} · {r.kind.replace('_', ' ')} · Principal {usd(r.principalMinor)} · Fee{' '}
                        {usd(r.feeMinor)}
                      </p>
                    ))}
                </article>
              ))}
            </section>
          )}
          {tab === 'treasury' && (
            <>
              <section className="book-card">
                <h2>Business account</h2>
                {home.treasury.map((x) => (
                  <article key={x.id}>
                    <p>
                      Balance {usd(x.balanceMinor)} · Available {usd(x.availableMinor)}
                    </p>
                    <form
                      onInput={resetKey}
                      onSubmit={(e) =>
                        act(
                          e,
                          'requestTreasuryTransfer',
                          'TreasuryTransfer',
                          (f) => ({
                            accountId: x.id,
                            destinationId: f.get('dest'),
                            amountMinor: amount(f, 'amount'),
                            password: f.get('password'),
                          }),
                          'Transfer requested.'
                        )
                      }
                    >
                      <label>
                        Verified bank
                        <select name="dest" required>
                          {home.destinations
                            .filter((d) => d.accountId === x.id)
                            .map((d) => (
                              <option key={d.id} value={d.id}>
                                {d.name}
                              </option>
                            ))}
                        </select>
                      </label>
                      <label>
                        Transfer amount (USD)
                        <input required name="amount" inputMode="decimal" />
                      </label>
                      <label>
                        Confirm owner password
                        <input name="password" type="password" autoComplete="current-password" required />
                      </label>
                      <button disabled={busy}>Request transfer</button>
                    </form>
                  </article>
                ))}
                {home.transfers.map((x) => (
                  <p key={x.id}>
                    {usd(x.amountMinor)} · {titleCase(x.state)}
                  </p>
                ))}
              </section>
              <section className="book-card">
                <h2>Spend cards</h2>
                {home.cardholders.length > 0 && (
                  <form
                    onInput={resetKey}
                    onSubmit={(e) =>
                      act(
                        e,
                        'issueSpendCard',
                        'SpendIssue',
                        (f) => ({ cardholderId: f.get('holder'), password: f.get('password') }),
                        'Physical card requested. It remains frozen until activated.'
                      )
                    }
                  >
                    <label>
                      Verified cardholder
                      <select name="holder">
                        {home.cardholders.map((h) => (
                          <option key={h.id} value={h.id}>
                            {h.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Confirm owner password
                      <input name="password" type="password" autoComplete="current-password" required />
                    </label>
                    <button disabled={busy}>Issue physical card</button>
                  </form>
                )}
                {home.cards.map((c) => (
                  <form
                    key={c.id}
                    onInput={resetKey}
                    onSubmit={(e) =>
                      act(
                        e,
                        'setSpendCardControls',
                        'SpendControls',
                        (f) => ({
                          cardId: c.id,
                          dailyMinor: amount(f, 'day'),
                          monthlyMinor: amount(f, 'month'),
                          atmMinor: amount(f, 'atm'),
                          allowedCategories: String(f.get('categories') ?? '')
                            .split(',')
                            .map((x) => x.trim())
                            .filter(Boolean),
                          frozen: f.has('frozen'),
                          password: f.get('password'),
                        }),
                        'Spend controls saved.'
                      )
                    }
                  >
                    <h3>Card ending {c.lastFour}</h3>
                    {(
                      [
                        ['day', 'Daily limit', c.dailyMinor],
                        ['month', 'Monthly limit', c.monthlyMinor],
                        ['atm', 'Daily ATM limit', c.atmMinor],
                      ] as const
                    ).map(([n, title, v]) => (
                      <label key={n}>
                        {title} (USD)
                        <input
                          required
                          name={n}
                          defaultValue={usd(v).replace(/[$,]/g, '')}
                          inputMode="decimal"
                        />
                      </label>
                    ))}
                    <label>
                      Allowed merchant categories
                      <input
                        name="categories"
                        defaultValue={c.allowedCategories.join(', ')}
                        placeholder="Comma-separated categories"
                      />
                    </label>
                    <label>
                      <input type="checkbox" name="frozen" defaultChecked={c.frozen} />
                      Freeze this card
                    </label>
                    <label>
                      Confirm owner password
                      <input type="password" name="password" autoComplete="current-password" required />
                    </label>
                    <button disabled={busy}>Save card controls</button>
                  </form>
                ))}
              </section>
            </>
          )}
          {tab === 'fundbox' && (
            <section className="book-card">
              <h2>Invoice financing application</h2>
              <form
                onInput={resetKey}
                onSubmit={(e) =>
                  act(
                    e,
                    'submitFundboxApplication',
                    'FundboxConsent',
                    (f) => ({ invoiceIds: f.getAll('invoice'), consent: f.has('consent') }),
                    'Application submitted for underwriting.'
                  )
                }
              >
                <fieldset>
                  <legend>Share selected open invoices</legend>
                  {home.openInvoices.map((x) => (
                    <label key={x.id}>
                      <input type="checkbox" name="invoice" value={x.id} />
                      {x.number} · {x.clientName} · {usd(x.openMinor)}
                    </label>
                  ))}
                </fieldset>
                <label>
                  <input name="consent" type="checkbox" required />I authorize sharing these invoice balances
                  and dates with Fundbox for underwriting.
                </label>
                <button disabled={busy || !home.openInvoices.length}>Submit application</button>
              </form>
              {home.applications.map((f) => (
                <p key={f.id}>
                  {titleCase(f.state)} {f.href && <a href={f.href}>Continue with Fundbox</a>}
                </p>
              ))}
            </section>
          )}
          {tab === 'alternative' && (
            <section className="book-card">
              <h2>Online payment gateway</h2>
              <form
                onInput={resetKey}
                onSubmit={(e) =>
                  act(
                    e,
                    'activatePaymentGateway',
                    'MoneyActivation',
                    (f) => ({ gatewayId: f.get('gateway'), supportReference: f.get('reference') }),
                    'Online gateway activated.'
                  )
                }
              >
                <label>
                  Gateway
                  <select name="gateway">
                    {home.gateways.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.provider} · {g.enabled ? 'Active' : (g.country ?? 'Configured')}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Signed support reference
                  <input name="reference" required />
                </label>
                <button disabled={busy}>Activate gateway</button>
              </form>
            </section>
          )}
        </>
      )}
    </section>
  );
}
