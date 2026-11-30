'use client';
import { useWebLocale } from '../WebLocale';
import { useCallback, useEffect, useState } from 'react';
import { graph, message, titleCase } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
type Status = {
  mandateState: string | null;
  deliveryState: string | null;
  error: string | null;
  contacts: { id: string; name: string }[];
  cycles: {
    id: string;
    invoiceId: string;
    number: string;
    cycleOn: string;
    currency: string;
    totalMinor: string;
    outstandingMinor: string;
    needsRecovery: boolean;
    recoveryReason: string | null;
    attempts: { id: string; state: string; lastFour: string | null; error: string | null }[];
  }[];
};
export function RecurringCollections({ jobId, version }: { jobId: string; version: number }) {
  const { t } = useWebLocale();
  const [data, setData] = useState<Status | null>(null),
    [err, setErr] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const reload = useCallback(async () => {
    const r = await graph<{ recurringBillingStatus: Status }>(
      'query($id:ID!){recurringBillingStatus(jobId:$id){mandateState deliveryState error contacts{id name} cycles{id number invoiceId cycleOn currency totalMinor outstandingMinor needsRecovery recoveryReason attempts{id state lastFour error}}}}',
      { id: jobId }
    );
    setData(r.recurringBillingStatus);
  }, [jobId]);
  useEffect(() => {
    void reload().catch((e) => setErr(message(e)));
  }, [reload, version]);
  async function command(op: 'requestPaymentMandate' | 'retryRecurringCharge', input: object) {
    setErr('');
    setBusy(true);
    setNotice('');
    try {
      await graph(
        'mutation($input:' +
          (op === 'requestPaymentMandate'
            ? 'RecurringMandateRequestInput'
            : 'RetryRecurringChargeInput') +
          '!){' +
          op +
          '(input:$input){id state}}',
        { input: { commandId: crypto.randomUUID(), ...input } }
      );
      await reload();
      setNotice(
        op === 'requestPaymentMandate' ? t('Authorization request sent.') : t('Collection retry queued.')
      );
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="job-card">
      <h2>{t('Recurring collections')}</h2>
      <Alert>{err}</Alert>
      <Feedback>{notice}</Feedback>
      {data && (
        <>
          <p>
            {t('Payment authorization ')}
            {data.mandateState ? t(titleCase(data.mandateState)) : t('needed')}
          </p>
          {data.error && (
            <p role="alert">
              {t('Billing is paused. ')}
              {t(titleCase(data.error))}
              {t(' needs attention.')}
            </p>
          )}
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              void command('requestPaymentMandate', {
                jobId,
                contactId: new FormData(e.currentTarget).get('contact'),
                channel: new FormData(e.currentTarget).get('channel')
              });
            }}
          >
            <label>
              {t('Billing contact')}
              <select aria-label={t('Billing contact')} name="contact" required defaultValue="">
                <option value="">{t('Choose contact')}</option>
                {data.contacts.map((c) => (
                  <option value={c.id} key={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('Send request by')}
              <select name="channel" defaultValue="email">
                <option value="email">{t('Email')}</option>
                <option value="sms">{t('Text message')}</option>
              </select>
            </label>
            {data.deliveryState && (
              <p>
                {t('Text message ')}
                {t(titleCase(data.deliveryState))}
              </p>
            )}
            <button disabled={busy || !data.contacts.length}>
              {t('Request payment authorization')}
            </button>
            {!data.contacts.length && (
              <p>{t('Enable Client Hub and email on a billing contact for this property.')}</p>
            )}
          </form>
          {data.cycles.map((c) => (
            <article key={c.id}>
              <h3>
                {t('Invoice ')}
                {c.number}
              </h3>
              <p>
                {c.cycleOn}
                {t(' · Outstanding')}{' '}
                {new Intl.NumberFormat(undefined, { style: 'currency', currency: c.currency }).format(
                  Number(c.outstandingMinor) / 100
                )}
              </p>
              <ul>
                {c.attempts.map((a) => (
                  <li key={a.id}>
                    {t(titleCase(a.state))}
                    {a.lastFour && t(' · ending in ') + a.lastFour}
                  </li>
                ))}
              </ul>
              {c.needsRecovery && (
                <>
                  <p>
                    {t('Payment recovery · ')}
                    {t(titleCase(c.recoveryReason ?? 'Declined'))}
                  </p>
                  <button
                    disabled={busy || c.attempts.at(-1)?.state !== 'failed'}
                    onClick={() => void command('retryRecurringCharge', { cycleId: c.id })}
                  >
                    {t('Retry collection')}
                  </button>
                </>
              )}
            </article>
          ))}
          <button className="secondary" onClick={() => void reload().catch((e) => setErr(message(e)))}>
            {t('Refresh collections')}
          </button>
        </>
      )}
    </section>
  );
}
