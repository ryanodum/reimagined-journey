'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { mutate, type Actions } from './data';
import { NewListing, MerchantPhotos } from './MerchantPublishing';
export interface Listing {
  localPending: boolean;
  id: string;
  name: string;
  description: string | null;
  categories: string[];
  services: string[];
  revision: number;
  state: string;
  bookingFormId: string | null;
}
type Review = {
  id: string;
  author: string;
  rating: number;
  body: string;
  draft: string | null;
  reply: string | null;
};
type Bench = { id: string; name: string; rating: number; reviews: number };
export function Merchant({
  profiles,
  forms,
  suite,
  rev,
  busy,
  run
}: Actions & { profiles: Listing[]; forms: { id: string; name: string }[]; suite: boolean; rev: number }) {
  const [id, setId] = useState(''),
    [title, setTitle] = useState(''),
    [description, setDescription] = useState(''),
    [category, setCategory] = useState(''),
    [services, setServices] = useState(''),
    [form, setForm] = useState(''),
    [inbox, setInbox] = useState<Review[]>([]),
    [bench, setBench] = useState<Bench[]>([]),
    [place, setPlace] = useState(''),
    [insight, setInsight] = useState(''),
    [error, setError] = useState(''),
    [drafts, setDrafts] = useState<Record<string, string>>({}),
    [tone, setTone] = useState('friendly');
  const p = profiles.find((v) => v.id === id) ?? profiles[0];
  useEffect(() => {
    if (p) {
      setTitle(p.name);
      setDescription(p.description ?? '');
      setCategory(p.categories[0] ?? '');
      setServices(p.services.join('\n'));
      setForm(p.bookingFormId ?? forms[0]?.id ?? '');
    }
  }, [p?.id, p?.revision, forms]);
  useEffect(() => {
    if (!p || !suite || p.state !== 'verified') {
      setInbox([]);
      setBench([]);
      return;
    }
    let live = true;
    graph<{ merchantReviews: Review[]; merchantBenchmarks: Bench[] }>(
      'query($id:ID!){merchantReviews(profileId:$id){id author rating body draft reply} merchantBenchmarks(profileId:$id){id name rating reviews}}',
      { id: p.id }
    )
      .then((x) => {
        if (live) {
          setInbox(x.merchantReviews);
          setBench(x.merchantBenchmarks);
          setDrafts(Object.fromEntries(x.merchantReviews.map((r) => [r.id, r.draft ?? r.reply ?? ''])));
        }
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [p?.id, p?.state, suite, rev]);
  return (
    <section className="studio-panel">
      <h2>Google Business Profile</h2>
      {error && <p role="alert">{error}</p>}
      <button
        className="secondary"
        disabled={busy}
        onClick={() =>
          run(async () => {
            const v = await graph<{ startMerchantConsent: { url: string } }>(
              'mutation{startMerchantConsent{url}}'
            );
            location.assign(v.startMerchantConsent.url);
          }, 'Opening Google consent.')
        }
      >
        Connect a merchant listing
      </button>
      <NewListing busy={busy} run={run} />
      {p && (
        <>
          <label>
            Business profile
            <select value={p.id} onChange={(e) => setId(e.target.value)}>
              {profiles.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name} · {x.state}
                </option>
              ))}
            </select>
          </label>
          {p.state === 'pending' && (
            <div>
              <p>Google verification is pending for this listing.</p>
              {p.localPending && (
                <button
                  disabled={busy}
                  onClick={() =>
                    run(
                      () => graph('mutation($id:ID!){confirmLocalMerchant(id:$id){id}}', { id: p.id }),
                      'Local provider verified the listing.'
                    )
                  }
                >
                  Simulate Google verification
                </button>
              )}
            </div>
          )}
          {p.state === 'verified' && suite && <MerchantPhotos id={p.id} rev={rev} busy={busy} run={run} />}
          <fieldset disabled={p.state !== 'verified'}>
            <legend>Business information</legend>
            <label>
              Business name
              <input value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label>
              Profile description
              <textarea value={description} onChange={(e) => setDescription(e.target.value)} />
            </label>
            <label>
              Google primary category ID
              <input
                value={category}
                placeholder="categories/gcid:landscaper"
                onChange={(e) => setCategory(e.target.value)}
              />
            </label>
            <label>
              Services, one per line
              <textarea value={services} onChange={(e) => setServices(e.target.value)} />
            </label>
            <button
              className="primary"
              disabled={busy || !title || !description || !category}
              onClick={() =>
                run(
                  () =>
                    mutate('saveMerchantDetails', 'MerchantDetailsInput', {
                      profileId: p.id,
                      expectedRevision: p.revision,
                      title,
                      description,
                      category,
                      services: services
                        .split('\n')
                        .map((x) => x.trim())
                        .filter(Boolean)
                    }),
                  'Google business details submitted.'
                )
              }
            >
              Submit business details
            </button>
          </fieldset>
          {forms.length > 0 && (
            <fieldset>
              <legend>Appointments on Google</legend>
              <label>
                Published scheduling form
                <select value={form} onChange={(e) => setForm(e.target.value)}>
                  {forms.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="secondary"
                disabled={busy || !form}
                onClick={() =>
                  run(
                    () =>
                      mutate('linkMerchantForm', 'MerchantBookingInput', { profileId: p.id, formId: form }),
                    'Google scheduling link updated.'
                  )
                }
              >
                Link booking form
              </button>
            </fieldset>
          )}
          {suite && (
            <>
              <fieldset>
                <legend>Customer reviews</legend>
                <div className="studio-row">
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={() =>
                      run(
                        () => mutate('syncMerchantReviews', 'MerchantSyncInput', { profileId: p.id }),
                        'Google review inbox refreshed.'
                      )
                    }
                  >
                    Refresh reviews
                  </button>
                  <label>
                    Reply style
                    <select value={tone} onChange={(e) => setTone(e.target.value)}>
                      {['friendly', 'professional', 'energetic'].map((v) => (
                        <option key={v}>{v}</option>
                      ))}
                    </select>
                  </label>
                </div>
                {inbox.map((r) => (
                  <article key={r.id}>
                    <strong>
                      {r.author} · {r.rating}/5
                    </strong>
                    <p>{r.body}</p>
                    <label>
                      Response
                      <textarea
                        maxLength={1024}
                        value={drafts[r.id] ?? ''}
                        onChange={(e) => setDrafts((d) => ({ ...d, [r.id]: e.target.value }))}
                      />
                    </label>
                    <div className="studio-row">
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() =>
                          run(
                            () =>
                              mutate('respondMerchantReview', 'MerchantResponseInput', {
                                reviewId: r.id,
                                tone,
                                publish: false
                              }),
                            'Review reply drafted.'
                          )
                        }
                      >
                        Suggest response
                      </button>
                      <button
                        className="primary"
                        disabled={busy || !drafts[r.id]?.trim()}
                        onClick={() =>
                          run(
                            () =>
                              mutate('respondMerchantReview', 'MerchantResponseInput', {
                                reviewId: r.id,
                                body: drafts[r.id],
                                publish: true
                              }),
                            'Reply published to Google.'
                          )
                        }
                      >
                        Publish response
                      </button>
                    </div>
                    {r.reply && <small>Published reply · {r.reply}</small>}
                  </article>
                ))}
              </fieldset>
              <fieldset>
                <legend>Local competitors</legend>
                <label>
                  Google place ID
                  <input value={place} onChange={(e) => setPlace(e.target.value)} />
                </label>
                <button
                  className="secondary"
                  disabled={busy || !place}
                  onClick={() =>
                    run(
                      () =>
                        mutate('compareMerchant', 'MerchantCompareInput', {
                          profileId: p.id,
                          placeId: place
                        }),
                      'Competitor benchmark refreshed.'
                    )
                  }
                >
                  Collect benchmark
                </button>
                {bench.length > 0 && (
                  <>
                    <table>
                      <thead>
                        <tr>
                          <th>Business</th>
                          <th>Rating</th>
                          <th>Reviews</th>
                        </tr>
                      </thead>
                      <tbody>
                        {bench.map((x) => (
                          <tr key={x.id}>
                            <td>{x.name}</td>
                            <td>{x.rating}</td>
                            <td>{x.reviews}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <button
                      className="secondary"
                      onClick={() =>
                        run(
                          async () =>
                            setInsight(
                              (
                                await graph<{ merchantInsights: string }>(
                                  'query($id:ID!){merchantInsights(profileId:$id)}',
                                  { id: p.id }
                                )
                              ).merchantInsights
                            ),
                          'Comparison ready.'
                        )
                      }
                    >
                      Compare performance
                    </button>
                    {insight && <p>{insight}</p>}
                  </>
                )}
              </fieldset>
            </>
          )}
        </>
      )}
    </section>
  );
}
