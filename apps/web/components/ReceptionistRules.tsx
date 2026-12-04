'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
export function ReceptionistRules() {
  const [word, keyword] = useState(''),
    [action, setAction] = useState('alert_staff'),
    [member, setMember] = useState(''),
    [dest, setDest] = useState(''),
    [q, search] = useState('');
  const [members, setMembers] = useState<{ id: string; name: string; canText: boolean }[]>([]),
    [rules, setRules] = useState<
      { keyword: string; action: string; destination?: string; memberId?: string }[]
    >([]),
    [error, report] = useState('');
  async function load() {
    const r = await graph<{ receptionistRules: typeof rules; receptionistAlertMembers: typeof members }>(
      'query($s:String){receptionistRules{keyword action memberId destination} receptionistAlertMembers(search:$s){id name canText}}',
      { s: q }
    );
    setMembers(r.receptionistAlertMembers);
    setRules(r.receptionistRules);
  }
  useEffect(() => {
    void load().catch((e) => report(message(e)));
  }, []);
  return (
    <form
      className="voice-panel voice-settings"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          await graph('mutation($i:AgentRuleInput!){setReceptionistRule(input:$i)}', {
            i: {
              keyword: word,
              action,
              memberId: action === 'transfer_call' ? null : member,
              destination: action === 'transfer_call' ? dest : null
            }
          });
          keyword('');
          await load();
          report('');
        } catch (ex) {
          report(message(ex));
        }
      }}
    >
      <h2>Keyword escalation rules</h2>
      {error && <Alert>{error}</Alert>}
      <label>
        Keyword
        <input required maxLength={80} value={word} onChange={(e) => keyword(e.target.value)} />
      </label>
      <label>
        Action
        <select value={action} onChange={(e) => setAction(e.target.value)}>
          <option value="alert_staff">Text a staff member</option>
          <option value="callback">Assign a callback</option>
          <option value="transfer_call">Transfer a voice call</option>
        </select>
      </label>
      {action === 'transfer_call' ? (
        <label>
          Transfer phone
          <input required value={dest} onChange={(e) => setDest(e.target.value)} type="tel" />
        </label>
      ) : (
        <>
          <label>
            Find staff
            <input value={q} onChange={(e) => search(e.target.value)} />
          </label>
          <button type="button" onClick={() => load().catch((e) => report(message(e)))}>
            Find staff
          </button>
          <label>
            Recipient
            <select required value={member} onChange={(e) => setMember(e.target.value)}>
              <option value="">Select staff</option>
              {members.map((m) => (
                <option key={m.id} value={m.id} disabled={action === 'alert_staff' && !m.canText}>
                  {m.name}
                  {m.canText ? '' : ' · No alert phone'}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      <button>Save escalation rule</button>
      {rules.length > 0 && (
        <ul>
          {rules.map((r) => (
            <li key={r.keyword}>
              <button
                type="button"
                onClick={() => {
                  keyword(r.keyword);
                  setAction(r.action);
                  setMember(r.memberId ?? '');
                  setDest(r.destination ?? '');
                }}
              >
                {r.keyword} · {r.action.replaceAll('_', ' ')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}
export function StaffCallbacks() {
  const [phone, setPhone] = useState(''),
    [notice, report] = useState(''),
    [rows, setRows] = useState<{ id: string; reason: string; remote: string; state: string }[]>([]);
  async function load() {
    setRows(
      (
        await graph<{ myReceptionistCallbacks: typeof rows }>(
          '{myReceptionistCallbacks{id reason remote state}}'
        )
      ).myReceptionistCallbacks
    );
  }
  useEffect(() => {
    void load().catch((e) => report(message(e)));
  }, []);
  return (
    <details className="voice-panel" open={rows.length > 0}>
      <summary>My Receptionist callbacks{rows.length ? ' (' + rows.length + ')' : ''}</summary>
      {rows.map((r) => (
        <p key={r.id}>
          {r.reason} · <a href={'tel:' + r.remote}>{r.remote}</a>{' '}
          <button
            type="button"
            onClick={async () => {
              try {
                await graph('mutation($id:ID!){finishMyReceptionistCallback(id:$id)}', { id: r.id });
                await load();
              } catch (e) {
                report(message(e));
              }
            }}
          >
            Complete callback
          </button>
        </p>
      ))}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await graph('mutation($n:String!){setMyReceptionistAlertPhone(number:$n)}', { n: phone });
            setPhone('');
            report('Your callback phone was saved.');
          } catch (ex) {
            report(message(ex));
          }
        }}
      >
        <label>
          My staff alert phone
          <input
            type="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+1…"
            required
          />
        </label>
        <button>Save callback phone</button>
      </form>
      {notice && <p role="status">{notice}</p>}
    </details>
  );
}
