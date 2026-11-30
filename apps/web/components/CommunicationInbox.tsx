'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
import './receptionist.css';
type Thread = { id: string; name: string | null; remote: string; unread: boolean };
type Message = { id: string; author: string | null; direction: string; body: string; images: string[] };
export function CommunicationInbox({ human }: { human: boolean }) {
  const [query, setQuery] = useState(''),
    [threads, setThreads] = useState<Thread[]>([]),
    [id, setId] = useState<string | null>(null),
    [messages, setMessages] = useState<Message[]>([]),
    [draft, setDraft] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [files, setFiles] = useState<File[]>([]);
  const [routeAccess, setRouteAccess] = useState(false);
  useEffect(() => {
    graph<{ telephoneRoutingAvailable: boolean }>('{telephoneRoutingAvailable}')
      .then((d) => setRouteAccess(d.telephoneRoutingAvailable))
      .catch(() => setRouteAccess(false));
  }, []);
  const list = useCallback(async () => {
    const field = human ? 'searchMessageThreads' : 'communicationInbox';
    const r = await graph<Record<string, Thread[]>>(
      `query($s:String){${field}(search:$s,limit:50){id name remote unread}}`,
      { s: query || null }
    );
    setThreads(r[field]);
  }, [human, query]);
  useEffect(() => {
    list().catch((e) => setError(message(e)));
  }, [list]);
  const read = useCallback(async () => {
    if (!id) return;
    const r = await graph<{ visibleThreadMessages: Message[] }>(
      'query($id:ID!,$human:Boolean!){visibleThreadMessages(id:$id,human:$human){id author direction body images}}',
      { id, human }
    );
    setMessages(r.visibleThreadMessages);
  }, [id, human]);
  useEffect(() => {
    setMessages([]);
    read().catch((e) => setError(message(e)));
  }, [read]);
  async function send() {
    if (!id) return;
    setBusy(true);
    setError('');
    try {
      const mediaIds: string[] = [];
      for (const file of files) {
        if (file.size > 5_000_000 || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type))
          throw new Error('Choose a JPEG, PNG or WebP up to 5 MB.');
        const response = await fetch('/api/staff/messages/' + id + '/uploads/' + crypto.randomUUID(), {
          method: 'POST',
          headers: { 'content-type': file.type },
          body: file
        });
        if (!response.ok) throw new Error('The image could not be uploaded.');
        mediaIds.push((await response.json()).assetId);
      }
      await graph('mutation($i:StaffTextInput!){sendStaffText(input:$i){id}}', {
        i: { threadId: id, commandId: crypto.randomUUID(), body: draft, mediaIds }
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
          <ul className="voice-list">
            {threads.map((t) => (
              <li key={t.id}>
                <button className="voice-thread" onClick={() => setId(t.id)}>
                  <strong>{t.name ?? t.remote}</strong>
                  <small>{t.remote}</small>
                </button>
              </li>
            ))}
          </ul>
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
              <ol className="voice-turns">
                {messages.map((m) => (
                  <li key={m.id}>
                    <strong>{m.author ?? (m.direction === 'inbound' ? 'Customer' : 'Office')}</strong>
                    <span>
                      {m.body}
                      {m.images.map((img, i) => (
                        <a
                          key={img}
                          href={
                            '/api/staff/messages/' + id + '/media/' + img + (human ? '' : '?history=1')
                          }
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
