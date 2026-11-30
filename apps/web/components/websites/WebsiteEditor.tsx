'use client';
import { useEffect, useState } from 'react';
import { graph } from '../../lib/staff';
import { full, list, type Release, type Sources } from './model';
import { SitePageEditor } from './SitePageEditor';
import { SiteDomains } from './SiteDomains';
import './website.css';
export function WebsiteEditor({ suffix, sitesOrigin }: { suffix: string; sitesOrigin: string }) {
  const [releases, all] = useState<Release[]>([]),
    [release, set] = useState<Release | null>(null),
    [pageId, pg] = useState(''),
    [tab, view] = useState('Pages'),
    [error, err] = useState(''),
    [status, say] = useState(''),
    [busy, b] = useState(false),
    [loaded,setLoaded] = useState(false),
    [sources, src] = useState<Sources>({ forms: [], reviews: [] }),
    [story, st] = useState(''),
    [sub, ss] = useState(''),
    [service, sv] = useState(''),
    [newPage, np] = useState(''),
    [size, setSize] = useState('desktop');
  const page = release?.pages.find((p) => p.id === pageId) ?? release?.pages[0];
  const load = async () =>
    all((await graph<{ siteWorkspace: Release[] }>('{siteWorkspace{' + list + '}}')).siteWorkspace);
  async function select(id: string) {
    const r = (
      await graph<{ previewSiteRelease: Release }>(
        'query($id:ID!){previewSiteRelease(id:$id){' + full + '}}',
        { id }
      )
    ).previewSiteRelease;
    set(r);
    if (!r.pages.some((x) => x.id === pageId)) pg(r.pages[0]?.id ?? '');
  }
  useEffect(() => {
    (async () => {
      const data = await graph<{ siteWorkspace: Release[]; websiteEmbedOptions: Sources }>(
        '{siteWorkspace{' + list + '} websiteEmbedOptions}'
      );
      all(data.siteWorkspace);
      src(data.websiteEmbedOptions);
      if (data.siteWorkspace[0]) await select(data.siteWorkspace[0].id); setLoaded(true);
    })().catch((e) => err(e.message));
  }, []);
  async function run(task: () => Promise<void>) {
    b(true);
    err('');
    say('');
    try {
      await task();
    } catch (e) {
      err((e as Error).message);
    } finally {
      b(false);
    }
  }
  async function operation(op: string, type: string, i: Record<string, unknown>) {
    const result = await graph<Record<string, Release>>(
      'mutation($i:' + type + '!){' + op + '(input:$i){' + full + '}}',
      { i }
    );
    set(result[op]);
    say(op === 'submitSiteForPublication' ? 'Submitted for publication review.' : 'Saved.');
    await load();
  }
  async function save(op: string, type: string, values: Record<string, unknown>) {
    if (release)
      await run(() =>
        operation(op, type, {
          commandId: crypto.randomUUID(),
          releaseId: release.id,
          expectedVersion: release.version,
          ...values
        })
      );
  }
  async function upload(file: File, alt: string) {
    if (file.size > 2_000_000) throw Error('Choose an image smaller than 2 MB.');
    const base64 = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onerror = reject;
      r.onload = () => resolve(String(r.result).split(',')[1]);
      r.readAsDataURL(file);
    });
    return (
      await graph<{ uploadSiteImage: string }>('mutation($i:SiteImage!){uploadSiteImage(input:$i)}', {
        i: { commandId: crypto.randomUUID(), releaseId: release!.id, alt, base64 }
      })
    ).uploadSiteImage;
  }
  const nav = () => release!.pages.map(({ id, parentId, nav, slug }) => ({ id, parentId, nav, slug }));
  const goto = (id: string) => run(() => select(id));
  return (
    <main className="website-workbench">
      <header>
        <h1>Website</h1>
        <button
          disabled={busy||!loaded}
          onClick={() => {
            set(null);
            view('Pages');
            say('');
          }}
        >
          Generate a site
        </button>
      </header>
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
      {releases.length > 0 && (
        <label>
          Website revision
          <select value={release?.id ?? ''} onChange={(e) => goto(e.target.value)}>
            <option value="" disabled>
              Choose a revision
            </option>
            {releases.map((r) => (
              <option value={r.id} key={r.id}>
                {r.subdomain} · revision {r.revision} · {r.state}
              </option>
            ))}
          </select>
        </label>
      )}
      {!release ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              await operation('generateBusinessSite', 'SiteGeneration', {
                commandId: crypto.randomUUID(),
                subdomain: sub,
                story,
                serviceNames: service
                  .split('\n')
                  .map((v) => v.trim())
                  .filter(Boolean)
              });
              view('Pages');
            });
          }}
        >
          <h2>Generate your website</h2>
          <label>
            Business story
            <textarea value={story} maxLength={1000} onChange={(e) => st(e.target.value)} required />
          </label>
          <small>{story.length} / 1,000</small>
          <label>
            Subdomain
            <input value={sub} required pattern="[a-z0-9-]+" onChange={(e) => ss(e.target.value)} />
          </label>
          <small>
            {sub || 'your-business'}.{suffix}
          </small>
          <label>
            Services, one per line
            <textarea value={service} onChange={(e) => sv(e.target.value)} />
          </label>
          <button disabled={busy||!loaded}>Generate draft</button>
        </form>
      ) : (
        <>
          <div className="site-toolbar">
            <span>
              Revision {release.revision} · {release.state}
            </span>
            {release.state === 'draft' ? (
              <button disabled={busy||!loaded} onClick={() => save('submitSiteForPublication', 'SiteRevision', {})}>
                Submit for review
              </button>
            ) : (
              <button
                disabled={busy||!loaded}
                onClick={() =>
                  run(async () => {
                    const r = await graph<{ forkSiteRevision: Release }>(
                      'mutation($c:ID!,$r:ID!){forkSiteRevision(commandId:$c,releaseId:$r){' + full + '}}',
                      { c: crypto.randomUUID(), r: release.id }
                    );
                    set(r.forkSiteRevision);
                    await load();
                  })
                }
              >
                Edit a new draft
              </button>
            )}
            <button
              disabled={busy||!loaded}
              onClick={() =>
                run(async () => {
                  await select(release.id);
                  await load();
                })
              }
            >
              Refresh status
            </button>
            {release.state === 'live' && (
              <a
                href={
                  (process.env.NODE_ENV === 'production'
                    ? 'https://' + release.subdomain + '.' + suffix
                    : sitesOrigin.replace(/\/$/, '') + '/site/' + release.subdomain + '.' + suffix) + '/'
                }
              >
                Open website
              </a>
            )}
          </div>
          {release.reviewReason && <p>Review feedback · {release.reviewReason}</p>}
          <div className="site-tabs">
            {['Pages', 'Navigation', 'Brand', 'Preview', 'Domains'].map((v) => (
              <button aria-pressed={tab === v} onClick={() => view(v)} key={v}>
                {v}
              </button>
            ))}
          </div>
          {tab === 'Pages' && page && (
            <>
              <label>
                Page
                <select value={page.id} onChange={(e) => pg(e.target.value)}>
                  {release.pages.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.nav}
                    </option>
                  ))}
                </select>
              </label>
              <SitePageEditor
                page={page}
                release={release}
                sources={sources}
                busy={busy}
                save={save}
                upload={upload}
              />
            </>
          )}
          {tab === 'Navigation' && (
            <fieldset disabled={busy || release.state !== 'draft'}>
              <legend>Page navigation</legend>
              {release.pages.map((p, n) => (
                <div className="site-nav-editor" key={p.id}>
                  <strong>{p.nav}</strong>
                  <span>/{p.slug}</span>
                  <label>
                    Parent page
                    <select
                      disabled={p.slug === 'home'}
                      value={p.parentId ?? ''}
                      onChange={(e) => {
                        const pages = nav();
                        pages[n].parentId = e.target.value || null;
                        save('reorderSiteNavigation', 'SiteNavigation', { pages });
                      }}
                    >
                      <option value="">Top level</option>
                      {release.pages
                        .filter((x) => x.id !== p.id)
                        .map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.nav}
                          </option>
                        ))}
                    </select>
                  </label>
                  <button
                    disabled={!n}
                    onClick={() => {
                      const rows = nav();
                      [rows[n - 1], rows[n]] = [rows[n], rows[n - 1]];
                      save('reorderSiteNavigation', 'SiteNavigation', { pages: rows });
                    }}
                  >
                    Move up
                  </button>
                  {p.slug !== 'home' && (
                    <button
                      onClick={() => {
                        const pages = nav()
                          .filter((x) => x.id !== p.id)
                          .map((x) => ({ ...x, parentId: x.parentId === p.id ? null : x.parentId }));
                        save('reorderSiteNavigation', 'SiteNavigation', { pages });
                      }}
                    >
                      Remove page
                    </button>
                  )}
                </div>
              ))}
              <label>
                New page name
                <input value={newPage} onChange={(e) => np(e.target.value)} />
              </label>
              <button
                disabled={!newPage.trim()}
                onClick={() => {
                  save('reorderSiteNavigation', 'SiteNavigation', {
                    pages: [
                      ...nav(),
                      {
                        nav: newPage,
                        slug: newPage
                          .toLowerCase()
                          .replace(/[^a-z0-9]+/g, '-')
                          .replace(/^-|-$/g, '')
                      }
                    ]
                  });
                  np('');
                }}
              >
                Add page
              </button>
            </fieldset>
          )}
          {tab === 'Brand' && (
            <fieldset disabled={busy || release.state !== 'draft'}>
              <legend>Website appearance</legend>
              <label>
                Business name
                <input
                  value={release.theme.businessName}
                  onChange={(e) =>
                    set({ ...release, theme: { ...release.theme, businessName: e.target.value } })
                  }
                />
              </label>
              <label>
                Accent color
                <input
                  type="color"
                  value={release.theme.accent}
                  onChange={(e) => set({ ...release, theme: { ...release.theme, accent: e.target.value } })}
                />
              </label>
              <label>
                Typeface
                <select
                  value={release.theme.font}
                  onChange={(e) => set({ ...release, theme: { ...release.theme, font: e.target.value } })}
                >
                  <option value="serif">Serif</option>
                  <option value="sans">Sans serif</option>
                </select>
              </label>
              <label>
                Business logo
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    if (f) {
                      try {
                        const id = await upload(f, release.theme.businessName + ' logo');
                        set({ ...release, theme: { ...release.theme, logoId: id } });
                      } catch (e) {
                        err((e as Error).message);
                      }
                    }
                  }}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={release.chatEnabled}
                  onChange={(e) => set({ ...release, chatEnabled: e.target.checked })}
                />
                Enable website chat
              </label>
              <button
                onClick={() =>
                  save('editSiteTheme', 'SiteTheme', {
                    theme: release.theme,
                    chatEnabled: release.chatEnabled
                  })
                }
              >
                Save appearance
              </button>
            </fieldset>
          )}
          {tab === 'Preview' && page && (
            <section>
              <h2>Page preview</h2>
              <label>
                Page
                <select value={page.id} onChange={(e) => pg(e.target.value)}>
                  {release.pages.map((p) => (
                    <option value={p.id} key={p.id}>
                      {p.nav}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Viewport
                <select value={size} onChange={(e) => setSize(e.target.value)}>
                  <option value="desktop">Desktop</option>
                  <option value="mobile">Mobile</option>
                </select>
              </label>
              <div
                className="site-draft-frame"
                style={{
                  maxWidth: size === 'mobile' ? 390 : 980,
                  fontFamily: release.theme.font === 'serif' ? 'Georgia, serif' : 'inherit',
                  borderTopColor: release.theme.accent
                }}
              >
                {release.theme.logoId && (
                  <img
                    alt="Business logo"
                    src={'/api/staff/websites/' + release.id + '/' + release.theme.logoId}
                  />
                )}
                <strong>{release.theme.businessName}</strong>
                {page.sections.map((s, n) => (
                  <article key={n}>
                    <h2>{s.heading}</h2>
                    <p>{s.body}</p>
                    {s.items?.map((x, j) => (
                      <div key={j}>
                        <strong>{x.title}</strong>
                        <p>{x.body}</p>
                      </div>
                    ))}
                    {s.images?.map((i) => (
                      <img key={i.id} alt={i.alt} src={'/api/staff/websites/' + release.id + '/' + i.id} />
                    ))}
                    {s.reviewIds?.map((id) => {
                      const review = sources.reviews.find((v) => v.id === id);
                      return review ? (
                        <blockquote key={id}>
                          {review.body} · {review.author}
                        </blockquote>
                      ) : null;
                    })}
                    {s.formId && <p>{sources.forms.find((f) => f.id === s.formId)?.name}</p>}
                    {s.button && (
                      <button onClick={() => pg(release.pages.find((v) => v.slug === s.button!.page)!.id)}>
                        {s.button.label}
                      </button>
                    )}
                  </article>
                ))}
              </div>
            </section>
          )}
          {tab === 'Domains' && <SiteDomains release={release} />}
        </>
      )}
    </main>
  );
}
