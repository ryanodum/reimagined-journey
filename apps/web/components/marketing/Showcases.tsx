'use client';
import { useState, useEffect } from 'react';
import { graph, message } from '../../lib/staff';
import { channelLabel, mutate, type Account, type Actions } from './data';
import type { Listing } from './Merchant';
type Suggestion = {
  id: string;
  title: string;
  reason: string;
  photos: { assetId: string; originKey: string; name: string }[];
};
type Showcase = {
  id: string;
  revision: number;
  title: string;
  summary: string;
  status: string;
  author: string;
  authorId: string;
  websitePath: string | null;
};
export function Showcases({
  accounts,
  profiles,
  rev,
  busy,
  run
}: Actions & { accounts: Account[]; profiles: Listing[]; rev: number }) {
  const [jobs, setJobs] = useState<Suggestion[]>([]),
    [job, setJob] = useState(''),
    [reviews, setReviews] = useState<{ id: string; author: string; body: string }[]>([]),
    [review, setReview] = useState(''),
    [title, setTitle] = useState(''),
    [source, setSource] = useState('job'),
    [summary, setSummary] = useState(''),
    [state, setState] = useState(''),
    [ch, setCh] = useState(''),
    [author, setAuthor] = useState(''),
    [rows, setRows] = useState<Showcase[]>([]),
    [active, setActive] = useState<Showcase | null>(null),
    [dest, setDest] = useState<string[]>([]),
    [email, setEmail] = useState(false),
    [website, setWebsite] = useState(false),
    [rights, setRights] = useState(false),
    [due, setDue] = useState(''),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    graph<{ showcaseSuggestions: Suggestion[]; marketingShowcases: Showcase[] }>(
      'query($status:String,$channel:String,$author:ID){showcaseSuggestions{id title reason photos{assetId originKey name}} marketingShowcases(status:$status,channel:$channel,authorId:$author){id revision title summary status author authorId websitePath}}',
      { status: state || null, channel: ch || null, author: author || null }
    )
      .then((r) => {
        if (live) {
          setJobs(r.showcaseSuggestions);
          setRows(r.marketingShowcases);
        }
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [rev, state, ch, author]);
  useEffect(() => {
    let live = true;
    Promise.all(
      profiles
        .filter((p) => p.state === 'verified')
        .map((p) =>
          graph<{ merchantReviews: { id: string; author: string; body: string; rating: number }[] }>(
            'query($id:ID!){merchantReviews(profileId:$id){id author body rating}}',
            { id: p.id }
          )
        )
    )
      .then((data) => {
        if (live) setReviews(data.flatMap((r) => r.merchantReviews.filter((x) => x.rating === 5)));
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [profiles, rev]);
  const selectedJob = jobs.find((j) => j.id === job),
    selectedReview = reviews.find((r) => r.id === review),
    clear = () => {
      setActive(null);
      setTitle('');
      setSummary('');
      setJob('');
      setReview('');
      setRights(false);
      setDest([]);
      setEmail(false);
      setWebsite(false);
    };
  return (
    <section className="studio-panel">
      <h2>Job and review showcases</h2>
      {error && <p role="alert">{error}</p>}
      <fieldset>
        <legend>{active ? 'Review showcase' : 'Create a showcase'}</legend>
        {!active && (
          <>
            <label>
              Source
              <select
                value={source}
                onChange={(e) => {
                  clear();
                  setSource(e.target.value);
                }}
              >
                <option value="job">Completed job</option>
                <option value="review">Five-star review</option>
              </select>
            </label>
            {source === 'job' ? (
              <label>
                Recommended job
                <select
                  value={job}
                  onChange={(e) => {
                    setJob(e.target.value);
                    setTitle(jobs.find((x) => x.id === e.target.value)?.title ?? '');
                  }}
                >
                  <option value="">Choose a completed job with photos</option>
                  {jobs.map((x) => (
                    <option value={x.id} key={x.id}>
                      {x.title}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label>
                Review
                <select
                  value={review}
                  onChange={(e) => {
                    setReview(e.target.value);
                    setTitle('Customer review');
                  }}
                >
                  <option value="">Choose a five-star review</option>
                  {reviews.map((x) => (
                    <option value={x.id} key={x.id}>
                      {x.author} · {x.body.slice(0, 80)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {selectedJob && (
              <>
                <p>{selectedJob.reason}</p>
                <ul>
                  {selectedJob.photos.slice(0, 10).map((p) => (
                    <li key={p.assetId}>{p.name}</li>
                  ))}
                </ul>
              </>
            )}
            {selectedReview && <blockquote>{selectedReview.body}</blockquote>}
          </>
        )}
        <label>
          Showcase title
          <input value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          {active ? 'Approved copy' : 'Custom copy (optional)'}
          <textarea maxLength={2500} value={summary} onChange={(e) => setSummary(e.target.value)} />
        </label>
        {!active ? (
          <button
            className="primary"
            disabled={busy || !title.trim() || !(source === 'job' ? selectedJob : selectedReview)}
            onClick={() =>
              run(async () => {
                await mutate('createMarketingShowcase', 'ShowcaseDraftInput', {
                  title,
                  jobId: source === 'job' ? job : null,
                  reviewId: source === 'review' ? review : null,
                  summary: summary || null,
                  photos:
                    source === 'job'
                      ? selectedJob!.photos
                          .slice(0, 10)
                          .map(({ assetId, originKey }) => ({ assetId, originKey }))
                      : []
                });
                clear();
              }, 'Showcase draft created.')
            }
          >
            Create showcase draft
          </button>
        ) : (
          <>
            <label className="check">
              <input type="checkbox" checked={website} onChange={(e) => setWebsite(e.target.checked)} />
              Publish website showcase
            </label>
            <label className="check">
              <input type="checkbox" checked={email} onChange={(e) => setEmail(e.target.checked)} />
              Create an email campaign draft
            </label>
            {accounts.map((a) => (
              <label className="check" key={a.id}>
                <input
                  type="checkbox"
                  checked={dest.includes(a.id)}
                  onChange={(e) =>
                    setDest((x) => (e.target.checked ? [...x, a.id] : x.filter((i) => i !== a.id)))
                  }
                />
                {a.name}
              </label>
            ))}
            {dest.length > 0 && (
              <label>
                Social publish time (optional)
                <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
              </label>
            )}
            <label className="check">
              <input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} />I have
              permission to share this work and its photos
            </label>
            <div className="studio-row">
              {[true, false].map((approve) => (
                <button
                  key={String(approve)}
                  className={approve ? 'primary' : 'secondary'}
                  disabled={busy || (approve && !rights)}
                  onClick={() =>
                    run(
                      async () => {
                        await mutate('decideMarketingShowcase', 'ShowcaseApprovalInput', {
                          id: active.id,
                          expectedRevision: active.revision,
                          title,
                          summary,
                          approve,
                          website,
                          email,
                          accountIds: dest,
                          dueAt: due ? new Date(due).toISOString() : null,
                          confirmRights: rights
                        });
                        clear();
                      },
                      approve ? 'Showcase approved.' : 'Showcase declined.'
                    )
                  }
                >
                  {approve ? 'Approve showcase' : 'Decline showcase'}
                </button>
              ))}
            </div>
          </>
        )}
      </fieldset>
      <fieldset>
        <legend>Showcase library</legend>
        <div className="studio-row">
          <label>
            Showcase status
            <select value={state} onChange={(e) => setState(e.target.value)}>
              <option value="">All</option>
              {['draft', 'approved', 'published', 'declined'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label>
            Showcase channel
            <select value={ch} onChange={(e) => setCh(e.target.value)}>
              <option value="">All</option>
              {['email', 'website', 'facebook', 'instagram', 'google_business'].map((x) => (
                <option value={x} key={x}>
                  {channelLabel(x)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Showcase author
            <select value={author} onChange={(e) => setAuthor(e.target.value)}>
              <option value="">All</option>
              {[...new Map(rows.map((r) => [r.authorId, r.author])).entries()].map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {rows.map((r) => (
          <article key={r.id}>
            <small>
              {r.status} · {r.author}
            </small>
            <h3>{r.title}</h3>
            <p>{r.summary}</p>
            {['draft', 'declined'].includes(r.status) ? (
              <button
                className="secondary"
                onClick={() => {
                  clear();
                  setActive(r);
                  setTitle(r.title);
                  setSummary(r.summary);
                }}
              >
                Review showcase
              </button>
            ) : (
              <button
                className="secondary"
                disabled={busy}
                onClick={() =>
                  run(
                    () =>
                      mutate('withdrawMarketingShowcase', 'ShowcaseWithdrawInput', {
                        id: r.id,
                        expectedRevision: r.revision
                      }),
                    'Showcase withdrawn.'
                  )
                }
              >
                Withdraw showcase
              </button>
            )}
            {r.websitePath && (
              <a href={'/api/marketing/showcase?path=' + encodeURIComponent(r.websitePath)}>
                Open public showcase
              </a>
            )}
          </article>
        ))}
      </fieldset>
    </section>
  );
}
