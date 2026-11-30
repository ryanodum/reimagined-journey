'use client';
import { useState, useEffect } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
export function DeveloperReview({ listings }: { listings: { id: string; name: string }[] }) {
  const [workspace, setWorkspace] = useState(''),
    [app, select] = useState(''),
    [status, setStatus] = useState(''),
    [pending, setPending] = useState<{ id: string; name: string }[]>([]),
    [note, setNote] = useState('');
  async function reload() {
    const result = await graph<{ pendingMarketplaceReviews: { id: string; name: string }[] }>(
      '{pendingMarketplaceReviews}',
    );
    setPending(result.pendingMarketplaceReviews);
  }
  useEffect(() => {
    reload().catch((e) => setStatus(message(e)));
  }, []);
  async function decide(id: string, publish: boolean) {
    try {
      await graph(
        'mutation($id:ID!,$decision:Boolean!,$note:String!){reviewMarketplaceApp(appId:$id,publish:$decision,note:$note)}',
        { id, decision: publish, note },
      );
      setNote('');
      await reload();
    } catch (e) {
      setStatus(message(e));
    }
  }
  return (
    <>
      {!!listings.length && (
        <section className="ab-card">
          <h2>Private installation</h2>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                const r = await graph<{ invitePrivateApp: boolean }>(
                  'mutation($id:ID!,$to:ID!){invitePrivateApp(appId:$id,workspaceId:$to)}',
                  { id: app || listings[0].id, to: workspace },
                );
                setStatus(
                  r.invitePrivateApp
                    ? 'Workspace invited. Open the application’s OAuth authorization link to connect.'
                    : 'Private installation is unavailable.',
                );
              } catch (err) {
                setStatus(message(err));
              }
            }}
          >
            <label>
              Private application
              <select
                aria-label="Private application"
                value={app || listings[0].id}
                onChange={(e) => select(e.target.value)}
              >
                {listings.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Installing workspace ID
              <input required value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
            </label>
            <button>Invite workspace</button>
          </form>
          <Alert>{status}</Alert>
        </section>
      )}
      {!!pending.length && (
        <section className="ab-card">
          <h2>Marketplace reviews</h2>
          <label>
            Review notes
            <textarea required value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
          </label>
          {pending.map((p) => (
            <div key={p.id}>
              <p>{p.name}</p>
              <button disabled={!note.trim()} onClick={() => void decide(p.id, true)}>
                Publish
              </button>
              <button disabled={!note.trim()} onClick={() => void decide(p.id, false)}>
                Return to developer
              </button>
            </div>
          ))}
        </section>
      )}
    </>
  );
}
