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
  useEffect(()=>{
    let active=true;
    graph<{pipelineAccess:boolean}>('query{pipelineAccess}').then(result=>{if(active)setPipelineAvailable(result.pipelineAccess)}).catch(()=>{if(active)setPipelineAvailable(false)});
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
  const group = customer
    ? { url: '/clients', name: 'Customers' }
    : path.startsWith('/reports/salesperson') ? {url:'/reports/salesperson',name:'Reports'} : path.startsWith('/pipeline') ? {url:'/pipeline',name:'Sales pipeline'} : path.startsWith('/quotes') || path.startsWith('/pricebook') ? {url:'/quotes',name:'Quotes'} : path.startsWith('/settings')
      ? { url: path, name: 'Settings' }
      : path.startsWith('/forms')
        ? { url: '/forms', name: 'Booking forms' }
        : { url: '/requests', name: 'Intake' };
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
              ...(pipelineAvailable?[{href:'/pipeline',label:'Sales pipeline',icon:'clipboard' as const}]:[]),
              ...(['owner', 'admin'].includes(role)
                ? [
                    { href: '/forms', label: 'Booking forms', icon: 'form' as const },
                    { href: '/settings/custom-fields', label: 'Custom fields', icon: 'form' as const },
                    { href: '/settings/client-hub', label: 'Client Hub settings', icon: 'profile' as const },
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
