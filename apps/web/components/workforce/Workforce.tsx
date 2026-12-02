'use client';
import { useWebLocale } from '../WebLocale';
import '../operations.css';
import { useCallback, useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import TimePanel from './TimePanel';
import PayrollPanel from './PayrollPanel';
import CostPanel from './CostPanel';
import type { Home, Action } from './model';
import './workforce.css';

export default function Workforce() {
  const { t } = useWebLocale();
  const [home, setHome] = useState<Home>(),
    [tab, setTab] = useState('Time'),
    [error, setError] = useState(''),
    [feedback, setFeedback] = useState(''),
    [busy, setBusy] = useState(false),
    [revision, setRevision] = useState(0);
  const refresh = useCallback(
    async () => setHome((await graph<{ workforceHome: Home }>('{workforceHome}')).workforceHome),
    []
  );
  useEffect(() => {
    refresh().catch((e) => setError(message(e)));
  }, [refresh]);
  const action: Action = async (work, success) => {
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      await work();
      await refresh();
      setRevision((n) => n + 1);
      setFeedback(success);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="wf-page">
      <header>
        <h1>{t('Team & time')}</h1>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{feedback}</Feedback>
      {!home && !error ? <p role="status">{t('Loading workforce…')}</p> : null}
      {home && (
        <>
          <nav className="wf-tabs" aria-label={t('Workforce sections')}>
            {[
              'Time',
              ...(home.canPrepare ? ['Payroll'] : []),
              ...(home.canCost || home.canExpense ? ['Job costs'] : [])
            ].map((n) => (
              <button key={n} onClick={() => setTab(n)} aria-current={tab === n ? 'page' : undefined}>
                {t(n)}
              </button>
            ))}
          </nav>
          {home.reminders.map((r) => (
            <p role="status" key={r.id}>
              {r.subject} · {r.body}
            </p>
          ))}
          <fieldset className="wf-body" disabled={busy}>
            {tab === 'Time' ? (
              <TimePanel
                home={home}
                action={action}
                revision={revision}
                onPayroll={home.canPrepare ? () => setTab('Payroll') : undefined}
              />
            ) : tab === 'Payroll' ? (
              <PayrollPanel home={home} action={action} revision={revision} />
            ) : (
              <CostPanel home={home} action={action} revision={revision} />
            )}
          </fieldset>
        </>
      )}
    </section>
  );
}
