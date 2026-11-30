'use client';
import { useState, useEffect } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
type Deleted = { recordId: string; actorId: string; kind: string; label: string; at: string };
export function DeletionRegister() {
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
      <h1>Deletion history</h1>
      <Alert>{error}</Alert>
      {rows?.length === 0 && <p>No deleted records.</p>}
      {!!rows?.length && (
        <div className="ab-card" style={{ overflowX: 'auto' }}>
          <table>
            <thead>
              <tr>
                <th>Record</th>
                <th>Type</th>
                <th>Deleted by</th>
                <th>Time</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.recordId + '-' + r.at}>
                  <td>{r.label}</td>
                  <td>{r.kind}</td>
                  <td>{r.actorId}</td>
                  <td>{new Date(r.at).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
