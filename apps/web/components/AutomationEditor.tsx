'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import { Alert, Feedback } from './ui';
import './workforce/workforce.css';
const transitions = {
  job: ['active', 'action_required', 'requires_invoicing', 'closed', 'archived'],
  visit: ['scheduled', 'completed'],
  payment: ['received'],
  membership: ['active', 'past_due', 'paused', 'expired', 'canceled'],
  quote: ['draft', 'awaiting_response', 'changes_requested', 'approved', 'converted', 'archived'],
  invoice: ['draft', 'issued', 'paid', 'written_off', 'void', 'reverted']
};
type Condition = { field: string; comparison: string; operand: string };
type Action = {
  action: string;
  tag?: string;
  subject?: string;
  body?: string;
  payload?: { title?: string; dueOffsetDays?: number; systemKey?: string; stageId?: string; body?: string };
};
type Rule = {
  stableKey: string;
  version: number;
  name: string;
  objectKind: keyof typeof transitions;
  trigger: string;
  days: number;
  localHour: number | null;
  enabled: boolean;
  conditions: Condition[];
  actions: Action[];
};
type Dashboard = {
  rules: Rule[];
  runs: {
    stableKey: string;
    name: string;
    version: number;
    state: string;
    dueAt: string;
    outcome: string;
    actionsApplied: number;
  }[];
};
function emptyRule(): Rule {
  return {
    stableKey: crypto.randomUUID(),
    version: 0,
    name: '',
    objectKind: 'quote',
    trigger: 'awaiting_response',
    days: 0,
    localHour: null,
    enabled: true,
    conditions: [],
    actions: [{ action: 'add_tag', tag: '' }]
  };
}
export default function AutomationEditor({ initialKey }: { initialKey?: string }) {
  const [home, setHome] = useState<Dashboard>(),
    [rule, setRule] = useState<Rule>(),
    [error, setError] = useState(''),
    [ok, setOk] = useState(''),
    [busy, setBusy] = useState(false);
  const load = useCallback(async (key?: string) => {
    const h = (await graph<{ automationWorkspace: Dashboard }>('{automationWorkspace}')).automationWorkspace;
    setHome(h);
    if (key && key !== 'new') {
      const r = h.rules.find((r) => r.stableKey === key);
      if (!r) throw Error('Automation not found.');
      setRule(r);
    } else setRule(emptyRule());
  }, []);
  useEffect(() => {
    load(initialKey).catch((e) => setError(message(e)));
  }, [load, initialKey]);
  function patch(f: Partial<Rule>) {
    if (rule) {
      setRule({ ...rule, ...f });
      setOk('');
    }
  }
  function condition(i: number, c: Partial<Condition>) {
    patch({ conditions: rule!.conditions.map((v, j) => (j === i ? { ...v, ...c } : v)) });
  }
  function action(i: number, a: Action) {
    patch({ actions: rule!.actions.map((v, j) => (j === i ? a : v)) });
  }
  async function save() {
    if (!rule) return;
    setBusy(true);
    setError('');
    setOk('');
    try {
      const { version, ...rest } = rule;
      const input = {
        stableKey: rest.stableKey,
        name: rest.name,
        expectedVersion: version,
        objectKind: rest.objectKind,
        trigger: rest.trigger,
        days: rest.days,
        localHour: rest.localHour,
        conditions: rest.conditions,
        actions: rest.actions,
        enabled: rest.enabled
      };
      await graph('mutation($i:AutomationRule!){publishAutomation(input:$i){id version}}', { i: input });
      await load(rule.stableKey);
      history.replaceState(null, '', '/automations/' + rule.stableKey);
      setOk('Revision saved.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="wf-page">
      <header>
        <h1>Automations</h1>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{ok}</Feedback>
      {home && rule && (
        <>
          <nav aria-label="Saved automations" className="wf-tabs">
            <Link href="/automations/new">New automation</Link>
            {home.rules.map((r) => (
              <Link key={r.stableKey} href={'/automations/' + r.stableKey}>
                {r.name}
              </Link>
            ))}
          </nav>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <fieldset disabled={busy} className="wf-body">
              <section className="wf-card">
                <h2>{rule.version ? 'Edit automation' : 'Create automation'}</h2>
                <label>
                  Name
                  <input
                    required
                    maxLength={160}
                    value={rule.name}
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                </label>
                <label>
                  Document
                  <select aria-label="Document"
                    value={rule.objectKind}
                    onChange={(e) => {
                      const kind = e.target.value as Rule['objectKind'];
                      patch({
                        objectKind: kind,
                        trigger: transitions[kind][0],
                        actions: rule.actions.filter((a) => a.action !== 'archive_quote' || kind === 'quote')
                      });
                    }}
                  >
                    <option value="quote">Quote</option>
                    {['invoice','job','visit','payment','membership'].map(kind=><option key={kind} value={kind}>{titleCase(kind)}</option>)}
                  </select>
                </label>
                <label>
                  When status changes to
                  <select aria-label="When status changes to" value={rule.trigger} onChange={(e) => patch({ trigger: e.target.value })}>
                    {transitions[rule.objectKind].map((v) => (
                      <option key={v} value={v}>
                        {titleCase(v)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Days after event
                  <input
                    type="number"
                    min="0"
                    max="90"
                    required
                    value={rule.days}
                    onChange={(e) => patch({ days: Number(e.target.value) })}
                  />
                </label>
                <label>
                  Account local time
                  <select aria-label="Account local time"
                    value={rule.localHour ?? ''}
                    onChange={(e) => patch({ localHour: e.target.value ? Number(e.target.value) : null })}
                  >
                    <option value="">Event time</option>
                    <option value="8">8 AM</option>
                    <option value="19">7 PM</option>
                  </select>
                </label>
              </section>
              <section className="wf-card">
                <h2>All conditions must match</h2>
                {rule.conditions.map((c, i) => (
                  <fieldset key={i}>
                    <legend>Condition {i + 1}</legend>
                    <label>
                      Field
                      <select aria-label="Field" value={c.field} onChange={(e) => condition(i, { field: e.target.value,comparison:'equals' })}>
                        {['status', 'client_tag', 'line_item','value_minor'].map((v) => (
                          <option key={v} value={v}>
                            {titleCase(v)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Comparison
                      <select aria-label="Comparison"
                        value={c.comparison}
                        onChange={(e) => condition(i, { comparison: e.target.value })}
                      >
                        {(c.field==='value_minor'?['equals','gte','lte','gt','lt']:['equals', 'includes', 'excludes']).map((v) => (
                          <option key={v} value={v}>
                            {titleCase(v)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Value
                      <input
                        required
                        value={c.operand}
                        onChange={(e) => condition(i, { operand: e.target.value })}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => patch({ conditions: rule.conditions.filter((_, j) => j !== i) })}
                    >
                      Remove condition
                    </button>
                  </fieldset>
                ))}
                <button
                  type="button"
                  disabled={rule.conditions.length === 6}
                  onClick={() =>
                    patch({
                      conditions: [...rule.conditions, { field: 'status', comparison: 'equals', operand: '' }]
                    })
                  }
                >
                  Add condition
                </button>
              </section>
              <section className="wf-card">
                <h2>Actions in order</h2>
                {rule.actions.map((a, i) => (
                  <fieldset key={i}>
                    <legend>Action {i + 1}</legend>
                    <label>
                      Action type
                      <select aria-label="Action type" value={a.action} onChange={(e) => action(i, { action: e.target.value })}>
                        {['send_sms','remove_tag','create_task','update_stage','archive_stale'].map(value=><option value={value} key={value}>{titleCase(value)}</option>)}
                        <option value="add_tag">Add client tag</option>
                        <option value="send_notice">Send notice on original channel</option>
                        {rule.objectKind === 'quote' && <option value="archive_quote">Archive quote</option>}
                      </select>
                    </label>
                    {a.action === 'send_sms' && (
                      <label>
                        SMS message
                        <textarea
                          required
                          value={a.payload?.body ?? ''}
                          onChange={(e) => action(i, { ...a, payload: { body: e.target.value } })}
                        />
                      </label>
                    )}
                    {a.action === 'create_task' && (
                      <>
                        <label>
                          Task title
                          <input
                            required
                            value={a.payload?.title ?? ''}
                            onChange={(e) => action(i, { ...a, payload: { ...a.payload, title: e.target.value } })}
                          />
                        </label>
                        <label>
                          Days until due
                          <input
                            type="number"
                            min="0"
                            max="365"
                            value={a.payload?.dueOffsetDays ?? 0}
                            onChange={(e) =>
                              action(i, { ...a, payload: { ...a.payload, dueOffsetDays: Number(e.target.value) } })
                            }
                          />
                        </label>
                      </>
                    )}
                    {a.action === 'update_stage' && (
                      <label>
                        Pipeline stage key
                        <input
                          required
                          value={a.payload?.systemKey ?? ''}
                          onChange={(e) => action(i, { ...a, payload: { systemKey: e.target.value } })}
                        />
                      </label>
                    )}
                    {['add_tag', 'remove_tag'].includes(a.action) && (
                      <label>
                        Tag name
                        <input
                          required
                          value={a.tag ?? ''}
                          onChange={(e) => action(i, { ...a, tag: e.target.value })}
                        />
                      </label>
                    )}
                    {a.action === 'send_notice' && (
                      <>
                        <label>
                          Subject
                          <input
                            required
                            maxLength={160}
                            value={a.subject ?? ''}
                            onChange={(e) => action(i, { ...a, subject: e.target.value })}
                          />
                        </label>
                        <label>
                          Message
                          <textarea
                            required
                            maxLength={1600}
                            value={a.body ?? ''}
                            onChange={(e) => action(i, { ...a, body: e.target.value })}
                          />
                        </label>
                        <small>
                          Available variables include {'{{client}}, {{document}} and {{business}}.'}
                        </small>
                      </>
                    )}
                    <button
                      type="button"
                      disabled={i === 0}
                      onClick={() => {
                        const actions = rule.actions.slice();
                        [actions[i - 1], actions[i]] = [actions[i], actions[i - 1]];
                        patch({ actions });
                      }}
                    >
                      Move up
                    </button>
                    <button
                      type="button"
                      onClick={() => patch({ actions: rule.actions.filter((_, j) => j !== i) })}
                    >
                      Remove action
                    </button>
                  </fieldset>
                ))}
                <button
                  type="button"
                  onClick={() => patch({ actions: rule.actions.concat({ action: 'add_tag' }) })}
                >
                  Add action
                </button>
              </section>
              <label>
                <input
                  type="checkbox"
                  checked={rule.enabled}
                  onChange={(e) => patch({ enabled: e.target.checked })}
                />
                Enabled for new document changes
              </label>
              <button type="submit" disabled={!rule.actions.length}>
                Save revision
              </button>
            </fieldset>
          </form>
          <section className="wf-card">
            <h2>Recent executions</h2>
            {home.runs.length ? (
              <table>
                <thead>
                  <tr>
                    <th>Automation</th>
                    <th>Due</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {home.runs.map((r, i) => (
                    <tr key={i}>
                      <td>
                        {r.name} (v{r.version})
                      </td>
                      <td>{new Date(r.dueAt).toLocaleString()}</td>
                      <td>
                        {titleCase(r.state)} {r.outcome && titleCase(r.outcome)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p>No matching document changes yet.</p>
            )}
          </section>
        </>
      )}
    </section>
  );
}
