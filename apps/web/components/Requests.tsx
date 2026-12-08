'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { requestHref, type RequestBucket } from '../lib/request-inbox';
import { useEffect, useState, useTransition } from 'react';
import { requestFields, type RequestRow } from '../lib/models';
import { graph, message, titleCase } from '../lib/staff';
import { useWorkspace } from './WorkspaceContext';
import { Alert, Icon } from './ui';
import { Review } from './Review';
import { useWebLocale } from './WebLocale';
export function Requests({ selectedId, bucket }: { selectedId?: string; bucket: RequestBucket }) {
  const { t, locale } = useWebLocale();
  const router = useRouter();
  const [opening, startOpening] = useTransition();
  const navigate = (href: string) => startOpening(() => router.push(href));
  const { role } = useWorkspace();
  const [rows, setRows] = useState<RequestRow[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [more, setMore] = useState(false),
    [busy, setBusy] = useState(true),
    [error, setError] = useState(''),
    [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    graph<{ intakeRequests: RequestRow[] }>(
      `query Queue($afterId:ID,$bucket:String){intakeRequests(limit:26,afterId:$afterId,bucket:$bucket){${requestFields}}}`,
      { afterId: cursor, bucket },
    )
      .then((r) => {
        if (active) {
          setRows((old) =>
            cursor ? [...old, ...r.intakeRequests.slice(0, 25)] : r.intakeRequests.slice(0, 25),
          );
          setMore(r.intakeRequests.length > 25);
        }
      })
      .catch((e) => {
        if (active) setError(message(e));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [cursor, attempt, bucket]);
  const openId = selectedId ?? rows[0]?.id;
  return (
    <section className={'office-requests' + (selectedId ? ' has-selection' : '')}>
      <header className="office-heading">
        <div>
          <h1>{t('Requests')}</h1>
          <p>{t('Review incoming work and book the next step.')}</p>
        </div>
        <div className="actions">
          <Link className="primary" href="/requests/new">{t('+ New request')}</Link>
          <Link className="secondary" href="/requests/ai">
            {t('Request automation and alerts')}
          </Link>
          {['owner', 'admin'].includes(role) && (
            <Link className="primary" href="/forms">
              {t('Manage booking forms')}
            </Link>
          )}
        </div>
      </header>
      <div className="office-filters" aria-label={t('Request status')}>
        {([
          ['all', 'All'],
          ['open', 'Open'],
          ['handled', 'Handled'],
        ] as const).map(([key, label]) => (
          <button
            type="button"
            key={key}
            aria-pressed={bucket === key}
            onClick={() => navigate(requestHref(key))}
            disabled={bucket === key}
          >
            {t(label)}
          </button>
        ))}
      </div>
      <Alert>{t(error)}</Alert>
      {error && (
        <button className="secondary" onClick={() => retry((n) => n + 1)}>
          {t('Retry')}
        </button>
      )}
      <div className="request-split">
        <div className="request-stack" aria-busy={busy}>
          <nav className="request-queue" aria-label={t('Request inbox')}>
            {rows.map((r) => (
              <Link
                href={requestHref(bucket, r.id)}
                key={r.id}
                aria-current={r.id === openId ? 'true' : undefined}
                onNavigate={(event) => {
                  event.preventDefault();
                  navigate(requestHref(bucket, r.id));
                }}
              >
                <strong>{r.summary}</strong>
                <small>
                  {t(titleCase(r.status))} ·{' '}
                  <time dateTime={r.createdAt}>
                    {new Date(r.createdAt).toLocaleDateString(locale, { month: 'short', day: 'numeric' })}
                  </time>
                </small>
              </Link>
            ))}
          </nav>
          {busy && (
            <p className="empty" role="status">
              {t('Loading requests…')}
            </p>
          )}
          {!busy && !error && !rows.length && (
            <div className="empty">
              <h3>{t(bucket === 'all' ? 'No requests yet' : 'No requests in this view')}</h3>
            </div>
          )}
          {!busy && !error && more && rows.length > 0 && (
            <button className="secondary more" onClick={() => setCursor(rows[rows.length - 1].id)}>
              {t('Load more requests')}
            </button>
          )}
        </div>
        {openId && (
          <article className="request-reader fw-card" inert={opening} aria-busy={opening}>
            <Link className="request-back" href={requestHref(bucket)}>
              <Icon name="back" />
              {t('Request inbox')}
            </Link>
            <Review
              key={openId}
              embedded
              id={openId}
              onChange={() => {
                setCursor(null);
                retry((n) => n + 1);
              }}
            />
          </article>
        )}
      </div>
    </section>
  );
}
