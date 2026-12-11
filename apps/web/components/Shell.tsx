'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { disabledLaunchRoute, isLaunchHrefEnabled } from '../../../packages/contracts/src/launch-scope.ts';
import { graph, message, staffPost, titleCase } from '../lib/staff';
import { LiveCommsBanner } from './LiveCommsBanner';
import { WorkspaceContext } from './WorkspaceContext';
import { useWebLocale } from './WebLocale';
import { officeContext, type StaffCard, type ReportTools } from './workspace/OfficeContext';
import { initials, OfficeBrand, OfficeIcon, type OfficeGlyph } from './workspace/OfficeIcon';

type Page = { href: string; label: string; icon: OfficeGlyph; area?: string };
type Gate = { title: string; reason: string; allow: (card: StaffCard) => boolean | undefined };
const gatedPages: Record<string, Gate> = {
  '/projects': { title: 'Commercial projects', reason: 'Your role needs permission to view this workspace.', allow: c => c.tools.includes('projects') },
  '/inventory/replenishment': { title: 'Replenishment', reason: 'Your role needs permission to view this workspace.', allow: c => c.tools.includes('replenishment') },
  '/workforce/commissions': { title: 'Commissions', reason: 'Your role needs permission to view this workspace.', allow: c => c.tools.includes('commissions') },
  '/quotes/new': { title: 'New quote', reason: 'Creating quotes requires quote creation permission.', allow: c => c.actions.includes('quotes') },
  '/memberships': { title: 'Memberships & plans', reason: 'This workspace requires access to all memberships.', allow: c => c.tools.includes('memberships') },
  '/clients/new': { title: 'New client', reason: 'Creating clients requires client creation permission.', allow: c => c.actions.includes('clients') },
  '/reports': { title: 'Reports', reason: 'Your role needs permission to view reports.', allow: c => c.areas.includes('reports') },
  '/clients': { title: 'Clients', reason: 'Your role needs permission to view the client directory.', allow: c => c.areas.includes('clients') },
  '/billing': { title: 'Invoices', reason: 'Your role needs permission to view invoices.', allow: c => c.areas.includes('invoices') },
  '/settings/exports': { title: 'Data exports', reason: 'Workspace exports require administrator access and full access to the records being exported.', allow: c => c.tools.includes('workspaceExport') },
  '/settings/security': { title: 'Account security', reason: 'Account security requires administrator access.', allow: c => c.tools.includes('accountSecurity') },
  '/reports/insights': { title: 'Business insights', reason: 'Business insights requires access to payments, invoices, requests, quotes and jobs.', allow: c => c.reportTools?.insights },
  '/reports/geography': { title: 'Revenue by postal area', reason: 'The revenue map requires access to invoice amounts and reporting.', allow: c => c.reportTools?.geography },
  '/reports/schedules': { title: 'Scheduled report emails', reason: 'Scheduled report emails require reporting schedule permissions.', allow: c => c.reportTools?.schedules },
  '/reports/custom': { title: 'Custom reports', reason: 'Custom reports require access to the report builder and its source records.', allow: c => c.reportTools?.custom },
};
const primary: Page[] = [
  { href: '/today', label: 'Today', icon: 'today' },
  { href: '/schedule', label: 'Schedule', icon: 'schedule', area: 'schedule' },
  { href: '/clients', label: 'Clients', icon: 'clients', area: 'clients' },
];
const work: Page[] = [
  { href: '/requests', label: 'Requests', icon: 'requests', area: 'requests' },
  { href: '/quotes', label: 'Quotes', icon: 'quotes', area: 'quotes' },
  { href: '/jobs', label: 'Jobs', icon: 'jobs', area: 'jobs' },
  { href: '/billing', label: 'Invoices', icon: 'invoices', area: 'invoices' },
];
const business: Page[] = [
  { href: '/workforce', label: 'Team & time', icon: 'team', area: 'timesheets' },
  { href: '/reports', label: 'Reports', icon: 'reports', area: 'reports' },
];
const settings: Page = { href: '/settings', label: 'Settings', icon: 'settings' };
const reviews: Page = { href: '/marketing/retention', label: 'Google Reviews', icon: 'clients' };
type Panel = 'new' | 'work' | 'tools' | 'search' | 'account';
type Access = {
  pipelineAccess: boolean;
  terminalEnrollmentAccess: boolean;
  automationAvailable: boolean;
  marketingAvailable: boolean;
  websiteAccess: boolean;
  communicationAccess: { receptionist: boolean; human: boolean; history: boolean };
};
type ClientHit = { id: string; displayName: string };
export function Shell({
  role: initialRole,
  portalOrigin,
  legacyModules = false,
  children,
}: {
  role: string;
  portalOrigin: string;
  legacyModules?: boolean;
  children: ReactNode;
}) {
  const { t } = useWebLocale(),
    path = usePathname(),
    router = useRouter();
  const [card, setCard] = useState<StaffCard | null>(null),
    [checkedPath, setCheckedPath] = useState(''),
    [identityError, setIdentityError] = useState(''),
    [accessRetry, retryAccess] = useState(0),
    [access, setAccess] = useState<Access | null>(null),
    [expenses, setExpenses] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [search, setSearch] = useState(''),
    [hits, setHits] = useState<ClientHit[]>([]),
    [searchState, setSearchState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [unread,setUnread]=useState(0);
  const role = card?.roleKey ?? initialRole;
  const dialog = useRef<HTMLDialogElement>(null);
  const has = (area?: string) => !area || Boolean(card?.areas.includes(area));
  useEffect(() => {
    let live = true;
    setIdentityError('');
    let reading = false, repeat = false;
    async function refreshCard() {
      if (reading) { repeat = true; return; }
      reading = true;
      await graph<{ staffWorkspaceIdentity: StaffCard; staffReportingTools?: ReportTools }>(
      'query WorkspaceIdentity($reports:Boolean!){staffWorkspaceIdentity{accessVersion roleKey memberName businessName region currency timezone actions areas tools} staffReportingTools @include(if:$reports){insights geography schedules custom}}',
      { reports: path === '/reports' || path.startsWith('/reports/') }
    )
      .then((r) => {
        if (live) {
          setCard({ ...r.staffWorkspaceIdentity, reportTools: r.staffReportingTools });
          setCheckedPath(path);
        }
      })
      .catch((e) => {
        if (live) {
          setCard(null);
          setIdentityError(message(e));
          setError(message(e));
        }
      });
      reading = false;
      if (live && repeat) { repeat = false; void refreshCard(); }
    }
    void refreshCard();
    const active = () => { if (document.visibilityState === 'visible') void refreshCard(); };
    window.addEventListener('focus',active);
    window.addEventListener('pageshow',active);
    window.addEventListener('fieldwork:check-access',active);
    document.addEventListener('visibilitychange',active);
    const interval = path === '/billing' || path.startsWith('/reports') ? window.setInterval(active,30000) : null;
    graph<Access>(
      'query WorkspaceTools{pipelineAccess terminalEnrollmentAccess automationAvailable marketingAvailable websiteAccess communicationAccess{receptionist human history}}'
    )
      .then((r) => {
        if (live) setAccess(r);
      })
      .catch(() => {
        if (live) setAccess(null);
      });
    fetch('/api/expenses/access', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { available: false }))
      .then((x) => {
        if (live) setExpenses(x.available === true);
      })
      .catch(() => {});
    return () => {
      live = false;
      window.removeEventListener('focus',active);
      window.removeEventListener('pageshow',active);
      window.removeEventListener('fieldwork:check-access',active);
      document.removeEventListener('visibilitychange',active);
      if(interval!==null)window.clearInterval(interval);
    };
  }, [initialRole, path, accessRetry]);
  useEffect(() => {
    setPanel(null);
    setSearch('');
  }, [path]);
  useEffect(() => {
    const node = dialog.current;
    if (panel && !node?.open) node?.showModal();
    else if (!panel && node?.open) node.close();
  }, [panel]);
  useEffect(() => {
    let current = true;
    setHits([]);
    setSearchState('idle');
    const value = search.trim();
    if (panel !== 'search' || value.length < 2 || !card?.areas.includes('clients')) return;
    setSearchState('loading');
    const timer = setTimeout(() => {
      graph<{ clientDirectory: ClientHit[] }>(
        'query OfficeSearch($term:String!){clientDirectory(search:$term,limit:8){id displayName}}',
        { term: value }
      )
        .then((r) => {
          if (current) {
            setHits(r.clientDirectory);
            setSearchState('idle');
          }
        })
        .catch(() => {
          if (current) setSearchState('failed');
        });
    }, 220);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [search, card, panel]);
  const admin = role === 'owner' || role === 'admin';
  const launchEnv = { FSM_ENABLE_LEGACY_MODULES: String(legacyModules) };
  const disabled = disabledLaunchRoute(path, launchEnv);
  const canSwitchWorkspace = isLaunchHrefEnabled('/accounts', launchEnv);
  const more: Page[] = [];
  function tool(enabled: unknown, href: string, label: string, icon: OfficeGlyph = 'settings') {
    if (enabled && isLaunchHrefEnabled(href, launchEnv)) more.push({ href, label, icon });
  }
  tool(true, '/ai', 'Assistant');
  tool(card?.tools.includes('memberships'), '/memberships', 'Memberships & plans', 'clients');
  tool(access?.pipelineAccess, '/pipeline', 'Sales pipeline', 'requests');
  tool(expenses, '/expenses', 'Expenses', 'invoices');
  tool(true, '/field-records', 'Field records', 'jobs');
  tool(access?.marketingAvailable, '/marketing', 'Marketing');
  tool(access?.automationAvailable, '/automations', 'Automations');
  tool(access?.websiteAccess, '/website', 'Website');
  tool(access?.communicationAccess.history || access?.communicationAccess.human,
    access?.communicationAccess.human ? '/messages' : '/communications', 'Inbox');
  tool(access?.communicationAccess.receptionist, '/receptionist', 'Receptionist');
  tool(admin, '/marketplace', 'App Marketplace');
  tool(card?.tools.includes('developer'), '/developers', 'Developer applications');
  tool(true, '/activity', 'Account activity');
  tool(admin, '/forms', 'Booking forms');
  tool(admin, '/today/setup', 'Launch setup', 'today');
  tool(admin, '/clients/tools', 'Import data', 'clients');
  tool(admin, '/settings/team', 'Team invitations', 'team');
  tool(admin, '/settings/custom-fields', 'Custom fields');
  tool(card?.tools.includes('workspaceExport'), '/settings/exports', 'Data exports');
  tool(admin, '/settings/client-hub', 'Client Hub settings');
  tool(admin, '/settings/email-routing', 'Email sending');
  tool(admin, '/settings/phone/routing', 'Text messaging & 10DLC');
  tool(card?.tools.includes('accountSecurity'), '/settings/security', 'Account security');
  tool(!!card && !card.tools.includes('accountSecurity'),'/me/authenticator','Authenticator app');
  tool(admin, '/settings/imports/invoices', 'Invoice imports');
  tool(admin && access?.terminalEnrollmentAccess, '/settings/field-terminals', 'Field terminals');
  tool(admin, '/settings/accounting', 'Accounting connections');
  tool(admin, '/settings/documents', 'Document settings');
  tool(true, '/settings/language', 'Language');
  tool(true, '/accounts', 'Switch workspace');
  tool(true, '/support', 'Help & support', 'help');
  tool(card?.tools.includes('catalogAdmin'),'/pricebook','Pricebook','quotes');
  tool(has('jobs'),'/inventory','Inventory','jobs');
  tool(card?.tools.includes('replenishment'),'/inventory/replenishment','Replenishment','jobs');
  tool(admin || role==='manager','/workforce/business-units','Business units','team');
  tool(card?.tools.includes('dispatchPro'),'/workforce/dispatch-pro','Dispatch Pro','schedule');
  tool(card?.tools.includes('projects'),'/projects','Commercial projects','jobs');
  tool(card?.tools.includes('commissions'),'/workforce/commissions','Commissions','team');
  tool(admin,'/bookkeeping','Bookkeeping','invoices');
  tool(admin,'/financial-services','Financial services','invoices');
  const launchReviews = admin && !legacyModules && isLaunchHrefEnabled(reviews.href, launchEnv) ? [reviews] : [];
  const corePages = [...primary, ...launchReviews, ...work, ...business].filter((p) => has(p.area));
  const pages = [...corePages, settings, ...more];
  const groupFor=(href:string)=>{
    if(['/requests','/quotes','/clients','/pipeline','/pricebook','/memberships','/forms',reviews.href].includes(href))return 'Sales';
    if(['/billing','/expenses','/reports','/financial-services','/bookkeeping'].includes(href))return 'Finance';
    if(href.startsWith('/workforce') && !href.endsWith('dispatch-pro'))return 'Workforce';
    if(['/marketing','/automations','/website','/communications','/receptionist','/messages'].includes(href))return 'Marketing';
    if(['/today','/schedule','/jobs','/inventory','/inventory/replenishment','/projects','/field-records','/workforce/dispatch-pro'].includes(href))return 'Operations';
    return 'Settings';
  };
  const matchingPages = pages.filter((p) =>
    t(p.label).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())
  );
  const create: Page[] = [];
  if (card?.actions.includes('clients'))
    create.push({ href: '/clients/new', label: 'New client', icon: 'clients' });
  if (card?.actions.includes('quotes'))
    create.push({ href: '/quotes/new', label: 'New quote', icon: 'quotes' });
  if (card?.actions.includes('jobs')) create.push({ href: '/jobs/new', label: 'New job', icon: 'jobs' });
  if (card?.actions.includes('requests')) create.push({href:'/requests/new',label:'New request',icon:'requests'});
  if (card?.actions.includes('invoices')) create.push({href:'/billing#new-invoice',label:'New invoice',icon:'invoices'});
  const gate = gatedPages[path.startsWith('/reports/custom/') ? '/reports/custom' : path] ??
    (path.startsWith('/reports/') && path!=='/reports/salesperson' ? gatedPages['/reports'] : undefined);
  const accessDecision = card && gate && checkedPath === path ? gate.allow(card) : undefined;
  const active = (href: string) => path === href || path.startsWith(href + '/');
  function link(p: Page) {
    return (
      <Link
        key={p.href}
        prefetch={false}
        href={p.href}
        aria-current={active(p.href) ? 'page' : undefined}
        onClick={() => setPanel(null)}
      >
        <OfficeIcon name={p.icon} />
        <span>{t(p.label)}</span>
        {p.label === 'Inbox' && unread > 0 && (
          <b aria-label={unread + ' unread conversations'}>{unread}</b>
        )}
      </Link>
    );
  }
  const open = (p: Panel) => {
    setError('');
    setSearch('');
    setPanel(p);
  };
  async function signout() {
    setBusy(true);
    try {
      await staffPost('logout', {});
      router.replace('/login');
      router.refresh();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  const title =
    panel === 'new'
      ? 'Create new'
      : panel === 'search'
        ? 'Search workspace'
        : panel === 'work'
          ? 'Work'
          : panel === 'account'
            ? 'Your account'
            : 'Workspace tools';
  const company = (
    <>
      <span className="office-company-icon">
        {card ? initials(card.businessName) : <OfficeIcon name="jobs" />}
      </span>
      <span>
        <strong>{card?.businessName ?? t('Workspace')}</strong>
        {card && <small>{card.region}</small>}
      </span>
    </>
  );
  return (
    <WorkspaceContext.Provider value={{ role, portalOrigin, legacyModules }}>
      <officeContext.Provider value={{ card, openNew: () => open('new') }}>
        <div className="office-shell">
          <a className="office-skip" href="#office-main">
            {t('Skip to content')}
          </a>
          <aside className="office-rail">
            <Link href="/today" className="office-wordmark" aria-label={t('Fieldwork home')}>
              <OfficeBrand />
            </Link>
            {canSwitchWorkspace ? (
              <Link href="/accounts" className="office-company">
                {company}
                <OfficeIcon name="switch" size={15} />
              </Link>
            ) : <div className="office-company">{company}</div>}
            <div className="office-quick">
              <button onClick={() => open('new')} disabled={!create.length}>
                <OfficeIcon name="plus" />
                {t('New')}
                <OfficeIcon name="down" size={15} />
              </button>
              <button aria-label={t('Search workspace')} onClick={() => open('search')}>
                <OfficeIcon name="search" />
              </button>
            </div>
            <nav className="office-primary" aria-label={t('Workspace navigation')}>
              {legacyModules ? ['Operations','Sales','Finance','Workforce','Marketing','Settings'].map(group=>{
                const entries=pages.filter(p=>groupFor(p.href)===group);
                return entries.length>0 && <Fragment key={group}><small>{t(group)}</small>{entries.map(link)}</Fragment>;
              }) : corePages.map(link)}
              <button data-office-tools onClick={() => open('tools')}>
                <OfficeIcon name="more" />
                {t('Workspace tools')}
              </button>
            </nav>
            <div className="office-account">
              {link(settings)}
              {link({ href: '/support', label: 'Help', icon: 'help' })}
              <button className="office-profile" onClick={() => open('account')}>
                <i>{card ? initials(card.memberName) : <OfficeIcon name="team" />}</i>
                <span>
                  <strong>{card?.memberName ?? t('Your account')}</strong>
                  <small>{t(titleCase(role))}</small>
                </span>
              </button>
            </div>
          </aside>
          <main
            className={'office-main' + (path.startsWith('/today') ? ' office-home-main' : '')}
            key={gate ? card?.accessVersion : undefined}
            id="office-main"
          >
            <LiveCommsBanner onUnread={setUnread} />
            {disabled ? (
              <section className="wf-page">
                <h1>{t(disabled.title)}</h1>
                <p role="status">{t(disabled.reason)}</p>
                <Link href="/today">{t('Back to Today')}</Link>
              </section>
            ) : gate && accessDecision !== true ? (
              <section className="wf-page">
                <h1>{t(gate.title)}</h1>
                {accessDecision === false ? <>
                  <p role="alert">{t(gate.reason)}</p>
                  <Link href={path.startsWith('/reports/') && has('reports') ? '/reports' : '/today'}>
                    {t(path.startsWith('/reports/') && has('reports') ? 'Back to reports' : 'Back to Today')}
                  </Link>
                </> : identityError ? <>
                  <p role="alert">{t(identityError)}</p>
                  <button type="button" onClick={() => retryAccess(v => v + 1)}>{t('Retry')}</button>
                </> : <p role="status">{t('Checking access…')}</p>}
              </section>
            ) : children}
          </main>
          <nav className="office-dock" aria-label={t('Mobile navigation')}>
            {primary.filter((p) => has(p.area)).map(link)}
            {work.some((p) => has(p.area)) && (
              <button onClick={() => open('work')} data-active={work.some((p) => active(p.href))}>
                <OfficeIcon name="jobs" />
                {t('Work')}
              </button>
            )}
            <button data-office-tools onClick={() => open('tools')}>
              <OfficeIcon name="more" />
              {t('More')}
            </button>
          </nav>
          <dialog
            ref={dialog}
            className="office-dialog"
            aria-labelledby="office-dialog-title"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setPanel(null);
              }
            }}
            onCancel={() => setPanel(null)}
            onClose={() => setPanel(null)}
            onClick={(e) => {
              if (e.target === dialog.current) {
                const r = dialog.current.getBoundingClientRect();
                if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
                  setPanel(null);
              }
            }}
          >
            <header>
              <h2 id="office-dialog-title">{t(title)}</h2>
              <button onClick={() => setPanel(null)} aria-label={t('Close')}>
                ×
              </button>
            </header>
            {panel === 'search' && (
              <label className="office-search">
                <OfficeIcon name="search" />
                <input
                  autoFocus
                  type="search"
                  placeholder={t('Search pages or clients')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </label>
            )}
            <div className="office-dialog-links">
              {panel === 'new' ? (
                create.map(link)
              ) : panel === 'work' ? (
                work.filter((p) => has(p.area)).map(link)
              ) : panel === 'search' ? (
                <>
                  {matchingPages.map(link)}
                  {searchState === 'loading' && <p role="status">{t('Searching clients…')}</p>}
                  {searchState === 'failed' && (
                    <p role="status">{t('Customer search is unavailable. Try again.')}</p>
                  )}
                  {searchState === 'idle' && !matchingPages.length && !hits.length && search.trim() && (
                    <p role="status">{t('No matches found.')}</p>
                  )}
                  {hits.map((c) => (
                    <Link
                      key={c.id}
                      prefetch={false}
                      href={'/clients/' + c.id}
                      onClick={() => setPanel(null)}
                    >
                      <OfficeIcon name="clients" />
                      {c.displayName}
                    </Link>
                  ))}
                </>
              ) : panel === 'account' ? (
                <>
                  {canSwitchWorkspace && link({ href: '/accounts', label: 'Switch workspace', icon: 'switch' })}
                  {link({ href: '/settings/language', label: 'Language', icon: 'settings' })}
                  <button onClick={signout} disabled={busy}>
                    {t('Sign out')}
                  </button>
                </>
              ) : (
                <>
                  <button onClick={() => open('search')}>
                    <OfficeIcon name="search" />
                    {t('Search workspace')}
                  </button>
                  {[...business.filter((p) => has(p.area)), ...launchReviews, settings, ...more].map(link)}
                  <button onClick={signout} disabled={busy}>
                    {t('Sign out')}
                  </button>
                </>
              )}
            </div>
            {error && <p role="alert">{t(error)}</p>}
          </dialog>
        </div>
      </officeContext.Provider>
    </WorkspaceContext.Provider>
  );
}
