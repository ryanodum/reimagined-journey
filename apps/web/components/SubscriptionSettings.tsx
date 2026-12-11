'use client';
import { useEffect, useState, useCallback } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import { useWebLocale } from './WebLocale';
import { useWorkspaceActor, useWorkspaceGraph } from './WorkspaceActor';
import { expectedWorkspaceHeader } from '../../../packages/contracts/src/workspace-actor';
const terms = ['month_to_month', 'monthly_12m_term', 'annual_prepaid'] as const;
type Term = (typeof terms)[number];
type Rate = { plan: string; seats: number } & Record<Term, number>;
type Offer = {
  id: string;
  product: string;
  reference: string;
  basePlan: string | null;
  includedSeats: number | null;
  commitment: Term | null;
  amount: number;
};
type Account = {
  legacyControls: boolean;
  hasBillingCustomer: boolean;
  billingStatus: string | null;
  plan: string;
  basePlan: string | null;
  state: string;
  includedSeats: number;
  extraSeats: number;
  seatPrice: number;
  occupied: number;
  commitment: Term;
  baseAmount: number;
  promoEndsAt: string | null;
  version: string;
  country: string;
  channel: string;
  offers: Offer[];
  rates: Rate[];
  addons: { addon: string; amount: number }[];
};
const prices = { marketing_suite: 9900, receptionist: 9900, sales_pipeline: 4900 };
const money = (minor: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(minor / 100);
export function SubscriptionSettings() {
  const workspaceGraph = useWorkspaceGraph();
  const [account, setAccount] = useState<Account | null>(null),
    [plan, setPlan] = useState(''),
    [seats, setSeats] = useState(1),
    [extra, setExtra] = useState(0),
    [term, setTerm] = useState<Term>('month_to_month');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [proposal, setProposal] = useState<{ title: string; input: object; key: string } | null>(null),
    [booksOffer, setBooksOffer] = useState('');
  const load = useCallback(async () => {
    const { commercialAccount: a } = await workspaceGraph<{ commercialAccount: Account }>('{commercialAccount}');
    setAccount(a);
    setPlan(a.plan);
    setSeats(a.includedSeats);
    setExtra(a.extraSeats);
    setTerm(a.commitment);
    setBooksOffer(a.offers.find((o) => o.product === 'bookkeeping')?.id ?? '');
  }, [workspaceGraph]);
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, [load]);
  const offer = account?.offers.find((o) => o.id === plan && o.product === 'Custom');
  const rate = account?.rates.find((r) => r.plan === plan && r.seats === seats);
  const base = offer?.amount ?? rate?.[term];
  const bundled = (account?.basePlan ?? account?.plan) === 'Plus' && account?.state === 'paid';
  function review(title: string, patch: object) {
    setProposal({ title, input: { ...patch, expectedVersion: account!.version }, key: crypto.randomUUID() });
    setError('');
    setNotice('');
  }
  async function confirm() {
    if (!proposal) return;
    setBusy(true);
    setError('');
    try {
      await graph('mutation($i:CommercialChangeInput!){changeCommercialAccount(input:$i){version}}', {
        i: { ...proposal.input, requestId: proposal.key },
      });
      setProposal(null);
      await load();
      setNotice('Subscription updated.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  if (account && !account.legacyControls) return <FieldworkSubscription account={account} />;
  return (
    <main className="page">
      <h1>Subscription</h1>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {account && (
        <>
          <section className="panel form">
            <h2>Plan and billed seats</h2>
            <p>
              {account.plan} · {account.state} · {account.occupied} of{' '}
              {account.includedSeats + account.extraSeats} seats occupied
            </p>
            {account.promoEndsAt && (
              <p>
                Introductory rate expires {account.promoEndsAt.slice(0, 10)}. The regular plan rate is{' '}
                {money(account.baseAmount)} per month.
              </p>
            )}
            <label>
              Plan
              <select
                value={plan}
                onChange={(e) => {
                  const next = e.target.value;
                  setPlan(next);
                  const first = account.rates.find((r) => r.plan === next);
                  setSeats(first?.seats ?? 0);
                  setExtra(0);
                  setProposal(null);
                }}
              >
                {account.plan === 'Custom' && <option value="Custom">Current custom contract</option>}
                {['Core', 'Connect', 'Grow', 'Plus'].map((v) => (
                  <option key={v}>{v}</option>
                ))}
                {account.offers
                  .filter((o) => o.product === 'Custom')
                  .map((o) => (
                    <option key={o.id} value={o.id}>
                      Custom · {o.reference} · {o.includedSeats} seats
                    </option>
                  ))}
              </select>
            </label>
            {offer ? (
              <p>
                {titleCase(offer.commitment!)} · {offer.includedSeats} seats · {offer.reference}
              </p>
            ) : (
              plan !== 'Custom' && (
                <>
                  <label>
                    Included seats
                    <select
                      value={seats}
                      onChange={(e) => {
                        setSeats(Number(e.target.value));
                        setExtra(0);
                        setProposal(null);
                      }}
                    >
                      {account.rates
                        .filter((r) => r.plan === plan)
                        .map((r) => (
                          <option key={r.seats}>{r.seats}</option>
                        ))}
                    </select>
                  </label>
                  <label>
                    Additional billed seats
                    <input
                      type="number"
                      min={0}
                      max={plan === 'Core' ? 1 : 15 - seats}
                      value={extra}
                      onChange={(e) => {
                        setExtra(Number(e.target.value));
                        setProposal(null);
                      }}
                    />
                  </label>
                  <label>
                    Commitment
                    <select
                      value={term}
                      onChange={(e) => {
                        setTerm(e.target.value as Term);
                        setProposal(null);
                      }}
                    >
                      {terms.map((v) => (
                        <option key={v} value={v}>
                          {titleCase(v)}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )
            )}
            {base != null && (
              <>
                <p>
                  {money(base)} regular monthly equivalent
                  {extra > 0 ? ' + ' + money(extra * account.seatPrice) + ' for extra seats' : ''} · USD
                </p>
                <button
                  disabled={
                    busy ||
                    extra < 0 ||
                    !Number.isInteger(extra) ||
                    (!offer &&
                      (extra > (plan === 'Core' ? 1 : 15 - seats) || seats + extra < account.occupied))
                  }
                  onClick={() =>
                    review(
                      'Change to ' +
                        (offer ? 'Custom' : plan) +
                        ' for ' +
                        money(base + extra * account.seatPrice) +
                        ' per month equivalent.',
                      {
                        plan: offer ? 'Custom' : plan,
                        includedSeats: offer?.includedSeats ?? seats,
                        extraSeats: extra,
                        commitment: offer?.commitment ?? term,
                        offerId: offer?.id,
                      }
                    )
                  }
                >
                  Review plan change
                </button>
              </>
            )}
          </section>
          <section className="panel form">
            <h2>Add-ons</h2>
            {[...Object.keys(prices), 'bookkeeping'].map((k) => {
              const active = account.addons.find((a) => a.addon === k),
                eligible =
                  account.state === 'paid' &&
                  (k === 'bookkeeping'
                    ? account.country === 'US' && account.channel === 'direct'
                    : k === 'sales_pipeline' || ['CA', 'US', 'GB'].includes(account.country));
              const included = bundled && k !== 'bookkeeping' && eligible;
              const quote = account.offers.find((o) => o.id === booksOffer),
                amount =
                  active?.amount ?? (k === 'bookkeeping' ? quote?.amount : prices[k as keyof typeof prices]);
              return (
                <div key={k}>
                  <h3>{titleCase(k)}</h3>
                  <p>
                    {included
                      ? 'Included in Plus'
                      : active
                        ? 'Active · ' + money(active.amount) + '/month'
                        : !eligible
                          ? 'Unavailable for this account'
                          : amount != null
                            ? money(amount) + '/month'
                            : 'A signed bookkeeping quote is required.'}
                  </p>
                  {k === 'bookkeeping' &&
                    !active &&
                    eligible &&
                    account.offers.some((o) => o.product === k) && (
                      <label>
                        Signed offer
                        <select value={booksOffer} onChange={(e) => setBooksOffer(e.target.value)}>
                          {account.offers
                            .filter((o) => o.product === k)
                            .map((o) => (
                              <option key={o.id} value={o.id}>
                                {o.reference} · {money(o.amount)}/month
                              </option>
                            ))}
                        </select>
                      </label>
                    )}
                  {!included && (active || (eligible && amount != null)) && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        review(
                          (active ? 'Cancel ' : 'Activate ') +
                            titleCase(k) +
                            (active ? '' : ' for ' + money(amount!) + '/month') +
                            '.',
                          {
                            addon: k,
                            enabled: !active,
                            offerId: k === 'bookkeeping' && !active ? booksOffer : undefined,
                          }
                        )
                      }
                    >
                      {active ? 'Cancel' : 'Activate'} {titleCase(k)}
                    </button>
                  )}
                </div>
              );
            })}
          </section>
        </>
      )}
      {proposal && (
        <section className="panel">
          <h2>Confirm subscription change</h2>
          <p>{proposal.title} This change takes effect immediately.</p>
          <button disabled={busy} onClick={confirm}>
            Confirm change
          </button>
          <button disabled={busy} onClick={() => setProposal(null)}>
            Keep current subscription
          </button>
        </section>
      )}
    </main>
  );
}

function FieldworkSubscription({ account }: { account: Account }) {
  const actor = useWorkspaceActor();
  const { t, systemValue, locale } = useWebLocale();
  const [plan, setPlan] = useState(account.plan === 'Crew' || account.occupied > 1 ? 'Crew' : 'Solo');
  const [term, setTerm] = useState(
    account.commitment === 'annual_prepaid' ? 'annual_prepaid' : 'month_to_month'
  );
  const [extra, setExtra] = useState(
    Math.max(account.occupied - 10, account.plan === 'Crew' ? account.extraSeats : 0, 0)
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function open(action: 'billing-portal' | 'billing-checkout') {
    setError('');
    setBusy(true);
    try {
      const response = await fetch('/api/staff/' + action, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [expectedWorkspaceHeader]: actor },
        body: JSON.stringify(
          action === 'billing-portal'
            ? {}
            : { plan, commitment: term, extraSeats: plan === 'Crew' ? extra : 0 }
        ),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message ?? 'Billing is unavailable.');
      window.location.assign(result.portalUrl ?? result.checkoutUrl);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  return (
    <main className="page">
      <h1>{t('Subscription')}</h1>
      {account.billingStatus === 'past_due' && <section className="panel" role="alert" style={{ borderLeft: '4px solid #a15b00' }}>
        <strong>{locale === 'es' ? 'El pago de renovación falló.' : 'Your renewal payment failed.'}</strong>
        <p>{locale === 'es' ? 'Tu espacio de trabajo sigue activo. Actualiza tu método de pago en Stripe.' :
          'Your workspace remains active. Update your payment method in Stripe.'}</p>
        <button className="primary" disabled={busy} onClick={() => open('billing-portal')}>
          {locale === 'es' ? 'Actualizar método de pago' : 'Update payment method'}
        </button>
      </section>}
      <p>
        {t('Current subscription')} · {account.plan} · {systemValue(account.state)}
      </p>
      <fieldset className="panel form">
        <legend>{t('Choose a plan')}</legend>
        <label>
          <span>
            <input
              type="radio"
              name="plan"
              value="Solo"
              checked={plan === 'Solo'}
              disabled={account.occupied > 1}
              onChange={() => setPlan('Solo')}
            />{' '}
            Solo
          </span>
          <strong>{t('$39/month or $32/month billed annually')}</strong>
          <span>{t('1 user · 250 SMS segments · 5 GiB storage · 50 AI credits')}</span>
        </label>
        <label>
          <span>
            <input
              type="radio"
              name="plan"
              value="Crew"
              checked={plan === 'Crew'}
              onChange={() => setPlan('Crew')}
            />{' '}
            Crew
          </span>
          <strong>{t('$99/month or $82/month billed annually')}</strong>
          <span>{t('10 users · 1,000 SMS segments · 25 GiB storage · 200 AI credits')}</span>
          <span>{t('$10/month per additional user, up to 20 users total')}</span>
        </label>
        {plan === 'Crew' && (
          <label>
            {t('Additional billed seats')}
            <input
              type="number"
              min={Math.max(0, account.occupied - 10)}
              max={10}
              value={Number.isNaN(extra) ? '' : extra}
              onChange={(e) => setExtra(e.currentTarget.valueAsNumber)}
            />
          </label>
        )}
        <label>
          {t('Billing frequency')}
          <select value={term} onChange={(e) => setTerm(e.target.value)}>
            <option value="month_to_month">{t('Monthly')}</option>
            <option value="annual_prepaid">{t('Annually')}</option>
          </select>
        </label>
        <p>
          {t('Prices in USD.')} {term === 'annual_prepaid' ? t('Annual total') : t('Monthly total')} ·{' '}
          {money(
            (plan === 'Solo'
              ? term === 'annual_prepaid'
                ? 3200
                : 3900
              : (term === 'annual_prepaid' ? 8200 : 9900) + 1000 * (extra || 0)) *
              (term === 'annual_prepaid' ? 12 : 1)
          )}
        </p>
        <button
          className="primary"
          disabled={
            busy ||
            (plan === 'Crew' &&
              (!Number.isInteger(extra) || extra < 0 || extra > 10 || 10 + extra < account.occupied))
          }
          onClick={() => open('billing-checkout')}
        >
          {t('Subscribe / Upgrade with Stripe')}
        </button>
      </fieldset>
      <button disabled={busy || !account.hasBillingCustomer} onClick={() => open('billing-portal')}>
        {t('Manage payment method & invoices')}
      </button>
      {error && <p role="alert">{t(error)}</p>}
    </main>
  );
}
