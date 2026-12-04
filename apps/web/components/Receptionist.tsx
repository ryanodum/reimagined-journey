'use client';
import { ReceptionistRules } from './ReceptionistRules';
import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
import './receptionist.css';
type Usage = {
  used: number;
  allowance: number | null;
  overageMinor: number;
  pauseAtCap: boolean;
  unlimited: boolean;
};
type Config = {
  number: string;
  formId: string | null;
  timezone: string;
  pauseAtCap: boolean;
  fallback: string;
  voice: string;
  ambient: string;
  delaySeconds: number;
  voiceEnabled: boolean;
  smsEnabled: boolean;
  recoveryEnabled: boolean;
  allowCancel: boolean;
  allowReschedule: boolean;
  recordCalls: boolean;
};
type Activity = {
  id: string;
  channel: string;
  remote: string;
  state: string;
  outcome: string | null;
  recognized: boolean;
  requestId: string | null;
  visitId: string | null;
  greeting: string;
  startedAt: string;
  endedAt: string | null;
};
type Timeline = {
  summary: string;
  conversation: Activity;
  turns: { sequence: number; speaker: string; text: string; at: string }[];
  callbacks: { id: string; reason: string; state: string }[];
  transferState: string | null;
  recorded: boolean;
};
const fields = 'id channel remote state outcome recognized requestId visitId greeting startedAt endedAt',
  cf =
    'number formId timezone pauseAtCap fallback voice ambient delaySeconds voiceEnabled smsEnabled recoveryEnabled allowCancel allowReschedule recordCalls',
  defaultConfig: Config = {
    number: '',
    formId: null,
    timezone: 'America/New_York',
    pauseAtCap: true,
    fallback: 'Our team is unavailable. Please call back during office hours.',
    voice: 'marin',
    ambient: 'none',
    delaySeconds: 0,
    voiceEnabled: true,
    smsEnabled: false,
    allowCancel: false,
    allowReschedule: false,
    recordCalls: false,
    recoveryEnabled: false
  };
const date = (d: string) =>
  new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export function Receptionist({ settings = false, id }: { settings?: boolean; id?: string }) {
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [feedback, setFeedback] = useState(''),
    [usage, setUsage] = useState<Usage | null>(null),
    [config, setConfig] = useState<Config>(defaultConfig),
    [rows, setRows] = useState<Activity[]>([]),
    [timeline, setTimeline] = useState<Timeline | null>(null),
    [forms, setForms] = useState<{ id: string; name: string }[]>([]);
  const load = useCallback(async () => {
    if (id) {
      const r = await graph<{ receptionistConversation: Timeline }>(
        `query($id:ID!){receptionistConversation(id:$id){summary conversation{${fields}} turns{sequence speaker text at} callbacks{id reason state} transferState recorded}}`,
        { id }
      );
      setTimeline(r.receptionistConversation);
      return;
    }
    const r = await graph<{
      receptionistUsage: Usage;
      receptionistConfiguration: Config | null;
      receptionistActivity: Activity[];
    }>(
      `{receptionistUsage{used allowance overageMinor unlimited pauseAtCap} receptionistConfiguration{${cf}} receptionistActivity(limit:50){${fields}}}`
    );
    setUsage(r.receptionistUsage);
    setConfig(r.receptionistConfiguration ?? defaultConfig);
    setRows(r.receptionistActivity);
    if (settings) {
      const f = await graph<{ intakeFormCatalog: { id: string; name: string }[] }>(
        '{intakeFormCatalog{id name}}'
      );
      setForms(f.intakeFormCatalog);
    }
  }, [id, settings]);
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, [load]);
  async function action(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    await action(async () => {
      await graph(
        `mutation($input:AgentConfigInput!){configureReceptionistLine(input:$input){number}}`,
        {
          input: config
        }
      );
      setFeedback('Receptionist settings saved.');
      await load();
    });
  }
  return (
    <main className="voice-page">
      <div className="voice-head">
        <div>
          <p className="voice-crumb">Customer communications</p>
          <h1>{id ? 'Conversation' : settings ? 'Receptionist settings' : 'Receptionist'}</h1>
        </div>
        <Link className="voice-link" href={id || settings ? '/receptionist' : '/receptionist/settings'}>
          {id || settings ? 'Back to activity' : 'Settings'}
        </Link>
      </div>
      {!id && (
        <nav className="voice-panel" aria-label="Receptionist tools">
          {[
            ['Knowledge', 'knowledge'],
            ['Voice', 'voice'],
            ['Forwarding', 'forwarding'],
            ['Text conversations', 'conversations']
          ].map(([label, path]) => (
            <Link key={path} style={{ marginRight: 20 }} href={'/receptionist/' + path}>
              {label}
            </Link>
          ))}
        </nav>
      )}
      {error && <Alert>{error}</Alert>}
      {feedback && <p role="status">{feedback}</p>}
      {settings && !usage && !error ? (
        <p>Loading settings…</p>
      ) : settings ? (
        <><form className="voice-panel voice-settings" onSubmit={save}>
          <h2>Telephone and booking</h2>
          <label>
            Dedicated number
            <input
              type="tel"
              required
              value={config.number}
              placeholder="+1 617 555 0112"
              onChange={(e) => setConfig({ ...config, number: e.target.value.replace(/[\s()-]/g, '') })}
            />
          </label>
          <label>
            Booking form
            <select
              value={config.formId ?? ''}
              onChange={(e) => setConfig({ ...config, formId: e.target.value || null })}
            >
              <option value="">Select a form</option>
              {forms.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Timezone
            <input
              required
              value={config.timezone}
              onChange={(e) => setConfig({ ...config, timezone: e.target.value })}
            />
          </label>
          <label>
            Voice
            <select
              value={config.voice}
              onChange={(e) => setConfig({ ...config, voice: e.target.value })}
            >
              {[
                'marin',
                'cedar',
                'alloy',
                'ash',
                'ballad',
                'coral',
                'echo',
                'sage',
                'shimmer',
                'verse'
              ].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          <label className="voice-wide">
            Fallback greeting
            <textarea
              required
              value={config.fallback}
              onChange={(e) => setConfig({ ...config, fallback: e.target.value })}
            />
          </label>
          {(
            [
              ['voiceEnabled', 'Answer calls'],
              ['smsEnabled', 'Answer text messages'],
              ['recoveryEnabled', 'Send consented missed-call texts'],
              ['allowCancel', 'Allow verified callers to cancel visits'],
              ['allowReschedule', 'Allow verified callers to reschedule visits'],
              ['recordCalls', 'Offer recording with keypad consent'],
              ['pauseAtCap', 'Pause at the included allowance']
            ] as const
          ).map(([key, label]) => (
            <label className="voice-check" key={key}>
              <input
                type="checkbox"
                checked={config[key]}
                onChange={(e) => setConfig({ ...config, [key]: e.target.checked })}
              />
              {label}
            </label>
          ))}
          <div className="voice-wide">
            <button className="voice-btn" disabled={busy}>
              Save settings
            </button>
          </div>
        </form><ReceptionistRules /></>
      ) : id ? (
        timeline && (
          <section className="voice-panel">
            <div className="voice-head">
              <div>
                <h2>{timeline.conversation.remote}</h2>
                <p>
                  {date(timeline.conversation.startedAt)} · {timeline.conversation.channel} ·{' '}
                  {timeline.conversation.state}
                </p>
              </div>
              {timeline.conversation.requestId && (
                <Link href={'/requests/' + timeline.conversation.requestId}>View request</Link>
              )}
            </div>
            {timeline.callbacks.map((c) => (
              <p className="voice-callback" key={c.id}>
                <strong>Callback · {c.state}</strong>
                <br />
                {c.reason}
              </p>
            ))}
            {timeline.recorded && (
              <audio
                controls
                preload="none"
                aria-label="Consented recording"
                src={'/api/staff/receptionist/' + id + '/recording'}
              />
            )}
            <h2>Conversation summary</h2><p>{timeline.summary}</p>
            <h2>Transcript</h2>
            <ol className="voice-turns">
              {timeline.turns.map((r) => (
                <li key={r.sequence}>
                  <strong>{r.speaker}</strong>
                  <span>{r.text}</span>
                </li>
              ))}
            </ol>
          </section>
        )
      ) : (
        <>
          <div className="voice-metrics">
            <div>
              <span>Conversations this cycle</span>
              <strong>{usage?.used ?? '—'}</strong>
            </div>
            <div>
              <span>Included conversations</span>
              <strong>{usage?.unlimited ? 'Unlimited' : (usage?.allowance ?? '—')}</strong>
            </div>
            <div>
              <span>Overage this cycle</span>
              <strong>
                {usage
                  ? (usage.overageMinor / 100).toLocaleString('en-US', {
                      style: 'currency',
                      currency: 'USD'
                    })
                  : '—'}
              </strong>
            </div>
          </div>
          <section className="voice-panel">
            <div className="voice-head">
              <h2>Recent conversations</h2>
              <div className="voice-actions">
                <button className="voice-link" disabled={busy} onClick={() => action(load)}>
                  Refresh
                </button>
                <button
                  className="voice-btn"
                  disabled={busy || !config.number}
                  onClick={() =>
                    action(async () => {
                      await graph('mutation{testReceptionist}');
                      setFeedback('Test call completed.');
                      await load();
                    })
                  }
                >
                  Test local call
                </button>
              </div>
            </div>
            {usage && !config.number && <p><Link href="/receptionist/settings">Add a dedicated number in Settings</Link> to test a local call.</p>}
            {rows.length ? (
              <ul className="voice-list">
                {rows.map((r) => (
                  <li key={r.id}>
                    <Link href={'/receptionist/activity/' + r.id}>
                      <span>
                        <strong>{r.remote}</strong>
                        <small>{date(r.startedAt)}</small>
                      </span>
                      <span>
                        {r.outcome?.replaceAll('_', ' ') ?? r.state} · {r.channel}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p>No conversations recorded.</p>
            )}
          </section>
        </>
      )}
    </main>
  );
}
