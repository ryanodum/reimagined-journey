'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
import './receptionist.css';
type Screen = 'voice' | 'forwarding' | 'routing' | 'knowledge' | 'conversations';
type Entry = {
  id: string;
  familyId: string;
  kind: string;
  body: string;
  revision: number;
  active: boolean;
  approved: boolean;
  sourceUrl: string | null;
};
type Line = {
  id: string;
  number: string;
  route: string;
  forward: string | null;
  destinations: { id: string; number: string; verified: boolean; observed: boolean }[];
};
const voices = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'];
export function ReceptionistOperations({ screen }: { screen: Screen }) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [ready, setReady] = useState(false);
  const [voice, setVoice] = useState('marin'),
    [ambient, setAmbient] = useState('none'),
    [delay, setDelay] = useState(0);
  const [kind, setKind] = useState('company'),
    [body, setBody] = useState(''),
    [revision, setRevision] = useState(''),
    [source, setSource] = useState(''),
    [entries, setEntries] = useState<Entry[]>([]);
  const [lines, setLines] = useState<Line[]>([]),
    [selected, setSelected] = useState(''),
    [external, setExternal] = useState(''),
    [challenge, setChallenge] = useState(''),
    [code, setCode] = useState(''),
    [route, setRoute] = useState('disabled'),
    [destination, setDestination] = useState('');
  const [staffNumber, setStaffNumber] = useState('');
  const [sim, setSim] = useState(false),
    [conversation, setConversation] = useState(''),
    [text, setText] = useState('');
  const selectedLine = lines.find((l) => l.id === selected),
    purpose = screen === 'routing' ? 'outbound' : 'inbound';
  async function load(connectedLineId?: string) {
    if (screen === 'voice') {
      const d = (
        await graph<{
          receptionistConfiguration: { voice: string; ambient: string; delaySeconds: number } | null;
        }>('{receptionistConfiguration{voice ambient delaySeconds}}')
      ).receptionistConfiguration;
      if (d) {
        setVoice(d.voice);
        setAmbient(d.ambient);
        setDelay(d.delaySeconds);
      }
    } else if (screen === 'knowledge')
      setEntries(
        (
          await graph<{ receptionistKnowledge: Entry[] }>(
            '{receptionistKnowledge{id familyId kind body revision active approved sourceUrl}}'
          )
        ).receptionistKnowledge
      );
    else if (screen === 'conversations')
      setSim(
        (await graph<{ receptionistSimulator: boolean }>('{receptionistSimulator}'))
          .receptionistSimulator
      );
    else {
      const rows = (
        await graph<{ telephoneRoutingLines: Line[] }>(
          'query($p:String!){telephoneRoutingLines(purpose:$p){id number route forward destinations{id number verified observed}}}',
          { p: purpose }
        )
      ).telephoneRoutingLines;
      setLines(rows);
      const chosen = connectedLineId
        ? rows.find((l) => l.id === connectedLineId)
        : rows.find((l) => l.id === selected) ?? rows[0];
      if (!chosen && connectedLineId) {
        setSelected('');
        setReady(false);
        throw new Error('The connected telephone line is unavailable.');
      }
      if (chosen) {
        setSelected(chosen.id);
        setRoute(chosen.route);
        setDestination(chosen.forward ?? '');
      }
    }
    setReady(true);
  }
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, [screen]);
  async function run(work: () => Promise<void | { connectedLineId: string }>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const connected = await work();
      await load(connected?.connectedLineId);
      if (connected) setNotice('Staff telephone connected.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const title = {
    voice: 'Voice and call behavior',
    knowledge: 'Receptionist knowledge',
    routing: 'Inbound call routing',
    forwarding: 'Forward existing business calls',
    conversations: 'Receptionist conversations'
  }[screen];
  return (
    <main className="voice-page">
      <div className="voice-head">
        <div>
          <p className="voice-crumb">Telephone settings</p>
          <h1>{title}</h1>
        </div>
        <Link href={screen === 'routing' ? '/communications' : '/receptionist'}>
          {screen === 'routing' ? 'Communications' : 'Receptionist activity'}
        </Link>
      </div>
      {error && <Alert>{error}</Alert>}
      {notice && <p role="status">{notice}</p>}
      {!ready && !error && <p>Loading…</p>}
      {ready && screen === 'voice' && (
        <form
          className="voice-panel voice-settings"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await graph(
                'mutation($v:String!,$a:String!,$d:Int!){configureAgentVoice(voice:$v,ambient:$a,delaySeconds:$d){voice}}',
                { v: voice, a: ambient, d: delay }
              );
              setNotice('Voice settings saved for new calls.');
            });
          }}
        >
          <label>
            Speaking voice
            <select value={voice} onChange={(e) => setVoice(e.target.value)}>
              {voices.map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          <label>
            Background sound
            <select value={ambient} onChange={(e) => setAmbient(e.target.value)}>
              {['none', 'office', 'outdoors'].map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
          </label>
          <label>
            Answer delay in seconds
            <input
              type="number"
              min={0}
              max={60}
              required
              value={delay}
              onChange={(e) => setDelay(Number(e.target.value))}
            />
          </label>
          <button disabled={busy}>Save voice settings</button>
        </form>
      )}
      {ready && screen === 'knowledge' && (
        <>
          <form
            className="voice-panel voice-settings"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await graph('mutation($u:String!){importReceptionistWebsiteFAQ(url:$u)}', { u: source });
                setNotice('Website answers imported for review.');
              });
            }}
          >
            <h2>Website FAQs</h2>
            <label>
              Published FAQ page
              <input type="url" required value={source} onChange={(e) => setSource(e.target.value)} />
            </label>
            <button disabled={busy}>Import for review</button>
          </form>
          <form
            className="voice-panel voice-settings"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await graph(
                  'mutation($k:String!,$b:String!,$id:ID){saveReceptionistKnowledge(kind:$k,body:$b,revisesId:$id)}',
                  { k: kind, b: body, id: revision || null }
                );
                setBody('');
                setRevision('');
                setNotice('Draft saved for review.');
              });
            }}
          >
            <h2>{revision ? 'Revise entry' : 'Add knowledge'}</h2>
            <label>
              Category
              <select value={kind} disabled={!!revision} onChange={(e) => setKind(e.target.value)}>
                {['company', 'policy', 'service', 'faq'].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </label>
            <label>
              Information
              <textarea
                required
                value={body}
                maxLength={20000}
                onChange={(e) => setBody(e.target.value)}
              />
            </label>
            <button disabled={busy}>Save draft</button>
            {revision && (
              <button
                type="button"
                onClick={() => {
                  setRevision('');
                  setBody('');
                }}
              >
                Cancel edit
              </button>
            )}
          </form>
          <section className="voice-panel">
            <h2>Knowledge entries</h2>
            {!entries.length && <p>No entries yet.</p>}
            {entries.map((v, i) => (
              <article key={v.id}>
                <h3>
                  {v.kind} · Revision {v.revision}
                </h3>
                <p>{v.body}</p>
                {v.sourceUrl && <small>{v.sourceUrl}</small>}
                <p>{v.active ? 'Published' : v.approved ? 'Previously published' : 'Draft'}</p>
                {(!i || entries[i - 1].familyId !== v.familyId) && (
                  <button
                    onClick={() => {
                      setKind(v.kind);
                      setBody(v.body);
                      setRevision(v.id);
                    }}
                  >
                    Edit revision
                  </button>
                )}
                {(v.active || !i || entries[i - 1].familyId !== v.familyId) && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await graph(
                          'mutation($id:ID!,$active:Boolean!){setReceptionistKnowledgePublished(id:$id,active:$active)}',
                          { id: v.id, active: !v.active }
                        );
                        setNotice(
                          v.active ? 'Entry unpublished.' : 'Entry approved for new conversations.'
                        );
                      })
                    }
                  >
                    {v.active ? 'Unpublish' : 'Approve and publish'}
                  </button>
                )}
              </article>
            ))}
          </section>
        </>
      )}
      {ready && (screen === 'routing' || screen === 'forwarding') && (
        <section className="voice-panel voice-settings">
          {screen === 'routing' && (
            <form
              className="voice-settings"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  const result = await graph<{ registerStaffNumber: string }>(
                    'mutation($n:String!){registerStaffNumber(number:$n)}',
                    { n: staffNumber }
                  );
                  setStaffNumber('');
                  setExternal('');
                  setChallenge('');
                  setCode('');
                  return { connectedLineId: result.registerStaffNumber };
                });
              }}
            >
              <h2>Connect a staff messaging number</h2>
              <label>
                Number in your telephone provider account
                <input
                  type="tel"
                  required
                  value={staffNumber}
                  onChange={(e) => setStaffNumber(e.target.value)}
                />
              </label>
              <button disabled={busy}>Connect business line</button>
            </form>
          )}
          {!lines.length ? (
            <p>
              {screen === 'routing'
                ? 'Register a staff messaging number to manage calls.'
                : 'Enable a dedicated Receptionist voice line first.'}
            </p>
          ) : (
            <>
              <label>
                Dedicated number
                <select
                  value={selected}
                  onChange={(e) => {
                    const l = lines.find((l) => l.id === e.target.value)!;
                    setSelected(l.id);
                    setRoute(l.route);
                    setDestination(l.forward ?? '');
                    setChallenge('');
                  }}
                >
                  {lines.map((l) => (
                    <option value={l.id} key={l.id}>
                      {l.number}
                    </option>
                  ))}
                </select>
              </label>
              <h2>Verify your business telephone</h2>
              <form
                className="voice-settings"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    const r = await graph<{ beginLineVerification: string }>(
                      'mutation($id:ID!,$n:String!,$p:String!){beginLineVerification(lineId:$id,number:$n,purpose:$p)}',
                      { id: selected, n: external, p: purpose }
                    );
                    setChallenge(r.beginLineVerification);
                    setNotice('Answer the verification call and enter the six-digit code.');
                  });
                }}
              >
                <label>
                  Business number
                  <input
                    type="tel"
                    placeholder="+16175550123"
                    required
                    value={external}
                    onChange={(e) => setExternal(e.target.value)}
                  />
                </label>
                <button disabled={busy}>Call to verify</button>
              </form>
              {selectedLine?.destinations.map((d) => (
                <p key={d.id}>
                  {d.number} ·{' '}
                  {d.verified ? (
                    d.observed ? (
                      'Forwarded call received'
                    ) : (
                      'Verified'
                    )
                  ) : (
                    <button onClick={() => setChallenge(d.id)}>Enter code</button>
                  )}
                </p>
              ))}
              {challenge && (
                <form
                  className="voice-settings"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(async () => {
                      const r = await graph<{ verifyForwardedLine: boolean }>(
                        'mutation($id:ID!,$c:String!){verifyForwardedLine(id:$id,code:$c)}',
                        { id: challenge, c: code }
                      );
                      if (!r.verifyForwardedLine) throw new Error('The code is incorrect or expired.');
                      setChallenge('');
                      setCode('');
                      setNotice('Business telephone verified.');
                    });
                  }}
                >
                  <label>
                    Spoken verification code
                    <input
                      value={code}
                      required
                      pattern="[0-9]{6}"
                      inputMode="numeric"
                      onChange={(e) => setCode(e.target.value)}
                    />
                  </label>
                  <button disabled={busy}>Confirm verification</button>
                </form>
              )}
              {screen === 'forwarding' ? (
                <p>
                  In your carrier or Google Voice forwarding settings, send incoming calls to{' '}
                  {selectedLine?.number}. Place a test call through your business number. Carriers that
                  include the forwarding number show a confirmation here.
                </p>
              ) : (
                <form
                  className="voice-settings"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(async () => {
                      await graph(
                        'mutation($id:ID!,$r:String!,$n:String){configureInboundCallRoute(numberId:$id,route:$r,forward:$n)}',
                        { id: selected, r: route, n: route === 'forward' ? destination : null }
                      );
                      setNotice('Call routing saved.');
                    });
                  }}
                >
                  <label>
                    When a call arrives
                    <select value={route} onChange={(e) => setRoute(e.target.value)}>
                      <option value="disabled">Reject voice calls</option>
                      <option value="forward">Forward to business</option>
                      <option value="receptionist">Receptionist answers</option>
                    </select>
                  </label>
                  {route === 'forward' && (
                    <label>
                      Destination
                      <select
                        required
                        value={destination}
                        onChange={(e) => setDestination(e.target.value)}
                      >
                        <option value="">Choose a verified number</option>
                        {selectedLine?.destinations
                          .filter((d) => d.verified)
                          .map((d) => (
                            <option key={d.id}>{d.number}</option>
                          ))}
                      </select>
                    </label>
                  )}
                  <button disabled={busy}>Save call routing</button>
                </form>
              )}
            </>
          )}
        </section>
      )}
      {ready && screen === 'conversations' && (
        <section className="voice-panel">
          <Link href="/receptionist">Open conversation history</Link>
          {sim && (
            <form
              className="voice-settings"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  const d = await graph<{ receiveReceptionistText: string }>(
                    'mutation($id:ID!,$b:String!){receiveReceptionistText(commandId:$id,body:$b)}',
                    { id: crypto.randomUUID(), b: text }
                  );
                  setConversation(d.receiveReceptionistText);
                  setText('');
                });
              }}
            >
              <h2>Test an incoming text</h2>
              <label>
                Customer message
                <textarea
                  required
                  maxLength={1600}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              </label>
              <button disabled={busy}>Send test text</button>
              {conversation && (
                <Link href={'/receptionist/activity/' + conversation}>Read test conversation</Link>
              )}
            </form>
          )}
        </section>
      )}
    </main>
  );
}
