'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { graph, message } from '../lib/staff';
import { StaffCallbacks } from './ReceptionistRules';
import { ConversationCustomer } from './ConversationCustomer';
import { Alert } from './ui';
import './receptionist.css';
type Thread = { id: string; name: string | null; remote: string; unread: boolean };
type Message = {
  inboundIssue: 'media_unavailable' | 'reply_unavailable' | null;
  at: string;
  delivery: string | null;
  openCount: number;
  lastOpenedAt: string | null;
  bouncedAt: string | null;
  work: { kind: string; path: string }[];
  id: string;
  author: string | null;
  direction: string;
  body: string;
  images: string[];
};
export function CommunicationsLanding() {
  const [twoWay, setTwoWay] = useState<boolean | null>(null),
    [history, setHistory] = useState(false);
  useEffect(() => {
    let live = true;
    graph<{ communicationAccess: { human: boolean } }>('{communicationAccess{human}}')
      .then((result) => {
        if (live) setTwoWay(result.communicationAccess.human);
      })
      .catch(() => {
        if (live) setTwoWay(false);
      });
    return () => {
      live = false;
    };
  }, []);
  if (twoWay === null) return <p role="status">Loading conversations…</p>;
  return (
    <>
      {twoWay && (
        <button type="button" onClick={() => setHistory(!history)}>
          {history ? 'Open message center' : 'View outbound communication history'}
        </button>
      )}
      <CommunicationInbox key={twoWay && !history ? 'shared' : 'history'} human={twoWay && !history} />
    </>
  );
}
export function CommunicationInbox({ human, initialThread, initialMessage }: { human: boolean; initialThread?:string; initialMessage?:string }) {
  const [query, setQuery] = useState(''),
    [threads, setThreads] = useState<Thread[]>([]),
    [id, setId] = useState<string | null>(initialThread ?? null),
    [messages, setMessages] = useState<Message[]>([]),
    [draft, setDraft] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [files, setFiles] = useState<File[]>([]);
  const [unread, setUnread] = useState(false),
    [archived, setArchived] = useState(false);
  const [moreThreads, setMoreThreads] = useState(false),
    [older, setOlder] = useState(false);
  const [compose, setCompose] = useState(false),
    [reassign, setReassign] = useState(false);
  const [admin, setAdmin] = useState(false);
  const [removing, confirmRemoval] = useState(false);
  const currentThread = useRef(id);
  currentThread.current = id;
  const readEpoch = useRef(0),
    listEpoch = useRef(0);
  const [routeAccess, setRouteAccess] = useState(false);
  useEffect(() => {
    graph<{ telephoneRoutingAvailable: boolean }>('{telephoneRoutingAvailable}')
      .then((d) => setRouteAccess(d.telephoneRoutingAvailable))
      .catch(() => setRouteAccess(false));
  }, []);
  useEffect(() => {
    graph<{ communicationAccess: { manageCustomer: boolean } }>('{communicationAccess{manageCustomer}}')
      .then((d) => setAdmin(d.communicationAccess.manageCustomer))
      .catch(() => setAdmin(false));
  }, []);
  const list = useCallback(
    async (after?: string) => {
      const revision = ++listEpoch.current;
      const field = human ? 'searchMessageThreads' : 'communicationInbox';
      const r = await graph<Record<string, Thread[]>>(
        human
          ? `query($s:String,$after:ID,$u:Boolean,$a:Boolean){${field}(search:$s,unread:$u,archived:$a,after:$after,limit:50){id name remote unread}}`
          : `query($s:String,$after:ID){${field}(search:$s,after:$after,limit:50){id name remote unread}}`,
        { s: query || null, after: after ?? null, u: unread || null, a: archived }
      );
      if (revision !== listEpoch.current) return;
      setMoreThreads(r[field].length === 50);
      setThreads((prev) =>
        after ? [...prev, ...r[field].filter((x) => !prev.some((old) => old.id === x.id))] : r[field]
      );
    },
    [human, query, unread, archived]
  );
  useEffect(() => {
    list().catch((e) => setError(message(e)));
  }, [list]);
  const read = useCallback(
    async (before?: string) => {
      const revision = ++readEpoch.current;
      if (!id) return;
      const r = await graph<{ visibleThreadMessages: Message[] }>(
        'query($id:ID!,$human:Boolean!,$before:ID){visibleThreadMessages(id:$id,human:$human,limit:50,before:$before){id author direction body inboundIssue images at delivery openCount lastOpenedAt bouncedAt work{kind path}}}',
        { id, human, before: before ?? null }
      );
      if (revision !== readEpoch.current || currentThread.current !== id) return;
      setOlder(r.visibleThreadMessages.length === 50);
      setMessages((prev) =>
        before
          ? [...r.visibleThreadMessages.filter((x) => !prev.some((old) => old.id === x.id)), ...prev]
          : r.visibleThreadMessages
      );
    },
    [id, human]
  );
  useEffect(() => {
    setMessages([]);
    setOlder(false);
    setDraft('');
    setFiles([]);
    setReassign(false);
    confirmRemoval(false);
    read().catch((e) => setError(message(e)));
  }, [read]);
  useEffect(()=>{
    const refresh=()=>{void Promise.all([list(),read()]).catch(e=>setError(message(e)));};
    window.addEventListener('workspace-sms',refresh);
    return ()=>window.removeEventListener('workspace-sms',refresh);
  },[list,read]);
  const located = useRef(false);
  useEffect(()=>{
    if (!initialMessage || id!==initialThread || located.current || !messages.length) return;
    const node=document.getElementById(initialMessage);
    if (node) {located.current=true; node.scrollIntoView({block:'center'});}
    else if (older) void read(messages[0].id).catch(e=>setError(message(e)));
  },[initialMessage,initialThread,id,messages,older,read]);
  const manage = async (input: { client?: string; unread?: boolean; archived?: boolean }) => {
    if (!id) return;
    try {
      await graph(
        'mutation($id:ID!,$c:ID,$u:Boolean,$a:Boolean){updateThreadIdentity(id:$id,clientId:$c,unread:$u,archived:$a)}',
        { id, c: input.client, u: input.unread, a: input.archived }
      );
      if (input.archived !== undefined) setId(null);
      setReassign(false);
      await list();
    } catch (e) {
      setError(message(e));
    }
  };
  const command = useRef<string | null>(null),
    uploaded = useRef(new Map<File, string>());
  useEffect(() => {
    uploaded.current.clear();
  }, [id, files]);
  useEffect(() => {
    command.current = null;
  }, [id, draft, files]);
  async function send() {
    if (!id) return;
    setBusy(true);
    setError('');
    try {
      const mediaIds: string[] = [];
      for (const file of files) {
        const cached = uploaded.current.get(file);
        if (cached) {
          mediaIds.push(cached);
          continue;
        }
        if (file.size > 5_000_000 || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type))
          throw new Error('Choose a JPEG, PNG or WebP up to 5 MB.');
        const response = await fetch('/api/staff/messages/' + id + '/uploads/' + crypto.randomUUID(), {
          method: 'POST',
          headers: { 'content-type': file.type },
          body: file
        });
        if (!response.ok) throw new Error('The image could not be uploaded.');
        const asset = (await response.json()).assetId as string;
        uploaded.current.set(file, asset);
        mediaIds.push(asset);
      }
      await graph('mutation($i:StaffTextInput!){sendStaffText(input:$i){id}}', {
        i: { threadId: id, commandId: (command.current ??= crypto.randomUUID()), body: draft, mediaIds }
      });
      setDraft('');
      setFiles([]);
      await read();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="voice-page">
      <p className="voice-crumb">Customer communications</p>
      <h1>{human ? 'Message center' : 'Communication history'}</h1>
      {routeAccess && <Link href="/settings/phone/routing">Manage inbound call routing</Link>}
      {error && <Alert>{error}</Alert>}
      <StaffCallbacks />
      <div className="voice-inbox">
        <section className="voice-panel">
          <label>
            Search by client or number
            <input
              aria-label="Search conversations"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          {human && (
            <>
              <label>
                <input type="checkbox" checked={unread} onChange={(e) => setUnread(e.target.checked)} />
                Unread only
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={archived}
                  onChange={(e) => {
                    setArchived(e.target.checked);
                    setId(null);
                  }}
                />
                Archived conversations
              </label>
              <button type="button" onClick={() => setCompose(!compose)}>
                New conversation
              </button>
              {compose && (
                <ConversationCustomer
                  start
                  done={async (thread) => {
                    setId(thread);
                    setCompose(false);
                    setQuery('');
                    setArchived(false);
                    setUnread(false);
                    await list();
                  }}
                  error={setError}
                />
              )}
            </>
          )}
          <ul className="voice-list">
            {threads.map((t) => (
              <li key={t.id}>
                <button className="voice-thread" onClick={() => setId(t.id)}>
                  <strong>{t.name ?? t.remote}</strong>
                  <small>
                    {t.remote}
                    {t.unread ? ' · Unread' : ''}
                  </small>
                </button>
              </li>
            ))}
          </ul>
          {moreThreads && (
            <button type="button" onClick={() => list(threads.at(-1)?.id).catch((e) => setError(message(e)))}>
              More conversations
            </button>
          )}
          {!threads.length && <p>No matching conversations.</p>}
        </section>
        <section className="voice-panel">
          <h2>
            {threads.find((t) => t.id === id)?.name ??
              threads.find((t) => t.id === id)?.remote ??
              'Conversation'}
          </h2>
          {!id ? (
            <p>Select a conversation to view its history.</p>
          ) : (
            <>
              {human && (
                <div className="voice-controls">
                  <button
                    type="button"
                    onClick={() => void manage({ unread: !threads.find((t) => t.id === id)?.unread })}
                  >
                    {threads.find((t) => t.id === id)?.unread ? 'Mark read' : 'Mark unread'}
                  </button>
                  <button type="button" onClick={() => void manage({ archived: !archived })}>
                    {archived ? 'Restore conversation' : 'Archive conversation'}
                  </button>
                  {removing ? (
                    <span role="group" aria-label="Confirm conversation removal">
                      Remove this conversation from the customer inbox?
                      <button
                        onClick={async () => {
                          try {
                            await graph('mutation($id:ID!){removeCustomerThread(id:$id)}', { id });
                            setId(null);
                            confirmRemoval(false);
                            await list();
                          } catch (e) {
                            setError(message(e));
                          }
                        }}
                      >
                        Confirm removal
                      </button>
                      <button onClick={() => confirmRemoval(false)}>Keep conversation</button>
                    </span>
                  ) : (
                    <button onClick={() => confirmRemoval(true)}>Remove conversation</button>
                  )}
                  {admin && (
                    <button type="button" onClick={() => setReassign(!reassign)}>
                      Assign customer
                    </button>
                  )}
                  {reassign && (
                    <ConversationCustomer done={(client) => manage({ client })} error={setError} />
                  )}
                </div>
              )}
              {older && (
                <button
                  type="button"
                  onClick={() => read(messages[0]?.id).catch((e) => setError(message(e)))}
                >
                  Earlier messages
                </button>
              )}
              <ol className="voice-turns">
                {messages.map((m) => (
                  <li key={m.id} id={m.id}>
                    <strong>{m.author ?? (m.direction === 'inbound' ? 'Customer' : 'Office')}</strong>
                    <span>
                      {m.body}
                      {m.inboundIssue && <small>{m.inboundIssue === 'media_unavailable' ? 'Attachment unavailable.' : 'Automatic reply unavailable.'}</small>}
                      <small>
                        {new Date(m.at).toLocaleString()}
                        {m.delivery ? ' · ' + m.delivery : ''}
                        {m.openCount ? ' · Opens: ' + m.openCount : ''}
                        {m.lastOpenedAt ? ' · Last opened ' + new Date(m.lastOpenedAt).toLocaleString() : ''}
                        {m.bouncedAt ? ' · Bounced ' + new Date(m.bouncedAt).toLocaleString() : ''}
                      </small>
                      {m.work.map((link) => (
                        <Link key={link.path} href={link.path}>
                          Open {link.kind}
                        </Link>
                      ))}
                      {m.images.map((img, i) => (
                        <a
                          key={img}
                          href={'/api/staff/messages/' + id + '/media/' + img + (human ? '' : '?history=1')}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {' '}
                          Image {i + 1}
                        </a>
                      ))}
                    </span>
                  </li>
                ))}
              </ol>
              {human && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    send();
                  }}
                >
                  <label>
                    Reply
                    <textarea
                      value={draft}
                      maxLength={1600}
                      required={!files.length}
                      onChange={(e) => setDraft(e.target.value)}
                    />
                  </label>
                  <label>
                    Attach photos
                    <input
                      type="file"
                      multiple
                      accept="image/jpeg,image/png,image/webp"
                      onChange={(e) => {
                        const list = Array.from(e.target.files ?? []);
                        if (list.length > 10) {
                          setError('Select up to ten images.');
                          e.target.value = '';
                          return;
                        }
                        setFiles(list);
                      }}
                    />
                  </label>
                  <button className="voice-btn" disabled={busy || (!draft.trim() && !files.length)}>
                    Send text
                  </button>
                </form>
              )}
            </>
          )}
        </section>
      </div>
    </main>
  );
}
