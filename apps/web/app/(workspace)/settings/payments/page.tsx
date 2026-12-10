'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useStaffRead } from '../../../../lib/use-staff-read';
import { message } from '../../../../lib/staff';
import { formatMinor } from '../../../../lib/format-minor';
import { useWebLocale } from '../../../../components/WebLocale';
import { useWorkspace } from '../../../../components/WorkspaceContext';

type ConnectState = 'active' | 'restricted' | 'pending' | 'disabled' | 'not_started';
interface ConnectStatus {
  onboardingState: ConnectState;
  activationBlockedReason: string | null;
  currency: string;
  platformFeeBps: number;
  platformFeeFixedMinor: number;
  achFeeBps: number;
  achFeeCapMinor: number;
}
function feeSummary(status: ConnectStatus, locale: string) {
  const percent = new Intl.NumberFormat(locale,{style:'percent',maximumFractionDigits:2});
  const money = (minor:number) => formatMinor(String(minor),status.currency,locale);
  const fixed = status.platformFeeFixedMinor > 0 ? ' + ' + money(status.platformFeeFixedMinor) : '';
  const card = percent.format(status.platformFeeBps / 10000) + fixed;
  const ach = percent.format(status.achFeeBps / 10000), cap = money(status.achFeeCapMinor);
  return locale === 'es'
    ? `Además de las tarifas de procesamiento de Stripe, Fieldwork cobra ${card} por tarjeta y ${ach} por ACH (máximo de ${cap} por pago ACH).`
    : `In addition to Stripe’s processing fees, Fieldwork charges ${card} per card payment and ${ach} per ACH payment (capped at ${cap} per ACH payment).`;
}
async function connectRequest(action: 'connectOnboard' | 'connectRefresh' | 'connectStatus', signal?: AbortSignal) {
  const response = await fetch('/api/staff/' + action, {
    method:'POST', headers:{'content-type':'application/json'}, body:'{}', cache:'no-store', signal,
  });
  const result = await response.json();
  if (action === 'connectStatus' && response.status === 409 && result.activationBlockedReason) return result;
  if (!response.ok) throw new Error(result.error?.message ?? 'Stripe Connect is unavailable.');
  return result;
}

export default function PaymentsSettings() {
  const { legacyModules, role } = useWorkspace();
  const {t, locale} = useWebLocale();
  const data = useStaffRead<{status:string;card:boolean;ach:boolean;tap:boolean}>('{result:officePaymentStatus}',{},0);
  const [status,setStatus] = useState<ConnectStatus | null>(null);
  const state = status?.onboardingState;
  const start = state === 'not_started' || state === 'disabled';
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const owner = role === 'owner';
  useEffect(() => {
    if (!owner) return;
    const controller = new AbortController();
    const refresh = () => connectRequest('connectStatus',controller.signal).then(result => {
      if (!controller.signal.aborted) {setStatus(result); setError('');}
    }).catch(ex => {if (!controller.signal.aborted) setError(message(ex));});
    void refresh();
    window.addEventListener('focus',refresh);
    return () => {controller.abort(); window.removeEventListener('focus',refresh);};
  },[owner]);
  const spanish = locale === 'es';
  return <section className="panel form"><h1>{t('Payments')}</h1>
    {data?.error && <p role="alert">{data.error}</p>}
    {owner && <div>
      <h2>Stripe Connect</h2>
      {state && <span className="badge" role="status">{{
        active:t('Active'), pending:t('Pending'), restricted:t('Restricted'), disabled:t('Disabled'),
        not_started:spanish ? 'Sin conectar' : 'Not connected',
      }[state]}</span>}
      {status && <p>{feeSummary(status,locale)}</p>}
      {status?.activationBlockedReason && <p role="alert">{spanish
        ? 'Hay otra pasarela de pago activa. Desactívala para activar Stripe Connect.'
        : 'Another payment gateway is active. Disable it to activate Stripe Connect.'}</p>}
      {state && state !== 'active' && !status?.activationBlockedReason && <button disabled={busy} onClick={async () => {
        setBusy(true); setError('');
        try {
          const result = await connectRequest(start ? 'connectOnboard' : 'connectRefresh');
          window.location.assign(result.onboardingUrl);
        } catch(ex) {setError(message(ex)); setBusy(false);}
      }}>{start ? (spanish ? 'Conectar con Stripe' : 'Connect with Stripe') :
        (spanish ? 'Continuar la configuración' : 'Resume onboarding')}</button>}
    </div>}
    {data?.data && <><p>{t('Payment gateway')} · {t(data.data.status)}</p>
      <dl>{(['card','ach','tap'] as const).map((rail,i)=><div key={rail}><dt>{t(['Card','ACH','Tap to Pay'][i])}</dt>
        <dd>{t(data.data![rail]?'Available':'Unavailable')}</dd></div>)}</dl></>}
    {error && <p role="alert">{error}</p>}
    {legacyModules && <Link href="/settings/field-terminals">{t('Field terminals')}</Link>}
  </section>;
}
