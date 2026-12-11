'use client';
import { expectedWorkspaceHeader } from '../../../../../../../packages/contracts/src/workspace-actor';
import { useWorkspaceActor } from '../../../../../components/WorkspaceActor';
import { useEffect, useState } from 'react';
import { ReceptionistOperations } from '../../../../../components/ReceptionistOperations';
import { useWebLocale } from '../../../../../components/WebLocale';

type Registration = 'a2p_10dlc' | 'toll_free';
interface Settings {
  smsFromE164: string | null;
  maskedSid: string | null;
  registrationType: Registration | 'none';
  registrationState: string;
  registrationDetails: { simulator?: boolean; rejectionReason?: string; legalName?: string };
  timezone: string;
  smsQuietHoursEnabled: boolean;
  smsQuietStartHour: number;
  smsQuietEndHour: number;
  usage: {
    cycleMonth: string;
    plan: string;
    usedSegments: number;
    includedSegments: number;
    extraPackSegments: number;
    overageSegments: number;
    overageEnabled: boolean;
    overageCapSegments: number;
    meteredBillingEnabled: boolean;
    meteredBillingConfigured: boolean;
  };
}
async function action(actor: string, name: string, input: unknown, signal?: AbortSignal): Promise<Settings> {
  const response = await fetch('/api/staff/' + name, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [expectedWorkspaceHeader]: actor },
    body: JSON.stringify(input),
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}
const states: Record<string, [string, string]> = {
  not_started: ['Not started', 'Sin iniciar'],
  draft: ['Draft', 'Borrador'],
  submitted: ['Submitted', 'En revisión'],
  verified: ['Verified', 'Verificado'],
  rejected: ['Rejected', 'Rechazado'],
};
export default function Page() {
  const actor = useWorkspaceActor();
  return <SmsSettings key={actor} actor={actor} />;
}
function SmsSettings({ actor }: { actor: string }) {
  const { locale } = useWebLocale(),
    es = locale === 'es',
    tr = (en: string, spanish: string) => (es ? spanish : en);
  const [s, set] = useState<Settings>(),
    [type, choose] = useState<Registration>('a2p_10dlc'),
    [busy, lock] = useState(false);
  const [status, say] = useState<'loading' | 'saved' | 'error' | 'ready'>('loading');
  useEffect(() => {
    const c = new AbortController();
    action(actor, 'comms', {}, c.signal)
      .then((v) => {
        set(v);
        if (v.registrationType !== 'none') choose(v.registrationType);
        say('ready');
      })
      .catch(() => {
        if (!c.signal.aborted) say('error');
      });
    return () => c.abort();
  }, [actor]);
  useEffect(() => {
    if (s?.registrationState !== 'submitted' || busy) return;
    const c = new AbortController();
    const timer = setTimeout(() => {
      action(actor, 'commsSync', {}, c.signal)
        .then(set)
        .catch(() => {
          if (!c.signal.aborted) say('error');
        });
    }, 30000);
    return () => {
      clearTimeout(timer);
      c.abort();
    };
  }, [actor, s, busy]);
  async function submit(name: string, input: unknown) {
    lock(true);
    try {
      set(await action(actor, name, input));
      say('saved');
    } catch {
      say('error');
    } finally {
      lock(false);
    }
  }
  const field = (name: string, en: string, spanish: string, inputType = 'text') => (
    <label key={name}>
      {tr(en, spanish)}
      <input required name={name} type={inputType} maxLength={inputType === 'url' ? 2048 : 300} />
    </label>
  );
  return (
    <>
      <section className="panel">
        <h2>{tr('Business text messaging', 'Mensajes de texto de la empresa')}</h2>
        {s && (
          <>
            <p>
              {tr('Registration', 'Registro')} · <strong>{states[s.registrationState]?.[es ? 1 : 0]}</strong>
              {s.smsFromE164 && ' · ' + s.smsFromE164} {s.maskedSid}
            </p>
            {s.registrationDetails.rejectionReason && (
              <p role="alert">{s.registrationDetails.rejectionReason}</p>
            )}
            {!s.smsFromE164 ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit('commsProvision', { registrationType: type });
                }}
              >
                <label>
                  {tr('Number type', 'Tipo de número')}
                  <select value={type} onChange={(e) => choose(e.target.value as Registration)}>
                    <option value="a2p_10dlc">
                      {tr('US local number (A2P 10DLC)', 'Número local de EE. UU. (A2P 10DLC)')}
                    </option>
                    <option value="toll_free">{tr('Toll-free number', 'Número gratuito')}</option>
                  </select>
                </label>
                <button disabled={busy}>{tr('Provision SMS number', 'Obtener número SMS')}</button>
              </form>
            ) : s.registrationState === 'submitted' ? (
              <button disabled={busy} onClick={() => submit('commsSync', {})}>
                {tr('Check registration status', 'Consultar estado del registro')}
              </button>
            ) : (
              (!s.registrationDetails.legalName || s.registrationState !== 'verified') && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    void submit('commsRegister', {
                      ...Object.fromEntries(f),
                      registrationType: type,
                      sampleMessages: [f.get('sample1'), f.get('sample2')],
                    });
                  }}
                >
                  <fieldset disabled={busy}>
                    <legend>
                      {type === 'a2p_10dlc'
                        ? tr('A2P 10DLC registration', 'Registro A2P 10DLC')
                        : tr('Toll-free verification', 'Verificación de número gratuito')}
                    </legend>
                    {field('legalName', 'Legal business name', 'Razón social')}
                    {field(
                      'businessId',
                      'Employer identification number (EIN)',
                      'Número de identificación patronal (EIN)',
                    )}
                    {field('businessAddress', 'Business street address', 'Dirección de la empresa')}
                    {field('city', 'City', 'Ciudad')}
                    {field('region', 'State', 'Estado')}
                    {field('postalCode', 'ZIP code', 'Código postal')}
                    {field('website', 'Business website', 'Sitio web de la empresa', 'url')}
                    {field('firstName', 'Contact first name', 'Nombre del contacto')}
                    {field('lastName', 'Contact last name', 'Apellido del contacto')}
                    {field('contactEmail', 'Contact email', 'Correo del contacto', 'email')}
                    {field('contactPhone', 'Contact phone', 'Teléfono del contacto', 'tel')}
                    {type === 'a2p_10dlc' && (
                      <>
                        <label>
                          {tr('Business structure', 'Estructura empresarial')}
                          <select name="businessType">
                            <option value="Limited Liability Corporation">
                              {tr('Limited liability company', 'Sociedad de responsabilidad limitada')}
                            </option>
                            <option value="Corporation">{tr('Corporation', 'Corporación')}</option>
                            <option value="Partnership">{tr('Partnership', 'Sociedad colectiva')}</option>
                          </select>
                        </label>
                        <label>
                          {tr('Industry', 'Sector')}
                          <select name="industry">
                            <option value="CONSTRUCTION">{tr('Construction', 'Construcción')}</option>
                            <option value="PROFESSIONAL_SERVICES">
                              {tr('Professional services', 'Servicios profesionales')}
                            </option>
                            <option value="REAL_ESTATE">{tr('Real estate', 'Bienes raíces')}</option>
                          </select>
                        </label>
                        {field('businessTitle', 'Contact job title', 'Cargo del contacto')}
                        <label>
                          {tr('Representative role', 'Función del representante')}
                          <select name="jobPosition">
                            <option value="Director">{tr('Director', 'Director')}</option>
                            <option value="CEO">{tr('Chief executive', 'Director ejecutivo')}</option>
                            <option value="Other">{tr('Other', 'Otra')}</option>
                          </select>
                        </label>
                      </>
                    )}
                    {field('privacyUrl', 'Privacy policy URL', 'URL de la política de privacidad', 'url')}
                    {field('termsUrl', 'Terms URL', 'URL de los términos', 'url')}
                    {type === 'toll_free' &&
                      field(
                        'optInProofUrl',
                        'Web opt-in screenshot URL',
                        'URL de la captura del consentimiento web',
                        'url',
                      )}
                    {[
                      [
                        'optInDescription',
                        'How do customers opt in?',
                        '¿Cómo dan su consentimiento los clientes?',
                      ],
                      ['sample1', 'First sample message', 'Primer mensaje de ejemplo'],
                      ['sample2', 'Second sample message', 'Segundo mensaje de ejemplo'],
                    ].map(([name, en, spanish]) => (
                      <label key={name}>
                        {tr(en, spanish)}
                        <textarea
                          required
                          name={name}
                          maxLength={name === 'optInDescription' ? 2048 : 1024}
                        />
                      </label>
                    ))}
                    <button>{tr('Submit for verification', 'Enviar para verificación')}</button>
                  </fieldset>
                </form>
              )
            )}
            <h3>{tr('Monthly SMS segments', 'Segmentos SMS mensuales')}</h3>
            <p>
              {s.usage.cycleMonth} · {s.usage.plan} · {s.usage.usedSegments} /{' '}
              {s.usage.includedSegments + s.usage.extraPackSegments}
            </p>
            <p>
              {s.usage.meteredBillingEnabled
                ? tr('Metered SMS overage is on.', 'Los excedentes SMS se facturan por uso.')
                : s.usage.meteredBillingConfigured
                  ? tr('Metered SMS overage is off.', 'La facturación por excedentes SMS está desactivada.')
                  : tr('SMS is limited to included and prepaid segments.', 'Los SMS se limitan a los segmentos incluidos y prepagados.')}
              {' '}{tr('Monthly safety cap for metered overage', 'Tope mensual para excedentes facturados')} · {s.usage.overageCapSegments}
            </p>
            {s.usage.overageSegments > 0 && <p>
              {tr('Overage segments', 'Segmentos excedentes')} · {s.usage.overageSegments}
              {' · '}{tr('Packs of 500', 'Paquetes de 500')} · {Math.ceil(s.usage.overageSegments / 500)}
            </p>}
            <meter
              aria-label={tr('Monthly usage', 'Uso mensual')}
              min={0}
              max={Math.max(1, s.usage.includedSegments + s.usage.extraPackSegments)}
              value={Math.min(s.usage.usedSegments, s.usage.includedSegments + s.usage.extraPackSegments)}
            />
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void submit('commsSave', {
                  smsQuietHoursEnabled: f.has('quiet'),
                  smsQuietStartHour: Number(f.get('start')),
                  smsQuietEndHour: Number(f.get('end')),
                  smsOverageEnabled: f.has('overage'),
                });
              }}
            >
              <fieldset disabled={busy}>
                <legend>{tr('SMS delivery preferences', 'Preferencias de envío SMS')}</legend>
                <label>
                  <input type="checkbox" name="overage" disabled={!s.usage.meteredBillingConfigured && !s.usage.extraPackSegments && !s.usage.overageEnabled} defaultChecked={s.usage.overageEnabled} />
                  {tr(
                    'Enable SMS overage',
                    'Permitir excedentes SMS',
                  )}
                </label>
                <label>
                  <input type="checkbox" name="quiet" defaultChecked={s.smsQuietHoursEnabled} />
                  {tr(
                    'Defer automated reminders during quiet hours',
                    'Posponer recordatorios automáticos durante el horario de descanso',
                  )}
                </label>
                <p>{s.timezone}</p>
                {(
                  [
                    ['start', s.smsQuietStartHour, tr('Start hour', 'Hora de inicio')],
                    ['end', s.smsQuietEndHour, tr('End hour', 'Hora de fin')],
                  ] as const
                ).map(([name, value, label]) => (
                  <label key={name}>
                    {label}
                    <select name={name} defaultValue={value}>
                      {Array.from({ length: 24 }, (_, h) => (
                        <option key={h} value={h}>
                          {String(h).padStart(2, '0')}:00
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
                <button>{tr('Save SMS preferences', 'Guardar preferencias SMS')}</button>
              </fieldset>
            </form>
          </>
        )}
        <p aria-live="polite">
          {status === 'loading'
            ? tr('Loading…', 'Cargando…')
            : status === 'error'
              ? tr(
                  'Could not complete the request. Check your settings and access.',
                  'No se pudo completar la solicitud. Revisa la configuración y tus permisos.',
                )
              : status === 'saved'
                ? tr('Settings updated.', 'Configuración actualizada.')
                : ''}
        </p>
      </section>
      <ReceptionistOperations screen="routing" />
    </>
  );
}
