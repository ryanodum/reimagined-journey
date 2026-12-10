'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useStaffRead } from '../../../../lib/use-staff-read';
import { graph, message } from '../../../../lib/staff';
import { useWebLocale } from '../../../../components/WebLocale';
import { useWorkspace } from '../../../../components/WorkspaceContext';
export default function PaymentsSettings() {
  const { legacyModules } = useWorkspace();
  const {t} = useWebLocale();
  const data = useStaffRead<{status:string;card:boolean;ach:boolean;tap:boolean}>('{result:officePaymentStatus}',{},0);
  const [busy,setBusy]=useState(false), [sent,setSent]=useState(false), [error,setError]=useState('');
  return <section className="panel form"><h1>{t('Payments')}</h1>
    {data?.error && <p role="alert">{data.error}</p>}
    {data?.data && <><p>{t('Payment gateway')} · {t(data.data.status)}</p>
      <dl>{(['card','ach','tap'] as const).map((rail,i)=><div key={rail}><dt>{t(['Card','ACH','Tap to Pay'][i])}</dt>
        <dd>{t(data.data![rail]?'Available':'Unavailable')}</dd></div>)}</dl>
      {data.data.status !== 'active' && <button disabled={busy || sent} onClick={async()=>{
        setBusy(true); setError('');
        try {await graph('mutation($i:SupportCaseInput!){openSupportCase(input:$i)}',{i:{queue:'standard',channel:'email',summary:'Please help activate live card payments for our business.'}});setSent(true);}
        catch(ex){setError(message(ex));} finally {setBusy(false);}
      }}>{t(sent?'Activation request sent':'Request payments activation')}</button>}</>}
    {error && <p role="alert">{error}</p>}
    {legacyModules && <Link href="/settings/field-terminals">{t('Field terminals')}</Link>}
  </section>;
}
