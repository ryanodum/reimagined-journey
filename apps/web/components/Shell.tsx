'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { graph, message, staffPost, titleCase } from '../lib/staff';
import { WorkspaceContext } from './WorkspaceContext';
import { Icon } from './ui';
export function Shell({
  role,
  portalOrigin,
  children,
}: {
  role: string;
  portalOrigin: string;
  children: ReactNode;
}) {
  const path = usePathname();
  const router = useRouter();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pipelineAvailable,setPipelineAvailable]=useState(false);
  const [terminalAvailable,setTerminalAvailable]=useState(false);
  useEffect(()=>{
    let active=true;
    graph<{pipelineAccess:boolean;terminalEnrollmentAccess:boolean}>('query{pipelineAccess terminalEnrollmentAccess}')
      .then(result=>{if(active){setPipelineAvailable(result.pipelineAccess);setTerminalAvailable(result.terminalEnrollmentAccess);}})
      .catch(()=>{if(active){setPipelineAvailable(false);setTerminalAvailable(false);}});
    return ()=>{active=false};
  },[role,path]);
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
  const customer = path.startsWith('/clients') || path.startsWith('/properties');
  const workSection=[{url:'/schedule',name:'Schedule'},{url:'/jobs',name:'Jobs'},{url:'/field-records',name:'Field records'},{url:'/workforce',name:'Workforce'}].find(s=>path===s.url||path.startsWith(s.url+'/'));
  const group = workSection ?? (customer
    ? { url: '/clients', name: 'Customers' }
    : path.startsWith('/reports/salesperson') ? {url:'/reports/salesperson',name:'Reports'} : path.startsWith('/pipeline') ? {url:'/pipeline',name:'Sales pipeline'} : path.startsWith('/quotes') || path.startsWith('/pricebook') ? {url:'/quotes',name:'Quotes'} : path.startsWith('/settings')
      ? { url: path, name: 'Settings' }
      : path.startsWith('/forms')
        ? { url: '/forms', name: 'Booking forms' }
        : { url: '/requests', name: 'Intake' });
  return (
    <WorkspaceContext.Provider value={{ role, portalOrigin }}>
      <div className="workspace">
        <aside className="rail">
          <Link className="brand" href="/clients">
            Fieldwork<span aria-hidden="true">.</span>
          </Link>
          <nav aria-label="Workspace navigation">
            {[
              { href: '/clients', label: 'Clients', icon: 'users' as const },
              { href: '/requests', label: 'Requests', icon: 'clipboard' as const },
              { href: '/quotes', label: 'Quotes', icon: 'form' as const },
              { href: '/schedule', label: 'Schedule', icon:'calendar' as const },
              { href: '/billing', label: 'Billing', icon:'form' as const },
              { href: '/jobs', label: 'Jobs', icon:'work' as const },
              { href: '/field-records', label: 'Field records', icon:'form' as const },
              { href: '/workforce', label: 'Workforce', icon:'clock' as const },
              ...(pipelineAvailable?[{href:'/pipeline',label:'Sales pipeline',icon:'clipboard' as const}]:[]),
              ...(['owner', 'admin'].includes(role)
                ? [
                    { href: '/forms', label: 'Booking forms', icon: 'form' as const },
                    { href: '/settings/team', label: 'Team invitations', icon: 'profile' as const },
                    { href: '/settings/custom-fields', label: 'Custom fields', icon: 'form' as const },
                    { href: '/settings/client-hub', label: 'Client Hub settings', icon: 'profile' as const },
                    ...(terminalAvailable?[{ href: '/settings/imports/invoices', label: 'Invoice imports', icon:'form' as const },
                    { href: '/settings/field-terminals', label: 'Field terminals', icon: 'profile' as const }]:[]),
                    { href: '/settings/accounting', label: 'Accounting connections', icon: 'form' as const },
                    { href: '/settings/documents', label: 'Document settings', icon: 'form' as const },
                  ]
                : []),
            ].map((item) => (
              <Link
                key={item.href}
                href={item.href}
                aria-current={path.startsWith(item.href) ? 'page' : undefined}
              >
                <Icon name={item.icon} />
                {item.label}
              </Link>
            ))}
          </nav>
          <div className="account">
            <div>
              <Icon name="profile" />
              {titleCase(role)}
            </div>
            <button disabled={busy} onClick={signout}>
              <Icon name="logout" />
              Sign out
            </button>
            {error && <span role="alert">{error}</span>}
          </div>
        </aside>
        <main>
          <div className="crumb">
            <span>Workspace</span>
            <span aria-hidden="true">/</span>
            <Link href={group.url}>{group.name}</Link>
          </div>
          {children}
        </main>
      </div>
    </WorkspaceContext.Provider>
  );
}
