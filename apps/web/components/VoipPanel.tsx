'use client';
import { useWebLocale } from './WebLocale';
import { useCallback, useEffect, useRef, useState } from 'react';
import { browserPhone, enablePhone } from './browser-phone';
import { graph, message } from '../lib/staff';
import { PhoneMenuSettings } from './PhoneMenuBuilder';
import { Alert, Feedback } from './ui';

type Call = {
  id: string;
  provider_call_sid: string;
  direction: string;
  from_e164: string;
  to_e164: string;
  state: string;
  recording_ref: string | null;
  call_control_state: string;
  transferred_to: string | null;
};
type Workspace = {
  simulation: boolean;
  settings: {
    simulatorEnabled: boolean;
    provider_mode: string;
    caller_id: string | null;
    forward_to: string | null;
    recording_enabled: boolean;
  };
  numbers: { id: string; e164: string }[];
  members: { id: string; display_name: string }[];
  groups: {
    id: string;
    name: string;
    strategy: string;
    members: string[];
    active: boolean;
    ring_timeout_seconds: number;
    fallback_action: string;
    fallback_target: string | null;
  }[];
  sources: { id: string; name: string }[];
  calls: Call[];
  voicemails: {
    id: string;
    from_e164: string;
    transcript: string;
    transcription_status: string;
    duration_seconds: number;
    audio_ref: string;
  }[];
};
export type Screen = {
  call: Call;
  client: { id: string; display_name: string } | null;
  contact: { display_name: string } | null;
  tracking: { name: string } | null;
  jobs: { id: string; title: string }[];
  quotes: { id: string; quote_number: string }[];
  visits: { id: string; title: string; local_day: string }[];
  canReadBalance: boolean;
  unpaid: { currency: string; amount_minor: string }[];
  calls: Call[];
  messages: { id: string; channel: string; direction: string; sent_at: string }[];
};
function CallControls({
  call,
  data,
  busy,
  control,
}: {
  call: Call;
  data: Workspace;
  busy: boolean;
  control: (action: string, extra?: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useWebLocale();
  const [target, select] = useState(''),
    [warm, setWarm] = useState(false);
  return (
    <span>
      {' '}
      <button
        disabled={busy}
        onClick={() => void control(call.call_control_state === 'on_hold' ? 'resume' : 'hold')}
      >
        {t(call.call_control_state === 'on_hold' ? 'Resume' : 'Hold')}
      </button>
      <button
        disabled={busy}
        onClick={() => void control(call.call_control_state === 'muted' ? 'unmute' : 'mute')}
      >
        {t(call.call_control_state === 'muted' ? 'Unmute' : 'Mute')}
      </button>
      <label>
        {t('Transfer destination')}{' '}
        <select value={target} onChange={(e) => select(e.target.value)}>
          <option value="">{t('Choose destination')}</option>
          {data.members.map((m) => (
            <option value={'memberId/' + m.id} key={m.id}>
              {m.display_name}
            </option>
          ))}
          {data.groups
            .filter((g) => g.active)
            .map((g) => (
              <option value={'groupId/' + g.id} key={g.id}>
                {g.name}
              </option>
            ))}
        </select>
      </label>
      <label>
        <input type="checkbox" checked={warm} onChange={(e) => setWarm(e.target.checked)} />
        {t('Consult before transfer')}
      </label>
      <button
        disabled={busy || !target}
        onClick={() => void control('transfer', { [target.split('/')[0]]: target.split('/')[1], warm })}
      >
        {t('Transfer')}
      </button>
      {call.call_control_state === 'on_hold' && call.transferred_to && (
        <button disabled={busy} onClick={() => void control('finish_transfer')}>
          {t('Complete transfer')}
        </button>
      )}
      <span aria-label={t('DTMF keypad')}>
        {Array.from('123456789*0#').map((d) => (
          <button disabled={busy} key={d} onClick={() => void control('dtmf', { digits: d })}>
            {d}
          </button>
        ))}
      </span>
    </span>
  );
}
export default function VoipPanel({initialCall}:{initialCall?:string}) {
  const { t } = useWebLocale();
  const [data, setData] = useState<Workspace>(),
    [screen, setScreen] = useState<Screen>(),
    [err, setErr] = useState(''),
    [feedback, setFeedback] = useState(''),
    [busy, setBusy] = useState(false);
  const [number, setNumber] = useState(''),
    [to, setTo] = useState(''),
    [members, setMembers] = useState<string[]>([]),
    [group, setGroup] = useState(''),
    [strategy, setStrategy] = useState('simultaneous'),
    [source, setSource] = useState('');
  const [groupId, setGroupId] = useState(''),
    [fallback, setFallback] = useState('voicemail'),
    [timeout, setTimeoutValue] = useState(25),
    [forward, setForward] = useState(''),
    [enabled, setEnabled] = useState(true);
  const [found, setFound] = useState<string[]>([]),
    [country, setCountry] = useState('US'),
    [area, setArea] = useState('');
  const [{ ready: audioReady, offered, call: activeCall }, setDevice] = useState(browserPhone);
  const last = useRef('');
  const show = useCallback(
    async (id: string) =>
      setScreen(
        (
          await graph<{ callerIdScreenPop: Screen }>(
            'query($i:ScreenPopInput!){callerIdScreenPop(input:$i)}',
            { i: { callId: id } },
          )
        ).callerIdScreenPop,
      ),
    [],
  );
  useEffect(() => {
    if(initialCall) void show(initialCall).catch(e=>setErr(message(e)));
  },[initialCall,show]);
  const load = useCallback(async () => {
    const w = (await graph<{ voipWorkspace: Workspace }>('{voipWorkspace}')).voipWorkspace;
    setData(w);
    setNumber((v) => v || w.settings.caller_id || w.numbers[0]?.id || '');
    const inbound = w.calls.find((c) => c.state === 'ringing' && c.direction === 'inbound');
    if (inbound && inbound.id !== last.current) {
      await show(inbound.id);
      last.current = inbound.id;
    }
  }, [show]);
  useEffect(() => {
    const refresh = () => load().catch((e) => setErr(message(e)));
    void refresh();
    window.addEventListener('workspace-call', refresh);
    return () => window.removeEventListener('workspace-call', refresh);
  }, [load]);
  useEffect(() => {
    const changed = () => {
      setDevice(browserPhone());
      void load().catch((e) => setErr(message(e)));
    };
    window.addEventListener('browser-phone', changed);
    return () => window.removeEventListener('browser-phone', changed);
  }, [load]);
  async function enableAudio() {
    setBusy(true);
    setErr('');
    try {
      if (!(await enablePhone())) setFeedback(t('Calls ring on your configured phone.'));
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function act(name: string, type: string, input: object) {
    setBusy(true);
    setErr('');
    try {
      const response = await graph<Record<string, { id: string }>>(
        'mutation($i:' + type + '!){' + name + '(input:$i){id}}',
        { i: input },
      );
      if (['placeOutboundVoipCall', 'answerVoipCall', 'completeVoipCall'].includes(name))
        await show(response[name].id);
      await load();
      setFeedback(t('Saved.'));
      return true;
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <h1>{t('Phone')}</h1>
      <Alert>{err}</Alert>
      <Feedback>{feedback}</Feedback>
      {data && (
        <>
          <label>
            {t('Workspace number')}
            <select value={number} onChange={(e) => setNumber(e.target.value)}>
              {data.numbers.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.e164}
                </option>
              ))}
            </select>
          </label>
          {!data.simulation && (
            <div>
              {!audioReady && (
                <button disabled={busy} onClick={() => void enableAudio()}>
                  {t('Enable browser calling')}
                </button>
              )}
              {offered && (
                <button
                  onClick={() => {
                    activeCall?.accept();
                  }}
                >
                  {t('Answer on this device')}
                </button>
              )}
              {audioReady && activeCall && !offered && (
                <button onClick={() => activeCall?.disconnect()}>{t('Hang up')}</button>
              )}
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act('placeOutboundVoipCall', 'OutgoingCallInput', {
                commandId: crypto.randomUUID(),
                phoneNumberId: number,
                toE164: to,
              });
            }}
          >
            <label>
              {t('Call number')}
              <input
                type="tel"
                placeholder={t('+16175550100')}
                required
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </label>
            <button disabled={!number || busy}>{t('Dial')}</button>
          </form>
          {screen && (
            <section aria-live="polite">
              <h2>{screen.client?.display_name ?? t('Unknown caller')}</h2>
              <p>
                {screen.contact?.display_name} · {screen.call?.state} · {screen.tracking?.name}
              </p>
              <p>
                {t('Open jobs')} {screen.jobs.map((j) => j.title).join(', ') || 'None'}
              </p>
              <p>
                {t('Open quotes')} {screen.quotes.map((q) => q.quote_number).join(', ') || 'None'}
              </p>
              <p>
                {t('Visits')}{' '}
                {screen.visits.map((v) => v.title + ' ' + (v.local_day ?? '')).join(', ') || 'None'}
              </p>
              {screen.canReadBalance && (
                <p>
                  {t('Unpaid invoices')}{' '}
                  {screen.unpaid
                    .map((x) =>
                      new Intl.NumberFormat(undefined, { style: 'currency', currency: x.currency }).format(
                        Number(x.amount_minor) /
                          10 **
                            (new Intl.NumberFormat(undefined, {
                              style: 'currency',
                              currency: x.currency,
                            }).resolvedOptions().maximumFractionDigits ?? 2),
                      ),
                    )
                    .join(', ') || 'None'}
                </p>
              )}
              {data.simulation && screen.call?.state === 'ringing' && (
                <button
                  disabled={busy}
                  onClick={() => void act('answerVoipCall', 'CallActionInput', { callId: screen.call.id })}
                >
                  {t('Answer')}
                </button>
              )}
              {data.simulation && screen.call?.state === 'in_progress' && (
                <button
                  disabled={busy}
                  onClick={() => void act('completeVoipCall', 'CallActionInput', { callId: screen.call.id })}
                >
                  {t('Complete call')}
                </button>
              )}
              <details>
                <summary>{t('Communication history')}</summary>
                {screen.calls.map((c) => (
                  <p key={c.id}>
                    {c.direction} {t('call ·')} {c.state}
                  </p>
                ))}
                {screen.messages.map((m) => (
                  <p key={m.id}>
                    {t(m.direction)} {t(m.channel)} · {m.sent_at}
                  </p>
                ))}
              </details>
            </section>
          )}
          <details>
            <summary>{t('Phone settings and numbers')}</summary>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void act('configureVoipSettings', 'VoipConfigInput', {
                  mode: f.get('mode'),
                  callerId: f.get('number') || null,
                  record: f.has('record'),
                  forward: f.get('forward') || null,
                });
              }}
            >
              <label>
                {t('Provider')}{' '}
                <select name="mode" defaultValue={data.settings.provider_mode}>
                  <option value="twilio">{t('Twilio')}</option>
                  {data.settings.simulatorEnabled && <option value="simulator">{t('Local simulator')}</option>}
                </select>
              </label>
              <label>
                {t('Default caller ID')}{' '}
                <select name="number" defaultValue={data.settings.caller_id ?? ''}>
                  <option value="">{t('First available number')}</option>
                  {data.numbers.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.e164}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t('Forward unanswered calls to')}{' '}
                <input type="tel" name="forward" defaultValue={data.settings.forward_to ?? ''} />
              </label>
              <label>
                <input name="record" type="checkbox" defaultChecked={data.settings.recording_enabled} />
                {t('Record answered calls')}
              </label>
              <button disabled={busy}>{t('Save phone settings')}</button>
            </form>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                setErr('');
                try {
                  const r = await graph<{ searchAvailableNumbers: string[] }>(
                    'query($i:NumberSearchInput!){searchAvailableNumbers(input:$i)}',
                    { i: { country, area } },
                  );
                  setFound(r.searchAvailableNumbers);
                  if (!r.searchAvailableNumbers.length) setFeedback(t('No available numbers.'));
                } catch (e) {
                  setErr(message(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label>
                {t('Country')}{' '}
                <select
                  value={country}
                  onChange={(e) => {
                    setCountry(e.target.value);
                    setFound([]);
                  }}
                >
                  {['US', 'CA', 'GB'].map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
              <label>
                {t('Area code')}{' '}
                <input
                  value={area}
                  pattern="[0-9]{0,5}"
                  onChange={(e) => {
                    setArea(e.target.value);
                    setFound([]);
                  }}
                />
              </label>
              <button disabled={busy}>{t('Search available numbers')}</button>
            </form>
            {found
              .filter((n) => !data.numbers.some((x) => x.e164 === n))
              .map((n) => (
                <p key={n}>
                  {n}{' '}
                  <button
                    disabled={busy}
                    onClick={() =>
                      void act('provisionPhoneNumber', 'ProvisionNumberInput', {
                        commandId: crypto.randomUUID(),
                        country,
                        number: n,
                      })
                    }
                  >
                    {t('Provision number')}
                  </button>
                </p>
              ))}
          </details>
          <PhoneMenuSettings />
          <h2>{t('Recent calls')}</h2>
          {data.calls.map((c) => (
            <p key={c.id}>
              <button onClick={() => void show(c.id).catch((e) => setErr(message(e)))}>
                {c.direction === 'inbound' ? c.from_e164 : c.to_e164}
              </button>{' '}
              {c.direction} · {c.state}
              {c.recording_ref && (
                <audio
                  aria-label={t('Call recording')}
                  controls
                  preload="none"
                  src={'/api/voip/calls/' + c.id + '/recording'}
                />
              )}
              {c.state === 'in_progress' && (
                <CallControls
                  call={c}
                  data={data}
                  busy={busy}
                  control={async (action, extra = {}) => {
                    if (
                      action === 'dtmf' &&
                      !data.simulation &&
                      (!activeCall ||
                        (activeCall.customParameters.get('callId') !== c.id &&
                          activeCall.parameters.CallSid !== c.provider_call_sid))
                    ) {
                      setErr(t('Use the keypad on the connected phone.'));
                      return;
                    }
                    const ok = await act('controlVoipCall', 'VoipControlInput', {
                      callId: c.id,
                      action,
                      ...extra,
                    });
                    if (ok && action === 'dtmf' && !data.simulation)
                      activeCall?.sendDigits(String(extra.digits));
                  }}
                />
              )}
            </p>
          ))}
          <h2>{t('Voicemail')}</h2>
          {data.voicemails.length === 0 && <p>{t('No voicemail.')}</p>}
          {data.voicemails.map((v) => (
            <article key={v.id}>
              <strong>{v.from_e164}</strong> · {v.duration_seconds} s
              <p>{v.transcript ?? v.transcription_status}</p>
              <audio controls preload="none" src={'/api/voip/voicemails/' + v.id} />
            </article>
          ))}
          <details>
            <summary>{t('Ring groups and tracking')}</summary>
            {data.groups.map((g) => (
              <p key={g.id}>
                <button
                  type="button"
                  onClick={() => {
                    setGroupId(g.id);
                    setGroup(g.name);
                    setStrategy(g.strategy);
                    setMembers(g.members);
                    setEnabled(g.active);
                    setFallback(g.fallback_action);
                    setForward(g.fallback_target ?? '');
                    setTimeoutValue(g.ring_timeout_seconds);
                  }}
                >
                  {g.name}
                </button>{' '}
                · {g.strategy} · {g.active ? 'Active' : 'Inactive'}
              </p>
            ))}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act('saveRingGroup', 'RingGroupInput', {
                  id: groupId || null,
                  active: enabled,
                  ringTimeoutSeconds: timeout,
                  fallbackAction: fallback,
                  fallbackTarget: forward || null,
                  phoneNumberId: groupId ? null : number || null,
                  name: group,
                  strategy,
                  memberIds: members,
                });
              }}
            >
              <label>
                {t('Ring group name')}
                <input required value={group} onChange={(e) => setGroup(e.target.value)} />
              </label>
              <label>
                {t('Strategy')}
                <select value={strategy} onChange={(e) => setStrategy(e.target.value)}>
                  {['simultaneous', 'round_robin', 'sequential'].map((s) => (
                    <option key={s} value={s}>
                      {t(s.replace('_', ' ').replace(/^./, (c) => c.toUpperCase()))}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t('Ring timeout (seconds)')}{' '}
                <input
                  type="number"
                  min="5"
                  max="120"
                  value={timeout}
                  onChange={(e) => setTimeoutValue(Number(e.target.value))}
                />
              </label>
              <label>
                {t('Fallback')}{' '}
                <select value={fallback} onChange={(e) => setFallback(e.target.value)}>
                  {['voicemail', 'forward', 'receptionist'].map((v) => (
                    <option key={v} value={v}>
                      {t(v.replace(/^./, (c) => c.toUpperCase()))}
                    </option>
                  ))}
                </select>
              </label>
              {fallback === 'forward' && (
                <label>
                  {t('Forward to')}{' '}
                  <input required type="tel" value={forward} onChange={(e) => setForward(e.target.value)} />
                </label>
              )}
              <label>
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                {t('Active')}
              </label>
              {groupId && (
                <button
                  type="button"
                  onClick={() => {
                    setGroupId('');
                    setGroup('');
                    setEnabled(true);
                    setMembers([]);
                  }}
                >
                  {t('New ring group')}
                </button>
              )}
              <fieldset>
                <legend>{t('Members in ring order')}</legend>
                {data.members.map((m) => (
                  <label key={m.id}>
                    <input
                      type="checkbox"
                      checked={members.includes(m.id)}
                      onChange={(e) =>
                        setMembers(e.target.checked ? [...members, m.id] : members.filter((v) => v !== m.id))
                      }
                    />
                    {m.display_name} {members.includes(m.id) ? members.indexOf(m.id) + 1 : ''}
                  </label>
                ))}
              </fieldset>
              <button disabled={busy || !number || !members.length}>{t('Save ring group')}</button>
            </form>
            {data.sources.map((s) => (
              <p key={s.id}>{s.name}</p>
            ))}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act('saveCallTrackingSource', 'TrackingSourceInput', {
                  phoneNumberId: number,
                  name: source,
                  ...Object.fromEntries(new FormData(e.currentTarget)),
                });
              }}
            >
              <label>
                {t('Tracking source')}
                <input required value={source} onChange={(e) => setSource(e.target.value)} />
              </label>
              {Object.entries({
                leadSource: 'Lead source',
                utmSource: 'UTM source',
                utmMedium: 'UTM medium',
                utmCampaign: 'UTM campaign',
              }).map(([key, label]) => (
                <label key={key}>
                  {t(label)}
                  <input name={key} />
                </label>
              ))}
              <button disabled={busy || !number}>{t('Save tracking source')}</button>
            </form>
          </details>
        </>
      )}
    </section>
  );
}
