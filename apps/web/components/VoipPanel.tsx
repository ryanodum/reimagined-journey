'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Device, Call as BrowserCall } from '@twilio/voice-sdk';
import { graph, message } from '../lib/staff';
import { Alert, Feedback } from './ui';

type Call = { id: string; direction: string; from_e164: string; to_e164: string; state: string };
type Workspace = {
  simulation: boolean;
  numbers: { id: string; e164: string }[];
  members: { id: string; display_name: string }[];
  groups: { id: string; name: string; strategy: string }[];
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
type Screen = {
  call: Call;
  client: { display_name: string } | null;
  contact: { display_name: string } | null;
  tracking: { name: string } | null;
  jobs: { id: string; title: string }[];
  quotes: { id: string; quote_number: string }[];
  visits: { id: string; title: string; local_day: string }[];
  unpaid: { currency: string; amount_minor: string }[];
  calls: Call[];
  messages: { id: string; direction: string; sent_at: string }[];
};
export default function VoipPanel() {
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
  const device = useRef<Device | null>(null),
    activeCall = useRef<BrowserCall | null>(null);
  const [audioReady, setAudioReady] = useState(false),
    [offered, setOffered] = useState(false);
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
  const load = useCallback(async () => {
    const w = (await graph<{ voipWorkspace: Workspace }>('{voipWorkspace}')).voipWorkspace;
    setData(w);
    setNumber((v) => v || w.numbers[0]?.id || '');
    const inbound = w.calls.find((c) => c.state === 'ringing' && c.direction === 'inbound');
    if (inbound && inbound.id !== last.current) {
      await show(inbound.id);
      last.current = inbound.id;
    }
  }, [show]);
  useEffect(() => {
    const refresh = () => load().catch((e) => setErr(message(e)));
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [load]);
  useEffect(
    () => () => {
      device.current?.destroy();
    },
    [],
  );
  async function enableAudio() {
    setBusy(true);
    setErr('');
    try {
      const token = async () =>
        (await graph<{ voipDeviceToken: string | null }>('mutation{voipDeviceToken}')).voipDeviceToken;
      const first = await token();
      if (!first) {
        setFeedback('Calls ring on your configured phone.');
        return;
      }
      const { Device } = await import('@twilio/voice-sdk');
      device.current?.destroy();
      const session = new Device(first);
      device.current = session;
      session.on('tokenWillExpire', async () => {
        try {
          const next = await token();
          if (next) session.updateToken(next);
        } catch (e) {
          setErr(message(e));
        }
      });
      session.on('error', (error: Error) => setErr(error.message));
      session.on('incoming', (call: BrowserCall) => {
        activeCall.current = call;
        setOffered(true);
        const callId = call.customParameters.get('callId');
        if (callId) void show(callId).catch((e) => setErr(message(e)));
        const clear = () => {
          activeCall.current = null;
          setOffered(false);
          void load().catch((e) => setErr(message(e)));
        };
        call.on('disconnect', clear);
        call.on('cancel', clear);
        call.on('reject', clear);
      });
      await session.register();
      setAudioReady(true);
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
      setFeedback('Saved.');
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <h1>Phone</h1>
      <Alert>{err}</Alert>
      <Feedback>{feedback}</Feedback>
      {data && (
        <>
          <label>
            Workspace number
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
                  Enable browser calling
                </button>
              )}
              {offered && (
                <button
                  onClick={() => {
                    activeCall.current?.accept();
                    setOffered(false);
                  }}
                >
                  Answer on this device
                </button>
              )}
              {audioReady && activeCall.current && !offered && (
                <button onClick={() => activeCall.current?.disconnect()}>Hang up</button>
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
              Call number
              <input
                type="tel"
                placeholder="+16175550100"
                required
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </label>
            <button disabled={!number || busy}>Dial</button>
          </form>
          {screen && (
            <section aria-live="polite">
              <h2>{screen.client?.display_name ?? 'Unknown caller'}</h2>
              <p>
                {screen.contact?.display_name} · {screen.call?.state} · {screen.tracking?.name}
              </p>
              <p>Open jobs {screen.jobs.map((j) => j.title).join(', ') || 'None'}</p>
              <p>Open quotes {screen.quotes.map((q) => q.quote_number).join(', ') || 'None'}</p>
              <p>
                Visits {screen.visits.map((v) => v.title + ' ' + (v.local_day ?? '')).join(', ') || 'None'}
              </p>
              <p>
                Unpaid invoices{' '}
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
              {data.simulation && screen.call?.state === 'ringing' && (
                <button
                  disabled={busy}
                  onClick={() => void act('answerVoipCall', 'CallActionInput', { callId: screen.call.id })}
                >
                  Answer
                </button>
              )}
              {data.simulation && screen.call?.state === 'in_progress' && (
                <button
                  disabled={busy}
                  onClick={() => void act('completeVoipCall', 'CallActionInput', { callId: screen.call.id })}
                >
                  Complete call
                </button>
              )}
              <details>
                <summary>Communication history</summary>
                {screen.calls.map((c) => (
                  <p key={c.id}>
                    {c.direction} call · {c.state}
                  </p>
                ))}
                {screen.messages.map((m) => (
                  <p key={m.id}>
                    {m.direction} message · {m.sent_at}
                  </p>
                ))}
              </details>
            </section>
          )}
          <h2>Recent calls</h2>
          {data.calls.map((c) => (
            <p key={c.id}>
              <button onClick={() => void show(c.id).catch((e) => setErr(message(e)))}>
                {c.direction === 'inbound' ? c.from_e164 : c.to_e164}
              </button>{' '}
              {c.direction} · {c.state}
            </p>
          ))}
          <h2>Voicemail</h2>
          {data.voicemails.length === 0 && <p>No voicemail.</p>}
          {data.voicemails.map((v) => (
            <article key={v.id}>
              <strong>{v.from_e164}</strong> · {v.duration_seconds}s
              <p>{v.transcript ?? v.transcription_status}</p>
              <audio controls preload="none" src={'/api/voip/voicemails/' + v.id} />
            </article>
          ))}
          <details>
            <summary>Ring groups and tracking</summary>
            {data.groups.map((g) => (
              <p key={g.id}>
                {g.name} · {g.strategy}
              </p>
            ))}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act('saveRingGroup', 'RingGroupInput', {
                  phoneNumberId: number,
                  name: group,
                  strategy,
                  memberIds: members,
                });
              }}
            >
              <label>
                Ring group name
                <input required value={group} onChange={(e) => setGroup(e.target.value)} />
              </label>
              <label>
                Strategy
                <select value={strategy} onChange={(e) => setStrategy(e.target.value)}>
                  {['simultaneous', 'round_robin', 'sequential'].map((s) => (
                    <option key={s} value={s}>
                      {s.replace('_', ' ')}
                    </option>
                  ))}
                </select>
              </label>
              <fieldset>
                <legend>Members in ring order</legend>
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
              <button disabled={busy || !number || !members.length}>Save ring group</button>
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
                  leadSource: source,
                });
              }}
            >
              <label>
                Tracking source
                <input required value={source} onChange={(e) => setSource(e.target.value)} />
              </label>
              <button disabled={busy || !number}>Save tracking source</button>
            </form>
          </details>
        </>
      )}
    </section>
  );
}
