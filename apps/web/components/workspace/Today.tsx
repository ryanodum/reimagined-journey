'use client';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { graph, message, StaffTransportError } from '../../lib/staff';
import { useWebLocale } from '../WebLocale';
import { OfficeIcon, initials, type OfficeGlyph } from './OfficeIcon';
import { useOffice } from './OfficeContext';

type Crew = {
  id: string;
  name: string;
  current: string | null;
  status: 'done' | 'inProgress' | 'late' | 'upcoming';
  done: number;
  total: number;
};
type Work = {
  done: number;
  inProgress: number;
  late: number;
  upcoming: number;
  people: number;
  crew: Crew[];
  tomorrow: number;
  unassigned: number;
  showTimers: boolean;
};
type Setup = {
  tenantId: string;
  business: boolean;
  pricebook: boolean;
  clients: boolean;
  reviews: boolean;
  accounting: boolean;
  mobile: boolean;
  stripePayments: boolean;
  firstWork: boolean;
  completedSteps: number;
  totalSteps: number;
};
type Data = {
  profitFlags:{id:string;title:string;marginBps:number}[];
  day: string;
  tomorrowDay: string;
  hour: number;
  work: Work | null;
  moneyCount: number | null;
  money: { currency: string; invoiced: string; collected: string; owed: string }[] | null;
  requests: number | null;
  quotes: number | null;
  overdue: number | null;
  timesheets: number | null;
  setup: Setup | null;
};
const query =
  'query OfficeToday($crewOffset:Int!,$moneyOffset:Int!){staffWorkspaceHome(crewLimit:25,crewOffset:$crewOffset,moneyLimit:5,moneyOffset:$moneyOffset){profitFlags{id title marginBps} moneyCount day tomorrowDay hour requests quotes overdue timesheets setup{business pricebook clients reviews accounting mobile stripePayments firstWork completedSteps totalSteps tenantId} work{done inProgress late upcoming people tomorrow unassigned showTimers crew{id name current status done total}} money{currency invoiced collected owed}}}';
const stages = ['done', 'inProgress', 'late', 'upcoming'] as const;
const label = { done: 'Done', inProgress: 'In progress', late: 'Past due', upcoming: 'Coming up' };
const setupSteps = [
  { key: 'business', href: '/settings/regional', en: 'Business details', es: 'Datos del negocio',
    action: 'Check your region, currency and time zone', accion: 'Revisa tu región, moneda y zona horaria', minutes: 1 },
  { key: 'clients', href: '/clients', en: 'Clients and CSV import', es: 'Clientes e importación CSV',
    action: 'Add a customer and service address', accion: 'Añade un cliente y su dirección de servicio', minutes: 2 },
  { key: 'pricebook', href: '/pricebook', en: 'Pricebook', es: 'Lista de precios',
    action: 'Price your most common service', accion: 'Pon precio a tu servicio más solicitado', minutes: 1 },
  { key: 'stripePayments', href: '/settings/payments', en: 'Stripe Connect payments', es: 'Pagos con Stripe Connect',
    action: 'Connect your shop to Stripe', accion: 'Conecta tu negocio con Stripe', minutes: 2 },
  { key: 'reviews', href: '/marketing/retention?tab=reviews', en: 'Google Review link', es: 'Enlace de reseñas de Google',
    action: 'Paste your Google Review link', accion: 'Pega tu enlace de reseñas de Google', minutes: 1 },
  { key: 'accounting', href: '/settings/accounting', en: 'QuickBooks Online', es: 'QuickBooks Online',
    action: 'Connect your accounting company', accion: 'Conecta tu empresa de contabilidad', minutes: 1 },
  { key: 'mobile', href: '/help/mobile-offline', en: 'Fieldwork mobile app', es: 'Aplicación móvil Fieldwork',
    action: 'Set up your phone for the first visit', accion: 'Prepara tu teléfono para la primera visita', minutes: 1 },
  { key: 'firstWork', href: '/quotes', en: 'First quote or job', es: 'Primer presupuesto o trabajo',
    action: 'Create your first quote', accion: 'Crea tu primer presupuesto', minutes: 1 },
] as const;
function dateLabel(day: string, locale: string, opts: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat(locale, { ...opts, timeZone: 'UTC' }).format(new Date(day + 'T12:00:00Z'));
}
function amount(minor: string, currency: string, locale: string) {
  const n = BigInt(minor),
    showCents = n % 100n !== 0n,
    abs = n < 0n ? -n : n;
  const fmt = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: showCents ? 2 : 0,
    maximumFractionDigits: showCents ? 2 : 0,
  });
  return fmt
    .formatToParts(n < 0n && abs < 100n ? -0 : n / 100n)
    .map((p) => (p.type === 'fraction' ? String(abs % 100n).padStart(2, '0') : p.value))
    .join('');
}
function SetupView({ data, compact = false }: { data: Setup; compact?: boolean }) {
  const { locale, t } = useWebLocale();
  const es = locale === 'es';
  const storageKey = 'fieldwork.setup.' + data.tenantId + (compact ? '.card' : '.wizard');
  const complete = data.completedSteps === data.totalSteps;
  const [collapsed, setCollapsed] = useState(false);
  const [showTeam, setShowTeam] = useState(false);
  useEffect(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      setCollapsed(saved === null ? compact && complete : saved === 'true');
    } catch {
      setCollapsed(false);
    }
  }, [storageKey, compact, complete]);
  const toggle = () => {
    const value = !collapsed;
    setCollapsed(value);
    try { localStorage.setItem(storageKey, String(value)); } catch { /* The toggle still works in memory. */ }
  };
  const remaining = setupSteps.filter(step => !data[step.key]);
  const minutes = remaining.reduce((sum, step) => sum + step.minutes, 0);
  const title = es ? 'Configuración inicial en 10 minutos' : '10-Minute Launch Setup';
  const next = remaining[0];
  return <section className="office-card office-progress" aria-label={title}>
    <header className="office-panel-heading">
      <div>{compact ? <h2>{title}</h2> : <h1>{title}</h1>}
        {complete && <p role="status">{es ? 'Tu negocio está listo.' : 'Your shop is ready.'}</p>}
      </div>
      <button className="office-button" aria-expanded={!collapsed} onClick={toggle}>
        {collapsed ? (es ? 'Mostrar pasos' : 'Show steps') : (es ? 'Ocultar pasos' : 'Hide steps')}
      </button>
    </header>
    {!collapsed && <>
      <div className="office-setup-progress">
        <progress value={data.completedSteps} max={data.totalSteps} aria-label={t('Setup progress')} />
        <strong>{data.completedSteps} {es ? 'de' : 'of'} {data.totalSteps} {es ? 'pasos completados' : 'steps complete'}
          {!complete && <> · ~{minutes} {es ? 'min restantes' : 'min remaining'}</>}</strong>
      </div>
      {compact ? <div className="office-step-actions">
        {next && <Link href={next.href} className="office-button dark">{es ? next.accion : next.action}</Link>}
        <Link href="/today/setup" className="office-button">{t('Setup checklist')}</Link>
        {!data.clients && <Link href="/today?view=work">{t('View today')}</Link>}
      </div> : <>
        <ol style={{paddingInlineStart: '1.5rem'}}>{setupSteps.map(step => <li key={step.key} style={{marginBlock: '0.75rem'}}>
          <div className="office-card" style={{padding: '1rem'}}>
          <strong>{es ? step.es : step.en}</strong>
          {data[step.key] && <small> · ✓ {es ? 'Completado' : 'Complete'}</small>}
          <div className="actions" style={{marginTop: '0.5rem'}}>
            <Link className="office-button" href={step.href}>{es ? step.accion : step.action}</Link>
            {step.key === 'clients' && <Link href="/clients/tools">{es ? 'Importar CSV' : 'Import CSV'}</Link>}
            {step.key === 'pricebook' && <Link href="/pricebook">{es ? 'Lista de precios e importación CSV' : 'Pricebook & CSV import'}</Link>}
            {step.key === 'firstWork' && <>
              <Link href="/jobs/new">{es ? 'Crear un trabajo' : 'Create a job'}</Link>
              <Link href="/jobs/import">{es ? 'Importar trabajos históricos' : 'Import historical jobs'}</Link>
              <Link href="/settings/imports/invoices">{es ? 'Importar facturas históricas' : 'Import historical invoices'}</Link>
            </>}
          </div>
          </div>
        </li>)}</ol>
        <aside>
          <button aria-expanded={showTeam} className="office-button" onClick={() => setShowTeam(!showTeam)}>
            {t('Invite your crew')} ({es ? 'opcional' : 'optional'})
          </button>
          {showTeam && <Link href="/settings/team">{t('Team invitations')}</Link>}
        </aside>
      </>}
    </>}
    {!compact && <footer className="actions">
      <Link href="/support">{es ? '22 guías de ayuda' : '22 Help Guides'}</Link>
      <Link href="/settings/phone/routing">{es ? 'Configurar el correo electrónico y los SMS' : 'Email & SMS setup'}</Link>
      <Link href="/today?view=work">{t('View today')}</Link>
    </footer>}
  </section>;
}
export function Today({ setupOnly = false }: { setupOnly?: boolean; showWork?: boolean }) {
  const { t, locale } = useWebLocale(),
    { card, openNew } = useOffice();
  const [data, setData] = useState<Data | null>(null),
    [error, setError] = useState(''),
    [crewOffset, setCrewOffset] = useState(0),
    [moneyOffset, setMoneyOffset] = useState(0);
  const nextAllowed = useRef(0);
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    let nextRefresh = 0;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      if (!controller.signal.aborted && !document.hidden)
        timer = setTimeout(() => void refresh(), Math.max(0, nextRefresh - Date.now(), nextAllowed.current - Date.now()));
    };
    const refresh = async () => {
      if (controller.signal.aborted || pending || document.hidden) return;
      if (Date.now() < nextAllowed.current) { schedule(); return; }
      pending = true;
      try {
        const result = await graph<{staffWorkspaceHome:Data}>(query, {crewOffset,moneyOffset}, controller.signal);
        if (!controller.signal.aborted) {
          const updated = result.staffWorkspaceHome;
          setData(updated);
          setError('');
          if (crewOffset > 0 && crewOffset >= (updated.work?.people ?? 0)) setCrewOffset(0);
          if (moneyOffset > 0 && moneyOffset >= (updated.moneyCount ?? 0)) setMoneyOffset(0);
        }
        nextRefresh = Date.now() + 60000;
      } catch (e) {
        if (controller.signal.aborted) return;
        const transient = e instanceof StaffTransportError && (e.status === 0 || e.status === 429 || e.status >= 500);
        if (!transient) setData(null);
        setError(message(e));
        const wait = e instanceof StaffTransportError && e.status === 429
          ? Math.max(1000, e.retryAfterMs || 60000) : 60000;
        if (e instanceof StaffTransportError && e.status === 429) nextAllowed.current = Date.now() + wait;
        nextRefresh = Date.now() + wait;
      } finally {
        pending = false;
        schedule();
      }
    };
    const onVisibility = () => {
      clearTimeout(timer);
      // A focus change often follows an initial or timer-driven fetch.
      if (!document.hidden && Date.now() >= nextRefresh - 50000) void refresh();
      else schedule();
    };
    retry.current = () => void refresh();
    void refresh();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [crewOffset, moneyOffset]);
  const staleNotice = error && data && <p role="status">{t('Showing the last update. Refresh will retry automatically.')}</p>;
  if (!data)
    return (
      <div className="office-today">
        <h1>{t('Today')}</h1>
        {error ? (
          <div className="office-card" role="alert">
            <p>{t(error)}</p>
            <button className="office-button" onClick={() => retry.current()}>
              {t('Try again')}
            </button>
          </div>
        ) : (
          <p role="status">{t('Loading your workspace…')}</p>
        )}
      </div>
    );
  const w = data.work,
    first = card?.memberName.split(' ')[0],
    greeting = t(data.hour < 12 ? 'Good morning' : data.hour < 18 ? 'Good afternoon' : 'Good evening');
  if (data.setup && setupOnly)
    return (
      <div className="office-today">
        {staleNotice}
        <SetupView data={data.setup} />
      </div>
    );
  const total = w ? stages.reduce((sum, k) => sum + w[k], 0) : 0;
  const notices: {
    icon: OfficeGlyph;
    tone: string;
    title: string;
    detail: string;
    href: string;
    action: string;
  }[] = [];
  if (w && w.late > 0)
    notices.push({
      icon: 'time',
      tone: 'red',
      title:
        w.late + ' ' + t(w.late === 1 ? 'visit past its scheduled end' : 'visits past their scheduled end'),
      detail: t('These visits are still open on the schedule.'),
      href: '/schedule?view=day&date='+data.day,
      action: t('Review schedule'),
    });
  if (data.requests)
    notices.push({
      icon: 'requests',
      tone: 'blue',
      title: data.requests + ' ' + t(data.requests === 1 ? 'new request' : 'new requests'),
      detail: t('Review incoming service requests.'),
      href: '/requests?bucket=open',
      action: t('Review'),
    });
  if (data.quotes)
    notices.push({
      icon: 'quotes',
      tone: 'neutral',
      title:
        data.quotes + ' ' + t(data.quotes === 1 ? 'quote awaiting a response' : 'quotes awaiting a response'),
      detail: t('Check the quotes you have sent.'),
      href: '/quotes?status=awaiting_response',
      action: t('Follow up'),
    });
  if (data.overdue)
    notices.push({
      icon: 'invoices',
      tone: 'red',
      title: data.overdue + ' ' + t(data.overdue === 1 ? 'overdue invoice' : 'overdue invoices'),
      detail: t('Review outstanding balances and payment history.'),
      href: '/billing?status=past%20due',
      action: t('View invoices'),
    });
  if (data.timesheets)
    notices.push({
      icon: 'team',
      tone: 'neutral',
      title:
        data.timesheets +
        ' ' +
        t(data.timesheets === 1 ? 'time entry to approve' : 'time entries to approve'),
      detail: t('Review stopped time entries before payroll.'),
      href: '/workforce',
      action: t('Review'),
    });
  return (
    <div className="office-today">
      {staleNotice}
      <header className="office-today-heading">
        <div>
          <small>{dateLabel(data.day, locale, { weekday: 'long', month: 'long', day: 'numeric' })}</small>
          <h1>
            <span className="office-desktop-label">
              {greeting}
              {first ? ', ' + first : ''}
            </span>
            <span className="office-mobile-label">{t('Today')}</span>
          </h1>
        </div>
        {Boolean(card?.actions.length) && (
          <button className="office-phone-new" aria-label={t('Create new')} onClick={openNew}>
            <OfficeIcon name="plus" size={23} />
          </button>
        )}
      </header>
      {data.setup && <SetupView key={data.setup.tenantId} data={data.setup} compact />}
      {!!data.profitFlags?.length && <section className="office-card"><h2>{t('Below profit threshold')}</h2>{data.profitFlags.map(j=><p key={j.id}><Link href={'/jobs/'+j.id}>{j.title}</Link> · {(j.marginBps/100).toFixed(2)}%</p>)}</section>}
      {w && (
        <section className="office-card office-progress" aria-label={t("Today's work")}>
          <div className="office-panel-heading">
            <div>
              <h2>{t("Today's work")}</h2>
              <span>
                {total} {t(total === 1 ? 'visit' : 'visits')} · {w.people} {t('assigned')}
              </span>
            </div>
            <Link href="/schedule">
              {t('Open schedule')} <OfficeIcon name="right" size={15} />
            </Link>
          </div>
          <div className="office-progress-bar" aria-hidden="true">
            {total ? (
              stages.filter((k) => w[k] > 0).map((k) => <i key={k} data-state={k} style={{ flex: w[k] }} />)
            ) : (
              <i />
            )}
          </div>
          <dl className="office-stats">
            {stages
              .filter((k) => k !== 'inProgress' || w.showTimers)
              .map((k) => (
                <div key={k} data-state={k}>
                  <dt>
                    <i />
                    {t(label[k])}
                  </dt>
                  <dd>{w[k]}</dd>
                </div>
              ))}
          </dl>
        </section>
      )}
      <div className="office-day-grid">
        <section className="office-card office-attention">
          <div className="office-panel-heading">
            <h2>
              <span className="office-desktop-label">{t('Needs your attention')}</span>
              <span className="office-mobile-label">{t('Needs you')}</span>
            </h2>
            {notices.length > 0 && <b>{notices.length}</b>}
          </div>
          {notices.map((n) => (
            <div className="office-attention-row" key={n.href}>
              <i className={'office-bubble ' + n.tone}>
                <OfficeIcon name={n.icon} size={18} />
              </i>
              <div>
                <strong>{n.title}</strong>
                <small>{n.detail}</small>
              </div>
              <Link href={n.href} className="office-button">
                {n.action}
              </Link>
            </div>
          ))}
          {!notices.length && <p className="office-empty">{t('No items need your attention right now.')}</p>}
        </section>
        {w && (
          <section className="office-card office-crew">
            <div className="office-panel-heading">
              <h2>{t('Crew right now')}</h2>
              <Link href="/schedule?view=map">
                <OfficeIcon name="map" size={15} /> {t('Map')}
              </Link>
            </div>
            {w.crew.length ? (
              w.crew.map((c) => (
                <div className="office-crew-row" key={c.id}>
                  <i>{initials(c.name)}</i>
                  <div>
                    <strong>{c.name}</strong> <b data-state={c.status}>{t(label[c.status])}</b>
                    <small>{c.current ?? t('All visits complete')}</small>
                  </div>
                  <small>
                    {c.done} {t('of')} {c.total}
                  </small>
                </div>
              ))
            ) : (
              <p className="office-empty">{t('No crew assigned to visits today.')}</p>
            )}
            {w.people > 25 && <nav aria-label={t('Crew pages')}>
              <button className="office-button" disabled={!crewOffset} onClick={() => { setData(null); setCrewOffset(Math.max(0,crewOffset-25)); }}>{t('Previous')}</button>
              <span> {crewOffset+1}–{crewOffset+w.crew.length} / {w.people} </span>
              <button className="office-button" disabled={crewOffset+w.crew.length>=w.people} onClick={() => { setData(null); setCrewOffset(crewOffset+25); }}>{t('Next')}</button>
            </nav>}
          </section>
        )}
        {data.money && (
          <section className="office-card office-money">
            <div className="office-panel-heading">
              <h2>{t('Money this week')}</h2>
              <Link href="/billing">{t('Invoices')}</Link>
            </div>
            {data.money.map((m) => (
              <dl key={m.currency} aria-label={m.currency}>
                {(['invoiced', 'collected', 'owed'] as const).map((key, i) => (
                  <div key={key}>
                    <dt>{t(['Invoiced', 'Collected', 'Still owed'][i])}</dt>
                    <dd data-money={key}>{amount(m[key], m.currency, locale)}</dd>
                  </div>
                ))}
              </dl>
            ))}
            {data.moneyCount != null && data.moneyCount > 5 && <nav aria-label={t('Currency pages')}>
              <button className="office-button" disabled={!moneyOffset} onClick={() => { setData(null); setMoneyOffset(Math.max(0,moneyOffset-5)); }}>{t('Previous')}</button>
              <span> {moneyOffset+1}–{moneyOffset+data.money.length} / {data.moneyCount} </span>
              <button className="office-button" disabled={moneyOffset+data.money.length>=data.moneyCount} onClick={() => { setData(null); setMoneyOffset(moneyOffset+5); }}>{t('Next')}</button>
            </nav>}
          </section>
        )}
        {w && (
          <section className="office-card office-tomorrow office-dark">
            <div className="office-panel-heading">
              <h2>{t('Tomorrow')}</h2>
              <small>
                {dateLabel(data.tomorrowDay, locale, { weekday: 'short', month: 'short', day: 'numeric' })} ·{' '}
                {w.tomorrow} {t(w.tomorrow === 1 ? 'visit' : 'visits')}
              </small>
            </div>
            <div>
              <p>
                {w.unassigned
                  ? w.unassigned +
                    ' ' +
                    t(
                      w.unassigned === 1
                        ? 'visit still needs an assignment'
                        : 'visits still need an assignment'
                    )
                  : t(w.tomorrow ? 'Every visit has an assignment.' : 'No visits scheduled yet.')}
              </p>
              <Link className="office-button" href={'/schedule?date=' + data.tomorrowDay}>
                {t(w.unassigned ? 'Assign now' : 'Open schedule')}
              </Link>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
