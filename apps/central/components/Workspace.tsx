'use client';
import { formatMinor as cash } from './money';
import { FieldworkWordmark } from '@fsm/ui/brand';
import CentralMembers from './CentralMembers';
import NetworkReport,{reports} from './NetworkReport';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
type Unit = { id: string; name: string; locationId: string; state: string };
type Head = { defaultFrom:string;defaultUntil:string;tenantId: string; canManage: boolean; canViewFinances: boolean; locations: Unit[] };
type Measure = { currency: string; basis: string; pretaxMinor: string; taxMinor: string; count: number };
type Total = { unitId: string; name: string; totals: Measure[] };
type Line = { id:string;businessDate:string;name: string; basis: string; sourceKey: string; basisMinor: string; royaltyMinor: string };
const labels: Record<string, string> = {
  overview: 'Overview',
  'locations/invitations': 'Locations',
  members: 'Member access',
  financials: 'Financial overview',
  ...Object.fromEntries(Object.entries(reports).map(([route,report])=>[route,report.label])),
  'royalties/rules': 'Royalty rules',
  'royalties/statements': 'Royalty statements',
  'royalties/source':'Royalty source',
  exports: 'Export reports',
  join: 'Accept an invitation',
};
const navigation = [
  { title: 'Workspace', routes: ['overview', 'locations/invitations', 'members'] },
  { title: 'Reports', routes: ['financials', ...Object.keys(reports), 'exports'] },
  { title: 'Royalties', routes: ['royalties/rules', 'royalties/statements'] },
];
function missingPermission(route: string, model: Head): string | null {
  if (route === 'overview' || route === 'locations/invitations' || route === 'join') return null;
  if ((route === 'members' || route === 'royalties/rules') && !model.canManage) {
    return 'This page requires permission to manage locations and members.';
  }
  if (route !== 'members' && !model.canViewFinances) {
    return 'This page requires permission to view financials and royalties.';
  }
  return null;
}
const basisLabels: Record<string, string> = {
  issued_invoices: 'Issued invoices',
  payments: 'Payments',
  paid_invoices: 'Paid invoices',
};

async function api(action: string, body: object) {
  const r = await fetch('/api/central/' + action, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const d = r.status === 204 ? {} : await r.json();
  if (!r.ok || d.errors?.length)
    throw Object.assign(
      new Error(d.errors?.[0]?.message ?? d?.error?.message ?? d?.error ?? 'Request failed.'),
      { status: r.status, code: d.errors?.[0]?.extensions?.code },
    );
  return d;
}
async function graph(query: string, variables: object = {}) {
  return (await api('graphql', { query, variables })).data;
}
export default function Workspace({ route }: { route: string }) {
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [choices,setChoices] = useState<{id:string;displayName:string}[]>([]);
  const [company,setCompany] = useState(false), [code,setCode] = useState('');
  useEffect(()=>{
    const linked=new URLSearchParams(location.search).get('workspace');
    setCode(linked ?? localStorage.getItem('fieldwork.workspace') ?? '');
    setCompany(!!linked);
  },[]);
  const [verify,setVerify]=useState<{handle:string;maskedPhone:string}|null>(null);
  const [signed, setSigned] = useState<boolean | null>(null),
    [model, setModel] = useState<Head | null>(null),
    [error, setError] = useState(''),
    [msg, setMsg] = useState(''),
    [busy, setBusy] = useState(false),
    [accounts, setAccounts] = useState<{ id: string; name: string }[]>([]);
  const [totals, setTotals] = useState<Total[]>([]),
    [statement, setStatement] = useState<{ id:string;location:string;from:string;until:string;currency: string; royaltyMinor: string; lines: Line[] } | null>(
      null,
    );
  const lastScope = useRef('');
  const generation = useRef(0);
  const reload = useCallback(async (background = false) => {
    const version = ++generation.current;
    const linked = await graph('{linkedBusinessAccounts{id name}}');
    if (version !== generation.current) return;
    setAccounts(linked.linkedBusinessAccounts);
    setSigned(true);
    if (route !== 'join') {
      const w = await graph('{headOfficeWorkspace{defaultFrom defaultUntil tenantId canManage canViewFinances locations{id locationId name state}}}');
      if (version !== generation.current) return;
      const head:Head = w.headOfficeWorkspace;
      const scope=JSON.stringify([head.tenantId,head.canManage,head.canViewFinances,
        head.locations.filter(x=>x.state==='accepted').map(x=>x.id).sort()]);
      if (background && lastScope.current && lastScope.current!==scope) {
        // Drop even an in-flight export or statement from the former location selection.
        window.location.reload(); return;
      }
      lastScope.current=scope;setModel(head);
    }
  }, [route]);
  useEffect(() => {
    function load(background:boolean) {
      void reload(background).catch(e => {
        if (e.status===401 || e.status===403 || e.code==='FORBIDDEN') {
          setModel(null);setTotals([]);setStatement(null);
          if (e.status===401) setSigned(false);
        }
        setError(e.message);
      });
    }
    load(false);
    const check=()=>{if(document.visibilityState==='visible')load(true);};
    window.addEventListener('focus',check);window.addEventListener('pageshow',check);
    document.addEventListener('visibilitychange',check);
    const timer=window.setInterval(check,30000);
    return ()=>{++generation.current;window.removeEventListener('focus',check);window.removeEventListener('pageshow',check);
      document.removeEventListener('visibilitychange',check);window.clearInterval(timer);};
  }, [reload]);
  async function action(f: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMsg('');
    try {
      await f();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const approved = model?.locations.filter((x) => x.state === 'accepted') ?? [];
  function field(name: string, label: string, type = 'text', required = true, value?: string) {
    return (
      <label>
        {label}
        <input name={name} type={type} required={required} defaultValue={value} />
      </label>
    );
  }
  function selectLocation(multiple = false) {
    return (
      <label>
        {multiple ? 'Locations' : 'Location'}
        <select name="unit" required multiple={multiple} aria-label={multiple ? 'Locations' : 'Location'}>
          {approved.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const accessMessage = model && missingPermission(route, model);
  const visibleNavigation = navigation
    .map((group) => ({ ...group, routes: group.routes.filter((item) => model && !missingPermission(item, model)) }))
    .filter((group) => group.routes.length > 0);
  const businessDate = model ? new Date(Date.parse(model.defaultUntil + 'T00:00:00Z') - 86400000) : null;
  const year = businessDate?.getUTCFullYear();
  const period = (
    <div className="pair">
      {field('from', 'Period start', 'date', true, year ? year + '-01-01' : '')}
      {field('until', 'Period end (exclusive)', 'date', true, year ? year + 1 + '-01-01' : '')}
    </div>
  );
  function onForm(fn: (d: FormData) => Promise<void>) {
    return (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      const v = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
      void action(() => fn(v));
    };
  }
  async function run(name: string, type: string, vars: object, fields = 'id state') {
    return (await graph('mutation($i:' + type + '!){' + name + '(input:$i){' + fields + '}}', { i: vars }))[
      name
    ];
  }
  if (verify)
    return (
      <main className="login">
        <div className="wordmark"><FieldworkWordmark /> <b>Central</b></div>
        <form onSubmit={onForm(async (d) => {
          const result = await api('confirmLogin', {
            handle: verify.handle,
            code: d.get('code'),
            remember: d.get('remember') === 'on',
          });
          localStorage.setItem('fieldwork.workspace',result.workspaceId);
          location.reload();
        })}>
          <h1>Verify sign-in</h1>
          <label>
            {verify.maskedPhone ? 'SMS code sent to '+verify.maskedPhone : 'Authenticator code'}
            <input name="code" required pattern="[0-9]{6}" inputMode="numeric" autoComplete="one-time-code" />
          </label>
          <label><input type="checkbox" name="remember" />Remember this device</label>
          <button disabled={busy}>Verify code</button>
          {error && <p role="alert">{/pattern/.test(error) ? 'Check the company code in your invitation.' : error}</p>}
        </form>
      </main>
    );
  if (signed === false)
    return (
      <div className="login">
        <div className="wordmark">
          <FieldworkWordmark /> <b>Central</b>
        </div>
        <form onKeyDown={e=>{if (choices.length && e.key==='Enter' && (e.target as HTMLElement).tagName!=='BUTTON') e.preventDefault();}} onChange={()=>setChoices([])}
          onSubmit={onForm(async (d) => {
            const result=await api('login', {
              tenantId: d.get('choice') || (company && code.trim()) || undefined,
              email: d.get('email'),
              password:d.get('password'),
            });
            if (result.requiresWorkspaceSelection) {setChoices(result.workspaces);return;}
            if (result.workspaceId) localStorage.setItem('fieldwork.workspace',result.workspaceId);
            if(result.verificationRequired){setVerify(result);return;}await reload();
          })}
        >
          <h1>Sign in to your location</h1>

          {field('email', 'Email', 'email')}
          {field('password', 'Password', 'password')}
          {choices.length ? <fieldset><legend>Choose your company</legend>
            {choices.map(w=><button key={w.id} disabled={busy} name="choice" value={w.id}>{w.displayName}</button>)}
          </fieldset> : <><button type="button" onClick={()=>setCompany(!company)}>Company code</button>
            {company && <label>Company code<input value={code} onChange={e=>setCode(e.target.value)}/></label>}
            <button disabled={busy}>Sign in</button></>}
          {error && <p role="alert">{/pattern/.test(error) ? 'Check the company code in your invitation.' : error}</p>}
        </form>
      </div>
    );
  return (
    <div className="shell">
      <aside>
        <a className="wordmark" href="/overview" aria-label="Fieldwork Central overview">
          <FieldworkWordmark /> <b>Central</b>
        </a>
        <button
          className="nav-toggle fw-button fw-button--secondary"
          aria-expanded={navigationOpen}
          aria-controls="central-navigation"
          onClick={() => setNavigationOpen(!navigationOpen)}
        >
          Menu
        </button>
        <nav id="central-navigation" aria-label="Head-office navigation" data-open={navigationOpen}>
          {visibleNavigation.map((group) => (
            <div key={group.title} className="nav-group">
              <p className="fw-label">{group.title}</p>
              {group.routes.map((k) => (
                <a href={'/' + k} key={k} aria-current={k === route ? 'page' : undefined}>
                  {labels[k]}
                </a>
              ))}
            </div>
          ))}
        </nav>
        <button
          className="quiet logout"
          onClick={() =>
            void action(async () => {
              await api('logout', {});
              location.reload();
            })
          }
        >
          Sign out
        </button>
      </aside>
      <main>
        <header>
          <span>Head office</span>
          {accounts.length > 1 && (
            <label>
              Switch location
              <select
                aria-label="Switch location"
                value={model?.tenantId ?? ''}
                onChange={(e) =>
                  void action(async () => {
                    const result=await api('switch',{tenantId:e.target.value});if(result.verificationRequired){setVerify(result);return;}location.reload();
                  })
                }
              >
                <option value="">Select account</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </header>
        <h1 className="fw-title">{labels[route]}</h1>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {msg && (
          <p className="notice" role="status">
            {msg}
          </p>
        )}
        {accessMessage && (
          <section aria-label="Access required">
            <p role="alert">{accessMessage}</p>
            <a href="/overview">Return to overview</a>
          </section>
        )}
        {model?.canViewFinances && route in reports && <NetworkReport key={route} route={route as keyof typeof reports} locations={approved} defaultFrom={model.defaultFrom} defaultUntil={model.defaultUntil} graph={graph}/>}
        {route === 'join' && (
          <form
            onSubmit={onForm(async () => {
              const [headId, unitId, token] = location.hash.slice(1).split('.');
              await run('acceptOperatingUnit', 'AcceptUnitInput', { headId, unitId, token });
              history.replaceState(null, '', '/join');
              setMsg('This location is connected to head office.');
            })}
          >
            <h2>Connect this location</h2>
            <p>
              Accepting grants the inviting head office access to this location’s operational and financial reports, marketing analytics where licensed, and royalty calculations.
            </p>
            <button disabled={busy}>Accept location invitation</button>
          </form>
        )}
        {model && ['overview', 'locations/invitations'].includes(route) && (
          <section>
            <h2>Operating locations</h2>
            {model.locations.length ? (
              <div className="fw-table-wrap"><table className="fw-table">
                <thead>
                  <tr>
                    <th>Location</th>
                    <th>Connection</th>{model.canManage&&<th>Access</th>}
                  </tr>
                </thead>
                <tbody>
                  {model.locations.map((u) => (
                    <tr key={u.id}>
                      <td>{u.name}</td>
                      <td><span className="fw-status" data-tone={u.state === 'accepted' ? 'done' : u.state === 'pending' ? 'attention' : 'neutral'}>{u.state}</span></td>{model.canManage&&<td>{u.state!=='revoked'&&<button className="quiet" disabled={busy} onClick={()=>void action(async()=>{if(!window.confirm('Disconnect '+u.name+' from head-office reporting?'))return;await run('disconnectOperatingUnit','DisconnectUnitInput',{commandId:crypto.randomUUID(),unitId:u.id});await reload();})}>Disconnect</button>}</td>}
                    </tr>
                  ))}
                </tbody>
              </table></div>
            ) : (
              <p>No operating locations have been invited.</p>
            )}
          </section>
        )}
        {model?.canManage && route === 'locations/invitations' && (
          <form
            onSubmit={onForm(async (d) => {
              await run('inviteOperatingUnit', 'InviteUnitInput', {
                commandId: crypto.randomUUID(),
                locationId: d.get('location'),
                name: d.get('name'),
                email: d.get('email'),
              });
              await reload();
              setMsg('Location invitation sent.');
            })}
          >
            <h2>Invite an operating location</h2>
            {field('location', 'Location workspace ID')}
            {field('name', 'Location name')}
            {field('email', 'Administrator email', 'email')}
            <button disabled={busy}>Send invitation</button>
          </form>
        )}
        {model?.canManage && route === 'members' && <CentralMembers graph={graph} units={approved}/>}
        {model?.canViewFinances && ['financials', 'exports'].includes(route) && (
          <form
            onSubmit={onForm(async (d) => {
              const i = {
                from: d.get('from'),
                until: d.get('until'),
                ...(d.get('unit') ? { unitIds: d.getAll('unit') } : {}),
              };
              if (route === 'financials') {
                setTotals(
                  (
                    await graph(
                      'query($i:FinancialScopeInput!){centralFinancialOverview(input:$i){unitId name totals{basis currency pretaxMinor taxMinor count}}}',
                      { i },
                    )
                  ).centralFinancialOverview,
                );
                setMsg('Financial totals updated.');
              } else {
                const a = await run(
                  'exportLinkedAccounts',
                  'FinancialScopeInput',
                  i,
                  'filename contentBase64',
                );
                const url = URL.createObjectURL(
                  new Blob([Uint8Array.from(atob(a.contentBase64), (c) => c.charCodeAt(0))], {
                    type: 'text/csv',
                  }),
                );
                const link = document.createElement('a');
                link.href = url;
                link.download = a.filename;
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                setMsg('Report exported.');
              }
            })}
          >
            {period}
            <label>
              Location filter
              <select name="unit" aria-label="Location filter">
                <option value="">All accepted locations</option>
                {approved.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </label>
            <button disabled={busy}>{route === 'financials' ? 'Apply filters' : 'Export CSV'}</button>
          </form>
        )}
        {model?.canViewFinances && route === 'financials' &&
          totals.map((u) => (
            <section key={u.unitId}>
              <h2>{u.name}</h2>
              <div className="fw-table-wrap"><table className="fw-table">
                <thead>
                  <tr>
                    <th>Basis</th>
                    <th>Count</th>
                    <th>Pre-tax amount</th>
                    <th>Tax</th>
                  </tr>
                </thead>
                <tbody>
                  {u.totals.map((m) => (
                    <tr key={m.basis + m.currency}>
                      <td>{basisLabels[m.basis]}</td>
                      <td>{m.count}</td>
                      <td>{cash(m.pretaxMinor, m.currency)}</td>
                      <td>{cash(m.taxMinor, m.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            </section>
          ))}
        {model && !accessMessage && route === 'royalties/rules' && (
          <form
            onSubmit={onForm(async (d) => {
              await run('assignRoyaltyRule', 'RoyaltyRuleInput', {
                commandId: crypto.randomUUID(),
                unitIds: d.getAll('unit'),
                name: d.get('name'),
                basis: d.get('basis'),
                rateBps: Math.round(Number(d.get('rate')) * 100),
                effectiveFrom: d.get('from'),
                effectiveUntil: d.get('until') || null,
              });
              setMsg('Royalty rule assigned.');
            })}
          >
            {field('name', 'Rule name')}
            {selectLocation(true)}
            <label>
              Calculation basis
              <select name="basis">
                {Object.entries(basisLabels).map(([k, v]) => (
                  <option value={k} key={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Royalty rate (%)
              <input name="rate" type="number" min="0" max="100" step="0.01" required />
            </label>
            <div className="pair">
              {field('from', 'Effective from', 'date')}
              {field('until', 'Effective until (exclusive)', 'date', false)}
            </div>
            <button disabled={busy || !approved.length}>Assign rule</button>
          </form>
        )}
        {model?.canViewFinances && route === 'royalties/source' && <RoyaltySource/>}
        {model?.canViewFinances && route === 'royalties/statements' && (
          <form onChange={()=>setStatement(null)}
            onSubmit={onForm(async (d) => {
              setStatement(
                await run(
                  'calculateRoyaltyStatement',
                  'RoyaltyStatementInput',
                  {
                    commandId: crypto.randomUUID(),
                    unitId: d.get('unit'),
                    from: d.get('from'),
                    until: d.get('until'),
                    currency: d.get('currency'),
                  },
                  'id location from until currency royaltyMinor lines{id businessDate name basis sourceKey basisMinor royaltyMinor}',
                ),
              );
            })}
          >
            <fieldset disabled={busy}>{selectLocation()}
            {period}
            {field('currency', 'Currency', 'text', true, 'USD')}
            <button disabled={busy || !approved.length}>Calculate statement</button></fieldset>
          </form>
        )}
        {model?.canViewFinances && statement && route==='royalties/statements' && (
          <section>
            <h2>Total royalties {cash(statement.royaltyMinor, statement.currency)}</h2>
            <p>{statement.location} · {statement.from} to {statement.until} (exclusive)</p>
            <button type="button" onClick={()=>{
              const records=[['Location','Period start','Period end (exclusive)','Currency','Recognized on','Rule','Basis','Source','Pre-tax minor','Royalty minor'],
                ...statement.lines.map(l=>[statement.location,statement.from,statement.until,statement.currency,l.businessDate,l.name,l.basis,l.sourceKey,l.basisMinor,l.royaltyMinor]),
                [statement.location,statement.from,statement.until,statement.currency,'','Total','','','',statement.royaltyMinor]];
              const body=records.map(r=>r.map(s=>'"'+String(s).replaceAll('"','""')+'"').join(',')).join('\r\n')+'\r\n';
              const url=URL.createObjectURL(new Blob([body],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='royalties-'+statement.id+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
            }}>Download statement CSV</button>
            <div className="fw-table-wrap"><table className="fw-table">
              <thead>
                <tr>
                  <th>Rule</th>
                  <th>Basis</th>
                  <th>Pre-tax</th>
                  <th>Royalty</th>
                </tr>
              </thead>
              <tbody>
                {statement.lines.map((l) => (
                  <tr key={l.name + l.sourceKey}>
                    <td><a href={'/royalties/source?statement='+statement.id+'&line='+l.id}>{l.name}</a></td>
                    <td>{basisLabels[l.basis]}</td>
                    <td>{cash(l.basisMinor, statement.currency)}</td>
                    <td>{cash(l.royaltyMinor, statement.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          </section>
        )}
      </main>
    </div>
  );
}

function RoyaltySource(){
  const [source,set]=useState<{location:string;name:string;day:string;basis:string;source:string;basisMinor:string;royaltyMinor:string;currency:string;document:{id:string;number:string;totalMinor:string;currency:string;state:string;issued:string}|null}|null>(null),[error,setError]=useState('');
  useEffect(()=>{const q=new URLSearchParams(window.location.search);let active=true;
    void graph('query($s:ID!,$l:ID!){royaltySource(statementId:$s,lineId:$l)}',{s:q.get('statement'),l:q.get('line')}).then(r=>{if(active)set(r.royaltySource)}).catch(e=>{if(active)setError(e.message)});
    return ()=>{active=false};},[]);
  if(error)return <p role="alert">{error}</p>;if(!source)return <p role="status">Loading source…</p>;
  return <section><h2>{source.document?'Invoice '+source.document.number:'Royalty recognition'}</h2><p>{source.location} · {source.name} · {source.day}</p>
    {source.document && <p>Issued {source.document.issued} · {source.document.state} · {cash(source.document.totalMinor,source.document.currency)}</p>}
    <p>{basisLabels[source.basis]} · Basis {cash(source.basisMinor,source.currency)} · Royalty {cash(source.royaltyMinor,source.currency)}</p><p>Source {source.source}</p></section>;
}
