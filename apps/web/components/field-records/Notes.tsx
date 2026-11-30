'use client';
import { useState, useEffect, type FormEvent } from 'react';
import {
  Alert,
  Feedback,
  graph,
  message,
  upload,
  command,
  src,
  Picker,
  Share,
  type Parent,
  type Asset,
  type Choice
} from './shared';
import {ReusedFiles} from '../media-library/Library';
import { PhotoMarkup } from './Markup';
type Note = {
  id: string;
  body: string;
  revision: number;
  pinned: boolean;
  createdAt: string;
  assets: Asset[];
};
export function Notes({ record }: { record: Choice }) {
  const parent = { kind: record.kind, id: record.id },
    [notes, setNotes] = useState<Note[]>([]),
    [err, setErr] = useState(''),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false),
    [files, setFiles] = useState<File[]>([]),
    [body, setBody] = useState(''),
    [carry, setCarry] = useState(false),
    [version, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    graph<{ fieldNotes: Note[] }>(
      'query($p:WorkParent!){fieldNotes(parent:$p){id body pinned revision createdAt assets{id name byteCount mimeType}}}',
      { p: { kind: record.kind, id: record.id } }
    )
      .then((r) => live && setNotes(r.fieldNotes))
      .catch((e) => live && setErr(message(e)));
    return () => {
      live = false;
    };
  }, [record.id, record.kind, version]);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    setErr('');
    setBusy(true);
    try {
      const ids = [];
      for (const file of files) ids.push((await upload(parent, 'note', file)).id);
      await graph('mutation($input:WorkNoteInput!){appendFieldNote(input:$input){id}}', {
        input: { parent, commandId: command(), body, carryForward: carry, assetIds: ids }
      });
      setFiles([]);
      setBody('');
      setCarry(false);
      form.reset();
      refresh((v) => v + 1);
      setStatus('Note saved.');
    } catch (x) {
      setErr(message(x));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="fr-layout">
      <form className="form fr-panel" onSubmit={save}>
        <h2>Add a note</h2>
        <label>
          Internal note
          <textarea rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
        </label>
        <label>
          Attach files
          <input type="file" multiple onChange={(e) => setFiles(Array.from(e.target.files ?? []))} />
        </label>
        <label className="check">
          <input type="checkbox" checked={carry} onChange={(e) => setCarry(e.target.checked)} /> Carry into
          related quotes, jobs or invoices
        </label>
        <button disabled={busy || (!body.trim() && !files.length)}>{busy ? 'Saving…' : 'Add note'}</button>
        <Alert>{err}</Alert>
        <Feedback>{status}</Feedback>
      </form>
      <div className="fr-stack">
        <h2>Notes on {record.name}</h2>
        {notes.length === 0 && <p>No notes on this record.</p>}
        {notes.map((n) => (
          <NoteCard key={n.id} parent={parent} n={n} refresh={() => refresh((v) => v + 1)} />
        ))}
      </div>
    </div>
  );
}
function NoteCard({ n, parent, refresh }: { n: Note; parent: Parent; refresh: () => void }) {
  const [link, setLink] = useState(false),
    [target, setTarget] = useState<Choice | null>(null),
    [recipient, setRecipient] = useState('assignees'),
    [member, setMember] = useState(''),
    [readers, setReaders] = useState<{ name: string; readAt: string | null }[] | null>(null),
    [err, setErr] = useState(''),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false);
  const [team, setTeam] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    let live = true;
    if (recipient === 'member')
      graph<{ fieldMentionTargets: typeof team }>(
        'query($p:WorkParent!){fieldMentionTargets(parent:$p){id name}}',
        { p: parent }
      )
        .then((x) => live && setTeam(x.fieldMentionTargets))
        .catch((e) => live && setErr(message(e)));
    return () => {
      live = false;
    };
  }, [recipient, parent.id, parent.kind]);
  async function act(f: () => Promise<void>) {
    setBusy(true);
    setErr('');
    try {
      await f();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  }
  function move(pin?: boolean) {
    return act(async () => {
      await graph('mutation($i:WorkNoteLink!){linkOrPinNote(input:$i){id pinned}}', {
        i: {
          commandId: command(),
          parent,
          noteId: n.id,
          pin,
          target: pin == null && target ? { kind: target.kind, id: target.id } : undefined
        }
      });
      setLink(false);
      setStatus(pin == null ? 'Note linked.' : 'Pin updated.');
      refresh();
    });
  }
  return (
    <article className="fr-panel">
      <div className="fr-byline">
        {n.pinned ? 'Pinned · ' : ''}
        {new Date(n.createdAt).toLocaleString()}
      </div>
      <p className="fr-note-text">{n.body}</p>
      <ReusedFiles parent={parent} noteId={n.id}/>
      {n.assets.map((a) =>
        a.mimeType.startsWith('image/') ? (
          <PhotoMarkup key={a.id} parent={parent} asset={a} purpose="note" />
        ) : (
          <a key={a.id} href={src(parent, a.id)} download={a.name}>
            {a.name}
          </a>
        )
      )}
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => move(!n.pinned)}>
          {n.pinned ? 'Unpin' : 'Pin note'}
        </button>
        <button type="button" onClick={() => setLink((v) => !v)}>
          Link to record
        </button>
        <Share parent={parent} kind="note" documentId={n.id} />
      </div>
      {link && (
        <div className="fr-stack">
          <Picker onSelect={setTarget} />
          <button type="button" disabled={!target || busy} onClick={() => move()}>
            Link note
          </button>
        </div>
      )}
      <details>
        <summary>Mentions and read receipts</summary>
        <div className="fr-tools">
          <label>
            Notify
            <select aria-label="Notify" value={recipient} onChange={(e) => setRecipient(e.target.value)}>
              <option value="assignees">Assigned team</option>
              <option value="admins">All admins</option>
              <option value="member">Team member</option>
            </select>
          </label>
          {recipient === 'member' && (
            <label>
              Team member
              <select value={member} onChange={(e) => setMember(e.target.value)}>
                <option value="">Choose a team member</option>
                {team.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            disabled={busy || (recipient === 'member' && !member)}
            onClick={() =>
              act(async () => {
                const r = await graph<{ mentionTeamMembers: { delivered: string[] } }>(
                  'mutation($i:WorkMentionInput!){mentionTeamMembers(input:$i){delivered}}',
                  {
                    i: {
                      commandId: command(),
                      noteId: n.id,
                      parent,
                      group: recipient === 'member' ? undefined : recipient,
                      memberIds: recipient === 'member' ? [member] : undefined
                    }
                  }
                );
                setStatus(r.mentionTeamMembers.delivered.length + ' new mention(s) delivered.');
              })
            }
          >
            Notify
          </button>
        </div>
        <button
          type="button"
          onClick={() =>
            act(async () => {
              const r = await graph<{ noteReaders: { name: string; readAt: string | null }[] }>(
                'query($p:WorkParent!,$id:ID!){noteReaders(parent:$p,noteId:$id){name readAt}}',
                { p: parent, id: n.id }
              );
              setReaders(r.noteReaders);
            })
          }
        >
          Show read receipts
        </button>
        {readers && (
          <ul>
            {readers.map((r) => (
              <li key={r.name}>
                {r.name} · {r.readAt ? new Date(r.readAt).toLocaleString() : 'Unread'}
              </li>
            ))}
          </ul>
        )}
      </details>
      <Alert>{err}</Alert>
      <Feedback>{status}</Feedback>
    </article>
  );
}
export function Mentions() {
  const [feed, setFeed] = useState<{ id: string; body: string; readAt: string | null; kind: string }[]>([]),
    [err, setErr] = useState(''),
    [epoch, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    graph<{ fieldMentions: typeof feed }>('{fieldMentions{id body readAt kind}}')
      .then((r) => live && setFeed(r.fieldMentions))
      .catch((e) => live && setErr(message(e)));
    return () => {
      live = false;
    };
  }, [epoch]);
  return (
    <section className="fr-stack">
      <h2>My mentions</h2>
      {!feed.length && <p>No mentions.</p>}
      {feed.map((m) => (
        <article key={m.id} className="fr-panel">
          <small>
            {m.kind} · {m.readAt ? 'Read' : 'Unread'}
          </small>
          <p>{m.body}</p>
          {!m.readAt && (
            <button
              onClick={async () => {
                try {
                  await graph('mutation($id:ID!){markMentionRead(id:$id){id}}', { id: m.id });
                  refresh((v) => v + 1);
                } catch (x) {
                  setErr(message(x));
                }
              }}
            >
              Mark read
            </button>
          )}
        </article>
      ))}
      <Alert>{err}</Alert>
    </section>
  );
}
