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
    [report, setReport] = useState(''),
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
      {report && (
        <a download="job-errors.csv" href={'data:text/csv;charset=utf-8,' + encodeURIComponent(report)}>
          {t('Download error report')}
        </a>
      )}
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
            setReport(r.errorReportCsv || '');
            if (!response.ok) throw new Error(r.error ?? t('Import failed.'));
            setNotice(r.count + (r.count === 1 ? t(' job imported.') : t(' jobs imported.')));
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
            'Import up to 5,000 jobs. Jobber CSV, Housecall Pro CSV and Excel / Spreadsheet CSV are detected automatically. For completed work, include the completion date.'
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
              setReport('');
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
