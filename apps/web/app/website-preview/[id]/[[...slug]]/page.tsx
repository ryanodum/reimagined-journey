'use client';
import { use, useState, useEffect } from 'react';
import { PublishedSite } from '../../../../../sites/components/published-site';
import '../../../../../sites/app/site.css';
import { usePanelQuery } from '../../../../components/enterprise-forms';
import { full, type Page, type Release, type Sources } from '../../../../components/websites/model';
export default function Preview({ params }: { params: Promise<{ id: string; slug?: string[] }> }) {
  const { id, slug } = use(params);
  const { data, error } = usePanelQuery<{ previewSiteRelease: Release; websiteEmbedOptions: Sources }>(
    'query($id:ID!){previewSiteRelease(id:$id){' + full + '} websiteEmbedOptions}',
    { id },
  );
  const [draft, setDraft] = useState<Pick<Page, 'title' | 'description' | 'sections'> & { slug: string }>();
  const slugKey = slug?.[0] ?? 'home';
  useEffect(() => {
    function receive(event: MessageEvent) {
      const m = event.data;
      if (
        event.source === window.parent &&
        event.origin === location.origin &&
        m?.type === 'site-page-draft' &&
        m.release === id &&
        m.slug === slugKey &&
        Array.isArray(m.sections)
      )
        setDraft(m);
    }
    window.addEventListener('message', receive);
    if (window.parent !== window) window.parent.postMessage('site-preview-ready', location.origin);
    return () => window.removeEventListener('message', receive);
  }, [id, slugKey]);
  if (!data) return <p role="status">{error || 'Loading preview…'}</p>;
  const r = data.previewSiteRelease,
    sources = data.websiteEmbedOptions,
    saved = r.pages.find((v) => v.slug === slugKey),
    p = saved && draft?.slug === slugKey ? { ...saved, ...draft } : saved;
  if (!p) return <p>Page unavailable.</p>;
  return (
    <PublishedSite
      host={r.subdomain}
      preview={id}
      prefix={'/website-preview/' + id}
      data={{
        canonicalHost: r.subdomain,
        revision: r.revision,
        theme: r.theme,
        slug: p.slug,
        pageTitle: p.title,
        pageDescription: p.description,
        chatEnabled: false,
        navigation: r.pages.map((v) => ({
          slug: v.slug,
          label: v.nav,
          parentSlug: r.pages.find((parent) => parent.id === v.parentId)?.slug ?? null,
        })),
        sections: p.sections.map((s) => ({
          ...s,
          reviews: s.autoReviews
            ? sources.reviews.slice(0, 6)
            : sources.reviews.filter((v) => s.reviewIds?.includes(v.id)),
          form: s.formId
            ? { name: sources.forms.find((f) => f.id === s.formId)?.name ?? 'Booking form', token: '' }
            : null,
        })),
      }}
    />
  );
}
