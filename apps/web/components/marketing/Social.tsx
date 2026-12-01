'use client';
import { useState, useEffect } from 'react';
import { graph, message } from '../../lib/staff';
import { Picker, type Choice } from '../field-records/shared';
import { channelLabel, mutate, postFields, type Post, type Account, type Actions } from './data';
type Photo = { assetId: string; originKey: string; name: string };
export function Social({ accounts, rev, run, busy }: Actions & { accounts: Account[]; rev: number }) {
  const [account, setAccount] = useState(accounts[0]?.id ?? ''),
    [body, setBody] = useState(''),
    [prompt, setPrompt] = useState(''),
    [multi, setMulti] = useState<string[]>([]),
    [email, setEmail] = useState(false),
    [state, setState] = useState(''),
    [search, setSearch] = useState(''),
    [posts, setPosts] = useState<Post[]>([]),
    [active, setActive] = useState<Post | null>(null),
    [date, setDate] = useState(''),
    [client, setClient] = useState<Choice | null>(null),
    [photos, setPhotos] = useState<Photo[]>([]),
    [selected, setSelected] = useState<Photo[]>([]),
    [rights, setRights] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    graph<{ publishingPosts: Post[] }>(
      'query($state:String,$search:String){publishingPosts(state:$state,search:$search){' + postFields + '}}',
      { state: state || null, search }
    )
      .then((r) => {
        if (live) setPosts(r.publishingPosts);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [rev, state, search]);
  useEffect(() => {
    setPhotos([]);
    if (!client) return;
    let live = true;
    graph<{ clientMedia: { items: { id: string; originKey: string; mimeType: string; name: string }[] } }>(
      'query($id:ID!){clientMedia(clientId:$id,limit:100){items{id originKey mimeType name}}}',
      { id: client.id }
    )
      .then((r) => {
        if (live)
          setPhotos(
            r.clientMedia.items
              .filter((x) => x.mimeType.startsWith('image/'))
              .map((x) => ({ ...x, assetId: x.id }))
          );
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [client]);
  async function connect(driver: string) {
    const r = await graph<{ startSocialConsent: { url: string } }>(
      'mutation($driver:String!){startSocialConsent(driver:$driver){url}}',
      { driver }
    );
    location.assign(r.startSocialConsent.url);
  }
  return (
    <section className="studio-panel">
      <h2>Social publishing</h2>
      {error && <p role="alert">{error}</p>}
      <fieldset id="publishing-destinations" tabIndex={-1}>
        <legend>Publishing destinations</legend>
        <div className="studio-row">
          <button
            className="secondary"
            onClick={() => run(() => connect('meta'), 'Opening Meta authorization.')}
          >
            Connect Facebook and Instagram
          </button>
          <button
            className="secondary"
            onClick={() => run(() => connect('google'), 'Opening Google authorization.')}
          >
            Connect Google Business Profile
          </button>
        </div>
        {accounts.map((a) => (
          <div className="studio-item" key={a.id}>
            <span>{a.name}</span>
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                run(
                  () => graph('mutation($id:ID!){disconnectSocial(id:$id){id}}', { id: a.id }),
                  'Destination disconnected.'
                )
              }
            >
              Disconnect
            </button>
          </div>
        ))}
      </fieldset>
      {accounts.length > 0 && (
        <>
          <fieldset>
            <legend>Generate channel drafts</legend>
            <label>
              Post idea
              <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} />
            </label>
            {accounts.map((a) => (
              <label className="check" key={a.id}>
                <input
                  type="checkbox"
                  checked={multi.includes(a.id)}
                  onChange={(e) =>
                    setMulti((x) => (e.target.checked ? [...x, a.id] : x.filter((i) => i !== a.id)))
                  }
                />
                {a.name}
              </label>
            ))}
            <label className="check">
              <input type="checkbox" checked={email} onChange={(e) => setEmail(e.target.checked)} />
              Create an email draft too
            </label>
            <button
              className="secondary"
              disabled={busy || !prompt.trim() || !multi.length}
              onClick={() =>
                run(
                  () =>
                    mutate('generateSocialPosts', 'SocialGenerateInput', {
                      accountIds: multi,
                      prompt,
                      email
                    }),
                  'Channel drafts created.'
                )
              }
            >
              Generate drafts
            </button>
          </fieldset>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await mutate('saveSocialPost', 'SocialDraftInput', {
                  id: active?.id,
                  expectedRevision: active?.revision ?? 0,
                  body,
                  accountId: account || accounts[0].id,
                  photos: selected.map(({ assetId, originKey }) => ({ assetId, originKey })),
                  approvePhotoUsage: rights
                });
                setActive(null);
                setBody('');
                setSelected([]);
                setRights(false);
              }, 'Social draft saved.');
            }}
          >
            <fieldset>
              <legend>{active ? 'Edit draft' : 'Write a post'}</legend>
              <label>
                Destination
                <select value={account || accounts[0].id} onChange={(e) => setAccount(e.target.value)}>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Post text
                <textarea required value={body} onChange={(e) => setBody(e.target.value)} />
              </label>
              <details>
                <summary>Attach client photos</summary>
                <Picker kinds={['client']} onSelect={setClient} />
                {[...selected, ...photos.filter((p) => !selected.some((x) => x.assetId === p.assetId))].map(
                  (p) => (
                    <label className="check" key={p.originKey}>
                      <input
                        type="checkbox"
                        checked={selected.some((x) => x.assetId === p.assetId)}
                        onChange={(e) =>
                          setSelected((v) =>
                            e.target.checked ? [...v, p] : v.filter((x) => x.assetId !== p.assetId)
                          )
                        }
                      />
                      {p.name}
                    </label>
                  )
                )}
                {selected.length > 0 && (
                  <label className="check">
                    <input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} />I
                    have permission to publish these photos
                  </label>
                )}
              </details>
              <button className="primary" disabled={busy || !body.trim() || (selected.length > 0 && !rights)}>
                Save social draft
              </button>
            </fieldset>
          </form>
        </>
      )}
      <fieldset>
        <legend>Posts</legend>
        {!accounts.length && <p><a href="#publishing-destinations">Connect a publishing destination</a> to create your first post draft.</p>}
        <div className="studio-row">
          <label>
            Search posts
            <input value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
          <label>
            Status
            <select value={state} onChange={(e) => setState(e.target.value)}>
              <option value="">All statuses</option>
              {['draft', 'scheduled', 'sent', 'cancelled', 'missed'].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <label>
            Publish time
            <input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
        </div>
        {posts.map((p) => (
          <article key={p.id}>
            <small>
              {channelLabel(p.channel)} · {p.status}
              {p.scheduledAt ? ' · ' + new Date(p.scheduledAt).toLocaleString() : ''}
            </small>
            <p>{p.body}</p>
            {p.reason && <p>{p.reason.replaceAll('_', ' ')}</p>}
            {['draft', 'scheduled', 'missed'].includes(p.status) && (
              <div className="studio-row">
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      const data = await graph<{ publishingPhotos: Photo[] }>(
                        'query($id:ID!){publishingPhotos(id:$id){assetId originKey name}}',
                        { id: p.id }
                      );
                      setBody(p.body);
                      setActive(p);
                      setAccount(p.accountId);
                      setSelected(data.publishingPhotos);
                      setRights(false);
                    }, 'Post ready to edit.')
                  }
                >
                  Edit post
                </button>
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    run(
                      () =>
                        mutate('scheduleSocialPost', 'ScheduleSocialInput', {
                          id: p.id,
                          expectedRevision: p.revision,
                          scheduledAt: date ? new Date(date).toISOString() : null,
                          cancel: false
                        }),
                      date ? 'Post scheduled.' : 'Post queued for publication.'
                    )
                  }
                >
                  {date ? 'Schedule post' : 'Publish now'}
                </button>
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() =>
                    run(
                      () =>
                        mutate('scheduleSocialPost', 'ScheduleSocialInput', {
                          id: p.id,
                          expectedRevision: p.revision,
                          cancel: true
                        }),
                      'Post cancelled.'
                    )
                  }
                >
                  Cancel post
                </button>
              </div>
            )}
          </article>
        ))}
      </fieldset>
    </section>
  );
}
