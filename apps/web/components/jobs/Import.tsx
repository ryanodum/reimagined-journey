'use client';
import { useWebLocale } from '../WebLocale';
import Link from 'next/link';
import { useState } from 'react';
import { Alert, Feedback } from '../ui';
import { message } from '../../lib/staff';
import './jobs.css';
export function JobImport() {
  const { t } = useWebLocale();
  const [file, setFile] = useState<File | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [requestId, setRequestId] = useState('');
  return (
    <section className="jobs">
      <Link href="/jobs">{t('← Jobs')}</Link>
      <header className="pagehead">
        <h1>{t('Import jobs')}</h1>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      <form
        className="job-card job-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!file) return;
          setBusy(true);
          setNotice('');
          setError('');
          try {
            const response = await fetch('/jobs/import/file', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'text/csv;charset=utf-8', 'idempotency-key': requestId },
              body: file
            });
            const r = await response.json();
            if (!response.ok) throw new Error(r.error ?? 'Import failed.');
            setNotice(r.count + (r.count === 1 ? ' job imported.' : ' jobs imported.'));
            setFile(null);
          } catch (ex) {
            setError(message(ex));
          } finally {
            setBusy(false);
          }
        }}
      >
        <p>
          {t(
            'Import up to 1,000 jobs per CSV. Include title and kind, plus existing clientId and propertyId or clientName, addressLine, city and countryCode. Use one_off, recurring or as_needed for kind. Each row is checked before the import commits.'
          )}
        </p>
        <a
          download="jobs-template.csv"
          href={
            'data:text/csv;charset=utf-8,' +
            encodeURIComponent(
              'title,kind,clientName,addressLine,city,countryCode,startsOn,frequency,durationMinutes,scheduleThrough\nSpring service,recurring,Example Customer,123 Lake Road,Albany,US,2028-04-03,WEEKLY,60,2028-05-01\n'
            )
          }
        >
          {t('Download CSV template')}
        </a>
        <label>
          {t('Jobs CSV')}
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              setRequestId(crypto.randomUUID());
            }}
          />
        </label>
        <button className="primary" disabled={busy || !file}>
          {t('Import file')}
        </button>
      </form>
    </section>
  );
}
