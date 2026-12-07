'use client';
import { major, minor, money } from './quotes/model';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { graph, message } from '../lib/staff';
import { useWorkspace } from './WorkspaceContext';
type Draft = { quoteId: string; status: string; model: string; sources: { kind: string; id: string }[] };
type Config = {
  revision: number;
  autoDraft: boolean;
  thresholdMinor: string | null;
  currency: string;
  requestDays: number | null;
  quoteDays: number | null;
  notifyMembers: string[];
  sentOneOff: number;
  suggestActivation: boolean;
};
type Item = { id: string; name: string };
type Alert = {
  id: string;
  read: boolean;
  quoteId: string;
  number: string;
  requestId: string;
  amount: string;
  threshold: string;
  currency: string;
};
type Execution = {
  id: string;
  operation: string;
  kind: string;
  at: string;
  outcome: string;
  detail: string | null;
};
const fields = 'quoteId status model sources{kind id}';
export function RequestDraftAction({ id }: { id: string }) {
  const [allowed, setAllowed] = useState(false),
    [draft, setDraft] = useState<Draft | null>(null),
    [templates, setTemplates] = useState<Item[]>([]),
    [template, setTemplate] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    command = useRef<{ signature: string; id: string } | null>(null);
  useEffect(() => {
    let live = true;
    setAllowed(false);
    setDraft(null);
    graph<{ requestAiDraftStatus: Draft | null }>(
      'query($id:ID!){requestAiDraftStatus(requestId:$id){' + fields + '}}',
      { id }
    )
      .then((r) => {
        if (live) {
          setAllowed(true);
          setDraft(r.requestAiDraftStatus);
        }
      })
      .catch(() => {});
    graph<{ quoteTemplates: Item[] }>('query{quoteTemplates{id name}}')
      .then((r) => {
        if (live) setTemplates(r.quoteTemplates);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [id]);
  async function compose() {
    setBusy(true);
    setError('');
    try {
      const signature = id + '/' + template;
      if (command.current?.signature !== signature) command.current = { signature, id: crypto.randomUUID() };
      const r = await graph<{ draftQuoteFromRequest: Draft }>(
        'mutation($i:RequestAiDraftInput!){draftQuoteFromRequest(input:$i){' + fields + '}}',
        { i: { commandId: command.current.id, requestId: id, templateId: template || null } }
      );
      setDraft(r.draftQuoteFromRequest);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  if (!allowed) return null;
  return (
    <section className="card">
      <h2>Quote draft</h2>
      {draft ? (
        <>
          <Link href={'/quotes/' + draft.quoteId}>Open quote for review</Link>
          <p>
            {draft.status.replaceAll('_', ' ')} · {draft.sources.length} source{' '}
            {draft.sources.length === 1 ? 'record' : 'records'}
          </p>
        </>
      ) : (
        <>
          <label>
            Quote template{' '}
            <select value={template} onChange={(e) => setTemplate(e.target.value)}>
              <option value="">Match request details and prior work</option>
              {templates.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          </label>{' '}
          <button className="primary" onClick={compose} disabled={busy}>
            {busy ? 'Drafting…' : 'Draft quote for review'}
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
export function RequestAiConsole() {
  const { role } = useWorkspace(),
    admin = role === 'owner' || role === 'admin';
  const [config, setConfig] = useState<Config | null>(null),
    [members, setMembers] = useState<Item[]>([]),
    [alerts, setAlerts] = useState<Alert[]>([]),
    [history, setHistory] = useState<Execution[]>([]),
    [threshold, setThreshold] = useState(''),
    [reqDays, setReqDays] = useState(''),
    [quoteDays, setQuoteDays] = useState(''),
    [enabled, setEnabled] = useState(false),
    [recipients, setRecipients] = useState<string[]>([]),
    [consent, setConsent] = useState(false),
    [busy, setBusy] = useState(false),
    [feedback, setFeedback] = useState(''),
    [error, setError] = useState(''),
    [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    graph<{ myQuoteValueAlerts: Alert[] }>(
      'query{myQuoteValueAlerts{id read quoteId requestId number amount threshold currency}}'
    )
      .then((r) => {
        if (active) setAlerts(r.myQuoteValueAlerts);
      })
      .catch((e) => {
        if (active) setError(message(e));
      });
    if (admin)
      graph<{ requestAiSetup: Config; quoteAiRecipients: Item[]; requestAiWork: Execution[] }>(
        'query{requestAiSetup{revision autoDraft thresholdMinor currency requestDays quoteDays notifyMembers sentOneOff suggestActivation} quoteAiRecipients{id name} requestAiWork{id operation kind at outcome detail}}'
      )
        .then((r) => {
          if (!active) return;
          const v = r.requestAiSetup;
          setConfig(v);
          setMembers(r.quoteAiRecipients);
          setHistory(r.requestAiWork);
          setThreshold(major(v.thresholdMinor, v.currency));
          setReqDays(String(v.requestDays ?? ''));
          setQuoteDays(String(v.quoteDays ?? ''));
          setEnabled(v.autoDraft);
          setRecipients(v.notifyMembers);
          setConsent(false);
        })
        .catch((e) => {
          if (active) setError(message(e));
        });
    return () => {
      active = false;
    };
  }, [admin, refresh]);
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!config) return;
    setBusy(true);
    setError('');
    try {
      await graph('mutation($i:RequestAiSettingsInput!){configureRequestAi(input:$i){revision}}', {
        i: {
          commandId: crypto.randomUUID(),
          expectedRevision: config.revision,
          autoDraft: enabled,
          thresholdMinor: enabled && threshold ? minor(threshold, config.currency) : null,
          notifyMembers: enabled && threshold ? recipients : [],
          requestDays: reqDays ? Number(reqDays) : null,
          quoteDays: quoteDays ? Number(quoteDays) : null,
          approveChanges: consent
        }
      });
      setFeedback('Request automation settings saved.');
      setRefresh((v) => v + 1);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="workspace-page">
      <header className="page-header">
        <h1>Request automation</h1>
        <Link href="/requests">Request inbox</Link>
      </header>
      {error && <p role="alert">{error}</p>}
      {feedback && <p role="status">{feedback}</p>}
      {admin && config && (
        <form className="card" onSubmit={save}>
          <h2>Drafting and cleanup</h2>
          {config.suggestActivation && (
            <p>
              Three or more staff-drafted quotes have been sent. You can enable drafting for new requests.
            </p>
          )}
          <label>
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Draft
            quotes when new requests arrive
          </label>
          {enabled && (
            <fieldset>
              <legend>High-value alerts</legend>
              <label>
                Threshold ({config.currency}){' '}
                <input
                  type="number" min="0" step="any"
                  value={threshold}
                  onChange={(e) => setThreshold(e.target.value)}
                  placeholder="No alert threshold"
                />
              </label>
              {threshold &&
                members.map((v) => (
                  <label key={v.id}>
                    <input
                      type="checkbox"
                      checked={recipients.includes(v.id)}
                      onChange={(e) =>
                        setRecipients((a) =>
                          e.target.checked ? [...a, v.id] : a.filter((id) => id !== v.id)
                        )
                      }
                    />
                    {v.name}
                  </label>
                ))}
            </fieldset>
          )}
          <fieldset>
            <legend>Stale work</legend>
            <p>
              Set an age to archive unconverted requests or unanswered, delivered quotes. Leave the age empty
              to disable that rule.
            </p>
            <label>
              Request age in days{' '}
              <input
                type="number"
                min={1}
                max={730}
                value={reqDays}
                onChange={(e) => setReqDays(e.target.value)}
              />
            </label>
            <label>
              Quote age in days{' '}
              <input
                type="number"
                min={1}
                max={730}
                value={quoteDays}
                onChange={(e) => setQuoteDays(e.target.value)}
              />
            </label>
          </fieldset>
          <label>
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />I
            approve the selected drafting, notification and archive rules.
          </label>
          <button className="primary" disabled={!consent || busy}>
            Save request automation
          </button>
        </form>
      )}
      <section className="card">
        <h2>My high-value quote alerts</h2>
        {!alerts.length ? (
          <p>No quote alerts.</p>
        ) : (
          alerts.map((a) => (
            <p key={a.id}>
              <Link href={'/quotes/' + a.quoteId}>{a.number}</Link> · {money(a.amount, a.currency)}
              {!a.read && (
                <>
                  {' '}
                  <button
                    onClick={async () => {
                      try {
                        await graph('mutation($id:ID!){markQuoteValueAlertRead(id:$id){id}}', { id: a.id });
                        setRefresh((v) => v + 1);
                      } catch (e) {
                        setError(message(e));
                      }
                    }}
                  >
                    Mark read
                  </button>
                </>
              )}
            </p>
          ))
        )}
      </section>
      {admin && history.length > 0 && (
        <section className="card">
          <h2>Recent automation activity</h2>
          <table>
            <thead>
              <tr>
                <th>Action</th>
                <th>Record</th>
                <th>Outcome</th>
                <th>Time</th>
              </tr>
            </thead>
            <tbody>
              {history.map((r) => (
                <tr key={r.operation + r.id + r.at}>
                  <td>{r.operation}</td>
                  <td>
                    <Link href={'/' + r.kind + 's/' + r.id}>Open {r.kind}</Link>
                  </td>
                  <td>
                    {r.outcome}
                    {r.detail ? ' · ' + r.detail : ''}
                  </td>
                  <td>{new Date(r.at).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </main>
  );
}
