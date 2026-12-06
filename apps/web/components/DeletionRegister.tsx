'use client';
import { useState, useEffect } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
import { useWebLocale } from './WebLocale';

const actorLabels = {
  member: 'Team member',
  worker: 'System automation',
  support: 'Support specialist',
  portal: 'Client Hub user',
  application: 'Connected application',
};
type Deleted = {
  recordId: string;
  actorId: string | null;
  actorName: string | null;
  actorType: keyof typeof actorLabels;
  kind: string;
  label: string;
  at: string;
};
export function DeletionRegister() {
  const { t, locale, systemValue } = useWebLocale();
  const [rows, setRows] = useState<Deleted[] | null>(null),
    [error, report] = useState('');
  useEffect(() => {
    let active = true;
    graph<{ deletedRecords: Deleted[] }>('{deletedRecords}')
      .then((v) => {
        if (active) setRows(v.deletedRecords);
      })
      .catch((e) => {
        if (active) report(message(e));
      });
    return () => {
      active = false;
    };
  }, []);
  return (
    <section className="ab">
      <h1>{t('Deletion history')}</h1>
      <Alert>{error}</Alert>
      {rows?.length === 0 && <p>{t('No deleted records.')}</p>}
      {!!rows?.length && (
        <div className="ab-card" style={{ overflowX: 'auto' }}>
          <table>
            <thead>
              <tr>
                <th>{t('Record')}</th>
                <th>{t('Type')}</th>
                <th>{t('Deleted by')}</th>
                <th>{t('Time')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.recordId + '-' + r.at}>
                  <td>{r.label}</td>
                  <td>{systemValue(r.kind)}</td>
                  <td title={r.actorId ?? undefined}>
                    {r.actorName?.trim() || t(actorLabels[r.actorType] ?? 'Unknown actor')}
                  </td>
                  <td>{new Date(r.at).toLocaleString(locale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
