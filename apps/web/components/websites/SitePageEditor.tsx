'use client';
import { useEffect, useState } from 'react';
import type { Page, Release, Section, Sources } from './model';
type Props = {
  release: Release;
  page: Page;
  sources: Sources;
  busy: boolean;
  save: (op: string, type: string, values: Record<string, unknown>) => Promise<void>;
  upload: (file: File, alt: string) => Promise<string>;
};
export function SitePageEditor({ release, page, sources, busy, save, upload }: Props) {
  const [sections, setSections] = useState<Section[]>(page.sections),
    [title, setTitle] = useState(page.title),
    [desc, setDesc] = useState(page.description),
    [kind, setKind] = useState('text'),
    [photoAlt, setPhotoAlt] = useState(''),
    [err, setErr] = useState('');
  useEffect(() => {
    setSections(page.sections);
    setTitle(page.title);
    setDesc(page.description);
  }, [page, release.version]);
  const patch = (n: number, value: Partial<Section>) =>
    setSections((v) => v.map((s, idx) => (idx === n ? { ...s, ...value } : s)));
  function reorder(index: number, delta: number) {
    setSections((rows) => {
      const next = [...rows];
      [next[index], next[index + delta]] = [next[index + delta], next[index]];
      return next;
    });
  }
  return (
    <div className="site-edit">
      <h2>{page.nav}</h2>
      <fieldset disabled={busy || release.state !== 'draft'}>
        <legend>Search results</legend>
        <label>
          Page title
          <input value={title} maxLength={160} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          Meta description
          <textarea maxLength={400} value={desc} onChange={(e) => setDesc(e.target.value)} />
        </label>
        <button
          onClick={() =>
            save('editPageMetadata', 'SiteMetadata', { pageId: page.id, title, description: desc })
          }
        >
          Save search metadata
        </button>
      </fieldset>
      <fieldset disabled={busy || release.state !== 'draft'}>
        <legend>Page sections</legend>
        {err && <p role="alert">{err}</p>}
        {sections.map((s, n) => (
          <article key={n} className="site-section-editor">
            <header>
              <strong>{s.kind}</strong>
              <div>
                <button title="Move section up" disabled={!n} onClick={() => reorder(n, -1)}>
                  ↑
                </button>
                <button
                  title="Move section down"
                  disabled={n === sections.length - 1}
                  onClick={() => reorder(n, 1)}
                >
                  ↓
                </button>
                <button onClick={() => setSections((v) => v.filter((_s, j) => j !== n))}>Remove</button>
              </div>
            </header>
            <label>
              Heading
              <input value={s.heading ?? ''} onChange={(e) => patch(n, { heading: e.target.value })} />
            </label>
            <label>
              Text
              <textarea value={s.body ?? ''} onChange={(e) => patch(n, { body: e.target.value })} />
            </label>
            {['faq', 'cards', 'testimonials', 'showcase'].includes(s.kind) && (
              <div>
                {(s.items ?? []).map((it, j) => (
                  <div key={j}>
                    <label>
                      Entry title
                      <input
                        value={it.title}
                        onChange={(e) =>
                          patch(n, {
                            items: s.items!.map((v, k) => (k === j ? { ...v, title: e.target.value } : v))
                          })
                        }
                      />
                    </label>
                    <label>
                      Entry text
                      <textarea
                        value={it.body}
                        onChange={(e) =>
                          patch(n, {
                            items: s.items!.map((v, k) => (k === j ? { ...v, body: e.target.value } : v))
                          })
                        }
                      />
                    </label>
                    <button onClick={() => patch(n, { items: s.items!.filter((_v, k) => k !== j) })}>
                      Remove entry
                    </button>
                  </div>
                ))}
                <button onClick={() => patch(n, { items: [...(s.items ?? []), { title: '', body: '' }] })}>
                  Add entry
                </button>
              </div>
            )}
            {s.kind === 'gallery' && (
              <div>
                {s.images?.map((im) => (
                  <div key={im.id}>
                    {im.alt}
                    <button onClick={() => patch(n, { images: s.images!.filter((x) => x.id !== im.id) })}>
                      Remove image
                    </button>
                  </div>
                ))}
                <label>
                  Image description
                  <input value={photoAlt} onChange={(e) => setPhotoAlt(e.target.value)} />
                </label>
                <label>
                  Add image
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      try {
                        const alt = photoAlt.trim() || file.name;
                        const id = await upload(file, alt);
                        patch(n, { images: [...(s.images ?? []), { id, alt }] });
                      } catch (ex) {
                        setErr((ex as Error).message);
                      }
                    }}
                  />
                </label>
              </div>
            )}
            {s.kind === 'form' && (
              <label>
                Published form
                <select value={s.formId ?? ''} onChange={(e) => patch(n, { formId: e.target.value })}>
                  <option value="">Choose a form</option>
                  {sources.forms.map((f) => (
                    <option value={f.id} key={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {s.kind === 'reviews' && (
              <div>
                {sources.reviews.length === 0 && (
                  <p>Connect a verified Google Business Profile to select reviews.</p>
                )}
                {sources.reviews.map((v) => (
                  <label key={v.id}>
                    <input
                      type="checkbox"
                      checked={s.reviewIds?.includes(v.id) ?? false}
                      onChange={(e) =>
                        patch(n, {
                          reviewIds: e.target.checked
                            ? [...(s.reviewIds ?? []), v.id]
                            : (s.reviewIds ?? []).filter((x) => x !== v.id)
                        })
                      }
                    />
                    {v.author} · {v.rating}/5 · {v.body}
                  </label>
                ))}
              </div>
            )}
            <label>
              Button destination
              <select
                value={s.button?.page ?? ''}
                onChange={(e) =>
                  patch(n, {
                    button: e.target.value
                      ? { label: s.button?.label ?? 'Learn more', page: e.target.value }
                      : undefined
                  })
                }
              >
                <option value="">No button</option>
                {release.pages.map((pg) => (
                  <option key={pg.id} value={pg.slug}>
                    {pg.nav}
                  </option>
                ))}
              </select>
            </label>
            {s.button && (
              <label>
                Button label
                <input
                  value={s.button.label}
                  onChange={(e) => patch(n, { button: { ...s.button!, label: e.target.value } })}
                />
              </label>
            )}
          </article>
        ))}
        <label>
          New section
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            {[
              'hero',
              'cards',
              'text',
              'gallery',
              'faq',
              'banner',
              'testimonials',
              'form',
              'reviews',
              'showcase'
            ].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <button onClick={() => setSections((v) => [...v, { kind }])}>Add section</button>{' '}
        <button onClick={() => save('editSiteSections', 'SiteSections', { pageId: page.id, sections })}>
          Save sections
        </button>
      </fieldset>
    </div>
  );
}
