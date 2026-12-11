'use client';
import { expectedWorkspaceHeader } from '../../../../../../packages/contracts/src/workspace-actor';
import { useWorkspaceActor } from '../../../../components/WorkspaceActor';
import { useEffect, useState } from 'react';
import { NoticeSettings } from '../../../../components/notices/NoticeSettings';
import { useWebLocale } from '../../../../components/WebLocale';

interface Settings {
  emailSenderName: string;
  companyReplyEmail: string;
  platformEmailReady: boolean;
}
async function request(actor: string, action: string, body: unknown, signal?: AbortSignal): Promise<Settings> {
  const response = await fetch('/api/staff/' + action, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [expectedWorkspaceHeader]: actor },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error();
  return response.json();
}
export default function Page() {
  const actor = useWorkspaceActor();
  return <EmailSettings key={actor} actor={actor} />;
}
function EmailSettings({ actor }: { actor: string }) {
  const { locale } = useWebLocale(),
    es = locale === 'es';
  const [data, setData] = useState<Settings>(),
    [state, setState] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'error'>('loading');
  useEffect(() => {
    const controller = new AbortController();
    request(actor, 'comms', {}, controller.signal)
      .then((s) => {
        setData(s);
        setState('ready');
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('error');
      });
    return () => controller.abort();
  }, [actor]);
  return (
    <>
      <section className="panel">
        <h2>{es ? 'Remitente de correo' : 'Email sender'}</h2>
        {data && (
          <>
            <p role="status">
              {data.platformEmailReady
                ? es
                  ? 'Resend está listo. Puedes enviar correo sin configurar DNS.'
                  : 'Resend is ready. You can send email without configuring DNS.'
                : es
                  ? 'El remitente de la plataforma está pendiente de configuración.'
                  : 'The platform sender is awaiting configuration.'}
            </p>
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                setState('saving');
                try {
                  setData(await request(actor, 'commsSave', Object.fromEntries(form)));
                  setState('saved');
                } catch {
                  setState('error');
                }
              }}
            >
              <label>
                {es ? 'Nombre del remitente' : 'Sender display name'}
                <input name="emailSenderName" required maxLength={120} defaultValue={data.emailSenderName} />
              </label>
              <p>{data.emailSenderName} via Fieldwork</p>
              <label>
                {es ? 'Dirección de respuesta' : 'Reply-to address'}
                <input
                  name="companyReplyEmail"
                  type="email"
                  maxLength={254}
                  defaultValue={data.companyReplyEmail}
                />
              </label>
              <button disabled={state === 'saving'}>{es ? 'Guardar remitente' : 'Save email sender'}</button>
            </form>
          </>
        )}
        <p aria-live="polite">
          {state === 'loading'
            ? es
              ? 'Cargando…'
              : 'Loading…'
            : state === 'saved'
              ? es
                ? 'Remitente guardado.'
                : 'Email sender saved.'
              : state === 'error'
                ? es
                  ? 'No se pudo acceder a la configuración del remitente.'
                  : 'Could not access email sender settings.'
                : ''}
        </p>
      </section>
      <NoticeSettings />
    </>
  );
}
