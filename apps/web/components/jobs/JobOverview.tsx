import { useStaffRead } from '../../lib/use-staff-read';
import { BillingPager, useBillingPage, type BillingInvoice } from '../billing/billing-pages';
import Link from 'next/link';
import { useWebLocale } from '../WebLocale';
import { titleCase } from '../../lib/staff';
import { money } from '../quotes/model';
import { localDate, type Job } from './model';

export default function JobOverview({ job }: { job: Job }) {
  const { t, locale } = useWebLocale();
  const invoices = useBillingPage<BillingInvoice>('invoices', { jobId: job.id }, job.version, job.canPrice);
  const team=useStaffRead<{id:string;name:string}[]>('{result:jobTeamChoices{id name}}',{},job.version);
  const path = '/jobs/' + job.id;
  const done = job.visits.filter((v) => v.state === 'completed').length;
  const visits = [...job.visits].sort(
    (a, b) => (a.day ?? 'z').localeCompare(b.day ?? 'z') || (a.startsAt ?? '').localeCompare(b.startsAt ?? '')
  );
  const phases = [
    ...(job.requestId ? [{ name: 'Request', value: 'Received' }] : []),
    ...(job.quoteId ? [{ name: 'Quote', value: 'Converted' }] : []),
    { name: 'Job', value: t(titleCase(job.status)) },
    { name: 'Visits', value: done + ' / ' + visits.length + ' ' + t('completed') },
    { name: 'Billing schedule', value: job.billing ? t(titleCase(job.billing.mode)) : t('Not configured') }
  ];
  return (
    <div className="job-overview">
      <ol className="job-phases" aria-label={t('Job progress')}>
        {phases.map((p) => (
          <li key={p.name}>
            <i aria-hidden="true" />
            <span>
              <strong>{t(p.name)}</strong>
              <small>{t(p.value)}</small>
            </span>
          </li>
        ))}
      </ol>
      <div className="job-layout">
        <div>
          <section className="job-card job-visit-summary">
            <header>
              <h2>{t('Visits')}</h2>
              <Link href={path + '/visits'}>
                {t('View all')} ({visits.length})
              </Link>
            </header>
            {visits.length ? (
              <ul>
                {visits.slice(0, 5).map((v) => (
                  <li key={v.id}>
                    <strong>{localDate(v.day)}</strong>
                    <small>
                      {v.startsAt
                        ? new Intl.DateTimeFormat(locale, { timeZone: v.tzid, timeStyle: 'short' }).format(
                            new Date(v.startsAt)
                          )
                        : v.day
                          ? t('Anytime')
                          : t('Unscheduled')}
                    </small>
                    <span className="ops-pill" data-tone={v.state === 'completed' ? 'done' : 'neutral'}>
                      {t(titleCase(v.state))}
                    </span>
                    <small>
                      {v.durationMinutes} {t('min')} · {v.memberIds.map(id=>team?.data?.find(m=>m.id===id)?.name ?? id).join(', ') || t('Unassigned')}
                    </small>
                  </li>
                ))}
              </ul>
            ) : (
              <p>{t('No visits scheduled.')}</p>
            )}
          </section>
          <section className="job-card job-service-summary">
            <header>
              <h2>{t('Services')}</h2>
              <Link href={path + '/billing'}>{t('Billing schedule')}</Link>
            </header>
            {job.lines.length ? (
              <table>
                <thead>
                  <tr>
                    <th>{t('Item')}</th>
                    <th>{t('Quantity')}</th>
                    {job.canPrice && <th>{t('Unit price')}</th>}
                  </tr>
                </thead>
                <tbody>
                  {job.lines.map((l) => (
                    <tr key={l.id}>
                      <td>{l.description}</td>
                      <td>{l.quantity}</td>
                      {job.canPrice && (
                        <td>{l.unitPriceMinor === null ? '—' : money(l.unitPriceMinor, job.currency)}</td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p>{t('No line items.')}</p>
            )}
          </section>
        </div>
        <aside>
          <section className="job-card">
            <h2>{t('Client and property')}</h2>
            <Link href={'/clients/' + job.clientId}>{job.clientName}</Link>
            <p>{job.address}</p>
          </section>
          {job.canPrice && <section className="job-card"><h2>{t('Invoices')}</h2>
            {invoices.error && <p role="alert">{invoices.error}</p>}
            {invoices.data?.items.length === 0 && <p>{t('No invoices yet.')}</p>}
            <ul>{invoices.data?.items.map(i => <li key={i.id}><Link href={'/billing?invoice=' + i.id}>
              {i.number}</Link> · {money(i.totalMinor, i.currency)} · {t(titleCase(i.state))}</li>)}</ul>
            <BillingPager page={invoices} label={t('Invoices')} />
          </section>}
          {job.instructions && (
            <section className="job-card job-crew-note">
              <h2>{t('Notes for the crew')}</h2>
              <p>{job.instructions}</p>
            </section>
          )}
          <section className="job-card job-links">
            <h2>{t('Related work')}</h2>
            {job.quoteId && <Link href={'/quotes/' + job.quoteId}>{t('Source quote')}</Link>}
            <Link href={path + '/materials'}>{t('Job materials')}</Link>
            <Link href={path + '/photos'}>{t('Project photos')}</Link>
            <Link href={path + '/agreements'}>{t('Service agreements')}</Link>
            <Link href={path + '/change-orders'}>{t('Change orders')}</Link>
            {job.canEdit && (
              <Link href={`/settings/taxes?kind=job&id=${job.id}&version=${job.version}`}>
                {t('Job tax')}
              </Link>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
