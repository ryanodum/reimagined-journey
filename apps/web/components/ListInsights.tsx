'use client';
import { useState } from 'react';
import { graph, message } from '../lib/staff';
import { useWorkspace } from './WorkspaceContext';
import { useWebLocale } from './WebLocale';
import { Alert } from './ui';
type Scope = { kind: 'clients' | 'jobs' | 'quotes'; ids: string[] };
export default function ListInsights({ kind, ids }: Scope) {
  const { role } = useWorkspace();
  if (!['owner', 'admin'].includes(role) || !ids.length) return null;
  const latest = ids.slice(-40);
  return (
    <ScopedInsights key={kind + ':' + latest.join(',')} kind={kind} ids={latest} limited={ids.length > 40} />
  );
}
function ScopedInsights({ kind, ids, limited }: Scope & { limited: boolean }) {
  const { t } = useWebLocale(),
    [busy, setBusy] = useState(false),
    [answer, setAnswer] = useState(''),
    [error, setError] = useState('');
  async function run() {
    setBusy(true);
    setError('');
    setAnswer('');
    try {
      const response = await graph<{ contextualBusinessInsights: { text: string } }>(
        'query($i:AssistantQuestion!){contextualBusinessInsights(input:$i)}',
        {
          i: { kind, visibleIds: ids, prompt: t('Summarize the selected records and suggest a next action.') }
        }
      );
      setAnswer(response.contextualBusinessInsights.text);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label={t('List insights')}>
      <button type="button" className="secondary" disabled={busy} onClick={() => void run()}>
        {t(limited ? 'Analyze latest 40 loaded records' : 'Analyze visible records')}
      </button>
      {answer && (
        <div className="panel">
          <h2>{t('List insights')}</h2>
          <p style={{ whiteSpace: 'pre-line' }}>{answer}</p>
        </div>
      )}
      <Alert>{error}</Alert>
    </section>
  );
}
