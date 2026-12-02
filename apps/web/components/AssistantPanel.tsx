'use client';
import { useState } from 'react';
import { graph, message } from '../lib/staff';
import { useWorkspace } from './WorkspaceContext';
import { Alert } from './ui';
export function AssistantPanel() {
  const { role } = useWorkspace(),
    admin = role === 'admin' || role === 'owner';
  const [mode, choose] = useState(admin ? 'Business assistant' : 'Product support'),
    [kind, select] = useState('clients'),
    [search, filter] = useState(''),
    [prompt, ask] = useState('');
  const [history, setHistory] = useState<{ prompt: string; text: string }[]>([]),
    [session, setSession] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!prompt.trim()) return;
    setError('');
    setBusy(true);
    try {
      const op =
        mode === 'Product support'
          ? 'askProductSupport'
          : mode === 'List insights'
            ? 'contextualBusinessInsights'
            : mode === 'Business coaching'
            ? 'requestBusinessCoaching'
            : 'askBusinessAssistant';
      const answer = await graph<Record<string, { sessionId: string; text: string }>>(
        (mode === 'List insights'?'query':'mutation')+'($i:AssistantQuestion!){' + op + '(input:$i)}',
        { i: { prompt, sessionId: session, ...(['Business assistant','List insights'].includes(mode) ? { kind, search } : {}) } },
      );
      setSession(answer[op].sessionId);
      setHistory((h) => [...h, { prompt, text: answer[op].text }]);
      ask('');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="ab">
      <h1>Assistant</h1>
      <label>
        Workspace
        <select
          aria-label="Workspace"
          value={mode}
          onChange={(e) => {
            choose(e.target.value);
            if(e.target.value !== 'Business assistant' && kind==='employees') select('clients');
            setHistory([]);
            setSession(null);
            setError('');
          }}
        >
          {admin && (
            <>
              <option>Business assistant</option>
              <option>Business coaching</option>
              <option>List insights</option>
            </>
          )}
          <option>Product support</option>
        </select>
      </label>
      <div className="ab-card">
        <h2>{mode}</h2>
        {history.map((item, n) => (
          <div key={n}>
            <p>
              <b>{item.prompt}</b>
            </p>
             {mode==='Business coaching'? <label>Editable coaching response<textarea rows={5} value={item.text} onChange={e=>setHistory(previous=>previous.map((response,i)=>i===n?{...response,text:e.target.value}:response))}/></label> : <p style={{ whiteSpace: 'pre-line' }}>{item.text}</p>}
          </div>
        ))}
        <Alert>{error}</Alert>
        <form onSubmit={submit}>
          {['Business assistant','List insights'].includes(mode) && (
            <div className="ab-row">
              <label>
                Records
                <select aria-label="Records" value={kind} onChange={(e) => select(e.target.value)}>
                  {['clients', 'properties', 'requests', 'quotes', 'jobs', 'invoices', ...(mode === 'Business assistant' ? ['employees'] : [])].map((s) => (
                    <option value={s} key={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Filter records
                <input value={search} onChange={(e) => filter(e.target.value)} />
              </label>
            </div>
          )}
          <label>
            Question
            <textarea required maxLength={8000} value={prompt} onChange={(e) => ask(e.target.value)} />
          </label>
          <button className="primary" disabled={busy || !prompt.trim()}>
            Send question
          </button>
        </form>
      </div>
    </section>
  );
}
