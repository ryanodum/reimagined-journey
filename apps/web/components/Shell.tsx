'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { graph, message, staffPost, titleCase } from '../lib/staff';
import { WorkspaceContext } from './WorkspaceContext';
import {useWebLocale} from './WebLocale';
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
  const {t}=useWebLocale();
  const path = usePathname();
  const router = useRouter();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pipelineAvailable,setPipelineAvailable]=useState(false);
  const [comms,setComms]=useState({receptionist:false,human:false,history:false});
  const [marketingAvailable,setMarketingAvailable]=useState(false);
  const [websiteAvailable,setWebsiteAvailable]=useState(false);
  const [automationAvailable,setAutomationAvailable]=useState(false);
  const [terminalAvailable,setTerminalAvailable]=useState(false);
  useEffect(()=>{
    let active=true;
    graph<{pipelineAccess:boolean;terminalEnrollmentAccess:boolean;automationAvailable:boolean;marketingAvailable:boolean;websiteAccess:boolean;communicationAccess:typeof comms}>('query{pipelineAccess terminalEnrollmentAccess automationAvailable marketingAvailable communicationAccess{receptionist human history}}')
      .then(result=>{if(active){setPipelineAvailable(result.pipelineAccess);setTerminalAvailable(result.terminalEnrollmentAccess);setAutomationAvailable(result.automationAvailable);setMarketingAvailable(result.marketingAvailable);setComms(result.communicationAccess);setWebsiteAvailable(result.websiteAccess);}})
      .catch(()=>{if(active){setPipelineAvailable(false);setTerminalAvailable(false);setAutomationAvailable(false);setComms({receptionist:false,human:false,history:false});}});
    return ()=>{active=false};
  },[role,path]);
  const [showExpenses,setShowExpenses]=useState(false);
  useEffect(()=>{let current=true;fetch('/api/expenses/access',{cache:'no-store'}).then(r=>r.ok?r.json():{available:false}).then(v=>{if(current)setShowExpenses(v.available===true)}).catch(()=>{if(current)setShowExpenses(false)});return ()=>{current=false};},[role,path]);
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
          <nav aria-label={t('Workspace navigation')}>
            {[
              { href: '/clients', label: 'Clients', icon: 'users' as const },
              { href: '/requests', label: 'Requests', icon: 'clipboard' as const },
              { href: '/quotes', label: 'Quotes', icon: 'form' as const },
              { href: '/schedule', label: 'Schedule', icon:'calendar' as const },
              ...(showExpenses?[{ href: '/expenses', label: 'Expenses', icon:'form' as const }]:[]),
              {href:'/settings/language',label:'Language',icon:'profile' as const},
              { href:'/activity',label:'Account activity',icon:'clipboard' as const },
              { href: '/billing', label: 'Billing', icon:'form' as const },
              {href:'/reports',label:'Reports',icon:'clipboard' as const},
              {href:'/accounts',label:'Switch workspace',icon:'profile' as const},
              { href: '/ai', label: 'Assistant', icon:'form' as const },
              ...(['owner','admin'].includes(role)?[{href:'/marketplace',label:'App Marketplace',icon:'form' as const}]:[]),
              { href: '/developers', label: 'Developer applications', icon:'form' as const },
              { href: '/support', label: 'Support and onboarding', icon:'form' as const },
              ...(['owner','admin'].includes(role)?[{href:'/settings/security',label:'Account security',icon:'form' as const}]:[]),
              ...(websiteAvailable?[{href:'/website',label:'Website',icon:'form' as const}]:[]),
              ...(comms.receptionist?[{href:'/receptionist',label:'Receptionist',icon:'form' as const}]:[]),
              ...(comms.history?[{href:'/communications',label:'Communications',icon:'form' as const}]:[]),
              ...(comms.human?[{href:'/messages',label:'Message center',icon:'form' as const}]:[]),
              ...(marketingAvailable?[{href:'/marketing',label:'Marketing',icon:'form' as const}]:[]),
              ...(automationAvailable?[{href:'/automations',label:'Automations',icon:'form' as const}]:[]),
              { href: '/jobs', label: 'Jobs', icon:'work' as const },
              { href: '/field-records', label: 'Field records', icon:'form' as const },
              { href: '/workforce', label: 'Workforce', icon:'clock' as const },
              ...(pipelineAvailable?[{href:'/pipeline',label:'Sales pipeline',icon:'clipboard' as const}]:[]),
              ...(['owner', 'admin'].includes(role)
                ? [
                    { href: '/forms', label: 'Booking forms', icon: 'form' as const },
                    { href: '/settings/team', label: 'Team invitations', icon: 'profile' as const },
                    { href: '/settings/custom-fields', label: 'Custom fields', icon: 'form' as const },
                    {href:'/settings/exports',label:'Data exports',icon:'form' as const},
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
                {t(item.label)}
              </Link>
            ))}
          </nav>
          <div className="account">
            <div>
              <Icon name="profile" />
              {t(titleCase(role))}
            </div>
            <button disabled={busy} onClick={signout}>
              <Icon name="logout" />
              {t('Sign out')}
            </button>
            {error && <span role="alert">{t(error)}</span>}
          </div>
        </aside>
        <main>
          <div className="crumb">
            <span>{t('Workspace')}</span>
            <span aria-hidden="true">/</span>
            <Link href={group.url}>{t(group.name)}</Link>
          </div>
          {children}
        </main>
      </div>
    </WorkspaceContext.Provider>
  );
}
