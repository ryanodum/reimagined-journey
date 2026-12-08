import { brandColor } from './brand-color';
import type { CSSProperties } from 'react';
import { SiteChat } from './site-chat';
import { VisitConsent } from './visit-consent';
export interface PublicPage {
  canonicalHost:string;
  phone?:string|null;
  bookingPage?:string|null;
  revision: number;
  theme: { accent: string; businessName: string; font: string; logoId?: string };
  slug: string;
  pageTitle: string;
  pageDescription: string;
  chatEnabled: boolean;
  navigation: { slug: string; label: string; parentSlug: string | null }[];
  sections: {
    kind: string;
    heading?: string;
    body?: string;
    items?: { title: string; body: string }[];
    images?: { id: string; alt: string }[];
    button?: { label: string; page: string };
    form?: { name: string; token: string } | null;
    reviews?: { id: string; author: string; rating: number; body: string }[];
  }[];
}
export function PublishedSite({
  data,
  host,
  prefix,
  preview,
}: {
  data: PublicPage;
  host: string;
  prefix: string;
  preview?: string;
}) {
  const pageLink = (slug: string) => prefix + (slug === 'home' ? '/' : '/' + encodeURIComponent(slug)),
    image = (id: string) =>
      preview
        ? '/api/staff/websites/' + preview + '/' + encodeURIComponent(id)
        : '/api/site/' + encodeURIComponent(host) + '/images/' + encodeURIComponent(id);
  const bookingUrl=data.bookingPage ? pageLink(data.bookingPage)+'#booking' :
    data.phone ? 'tel:'+data.phone.replace(/[^\d+]/g,'') : null;
  return (
    <main
      className={'published-site font-' + data.theme.font}
      style={brandColor(data.theme.accent) as CSSProperties}
    >
      <header className="published-head">
        <a href={pageLink('home')} className="site-wordmark">
          {data.theme.logoId && <img src={image(data.theme.logoId)} alt="" />}
          {data.theme.businessName}
        </a>
        {data.phone && <a href={'tel:'+data.phone.replace(/[^\d+]/g,'')}>Call {data.phone}</a>}
        {bookingUrl && <a className="site-action" href={bookingUrl}>Book Now</a>}
        <Navigation pages={data.navigation} selected={data.slug} href={pageLink} />
      </header>
      <article>
        {data.sections.map((section, index) => {
          const title = section.heading ?? (section.kind === 'form' ? section.form?.name : undefined);
          return (
            <section key={index} id={section.form && data.sections.findIndex(s=>s.form)===index ? 'booking' : undefined} className={'published-block section-' + section.kind}>
              {title && (index === 0 ? <h1>{title}</h1> : <h2>{title}</h2>)}
              {section.body && <p className="site-paragraph">{section.body}</p>}
              {!!section.items?.length &&
                (section.kind === 'faq' ? (
                  section.items.map((it, n) => (
                    <details key={n}>
                      <summary>{it.title}</summary>
                      <p>{it.body}</p>
                    </details>
                  ))
                ) : (
                  <div className="site-service-list">
                    {section.items.map((it, n) => (
                      <div key={n}>
                        <h3>{it.title}</h3>
                        <p>{it.body}</p>
                      </div>
                    ))}
                  </div>
                ))}
              {!!section.images?.length && (
                <div className="site-gallery">
                  {section.images.map((im, n) => (
                    <img key={n} src={image(im.id)} alt={im.alt} loading="lazy" />
                  ))}
                </div>
              )}
              {section.reviews?.map((v) => (
                <blockquote key={v.id}>
                  <span aria-label={v.rating + ' out of five'}>{'★'.repeat(v.rating)}</span>
                  <p>{v.body}</p>
                  <cite>{v.author}</cite>
                </blockquote>
              ))}
              {preview && section.form && <p>{section.form.name}</p>}
              {!preview && section.form && (
                <iframe
                  loading="lazy"
                  className="site-intake"
                  title={section.form.name}
                  src={
                    '/book/' +
                    encodeURIComponent(section.form.token) +
                    '?embedded=1&utm_source=website&utm_medium=embedded&utm_campaign=' +
                    encodeURIComponent(host)
                  }
                />
              )}
              {section.button && (
                <a className="site-action" href={pageLink(section.button.page)}>
                  {section.button.label}
                </a>
              )}
            </section>
          );
        })}
      </article>
      {!preview && data.chatEnabled && (
        <SiteChat host={host} forms={data.sections.flatMap((s) => (s.form ? [s.form] : []))} />
      )}
      <footer>
        {data.theme.businessName}
        {!preview && (
          <VisitConsent
            host={host}
            slug={data.slug}
            forms={data.sections.flatMap((s) => (s.form ? [s.form.token] : []))}
          />
        )}
        <a href={pageLink('home')}>Home</a>
      </footer>
    </main>
  );
}

function Navigation({
  pages,
  selected,
  href
}: {
  pages: PublicPage['navigation'];
  selected: string;
  href: (slug: string) => string;
}) {
  const items = (parent: string | null): React.ReactNode =>
    pages
      .filter((n) => n.parentSlug === parent)
      .map((n) => (
        <li key={n.slug}>
          <a aria-current={n.slug === selected ? 'page' : undefined} href={href(n.slug)}>
            {n.label}
          </a>
          {pages.some((c) => c.parentSlug === n.slug) && (
            <details>
              <summary aria-label={'Pages under ' + n.label}>▾</summary>
              <ul>{items(n.slug)}</ul>
            </details>
          )}
        </li>
      ));
  return (
    <nav aria-label="Website navigation">
      <ul className="public-nav-root">{items(null)}</ul>
    </nav>
  );
}
