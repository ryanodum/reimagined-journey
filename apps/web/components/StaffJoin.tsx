'use client';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { staffPost } from '../lib/staff';

type Preview = {
  name: string;
  workspace: string;
  email: string;
  role: string;
  locale: 'en' | 'es';
  existingCredential: boolean;
};
const copy = {
  en: {
    title: 'Join your team',
    opening: 'Opening your invitation…',
    unavailable: 'This invitation is unavailable. Ask a workspace administrator for a new link.',
    newPassword: 'Create a password',
    password: 'Current Fieldwork password',
    hint: 'Use at least 15 characters.',
    confirm: 'Confirm password',
    mismatch: 'The passwords must match.',
    action: 'Accept invitation and sign in',
    busy: 'Signing in…',
    error: 'Could not accept the invitation. Check your password or ask for a new link.',
    workspace: 'Workspace',
    email: 'Email',
    role: 'Team role',
  },
  es: {
    title: 'Únete a tu equipo',
    opening: 'Abriendo tu invitación…',
    unavailable:
      'Esta invitación ya no está disponible. Solicita un enlace nuevo al administrador.',
    newPassword: 'Crea una contraseña',
    password: 'Contraseña actual de Fieldwork',
    hint: 'Usa al menos 15 caracteres.',
    confirm: 'Confirma la contraseña',
    mismatch: 'Las contraseñas deben coincidir.',
    action: 'Aceptar la invitación e iniciar sesión',
    busy: 'Iniciando sesión…',
    error: 'No se pudo aceptar la invitación. Revisa la contraseña o solicita un enlace nuevo.',
    workspace: 'Espacio de trabajo',
    email: 'Correo electrónico',
    role: 'Función en el equipo',
  },
};
const roleNames: Record<string, [string, string]> = {
  admin: ['Administrator', 'Administrador'],
  manager: ['Manager', 'Gerente'],
  crew_lead: ['Crew lead', 'Jefe de equipo'],
  senior_field_crew: ['Senior field crew', 'Técnico de campo sénior'],
  field_crew: ['Field crew', 'Técnico de campo'],
};
export function StaffJoin() {
  const router = useRouter(),
    secret = useRef<{ tenantId: string; token: string } | null>(null);
  const [lang, setLang] = useState<'en' | 'es'>('en'),
    [entry, setEntry] = useState<Preview | null>(null),
    [lost, setLost] = useState(false),
    [busy, setBusy] = useState(false),
    [password, setPassword] = useState(''),
    [confirm, setConfirm] = useState(''),
    [error, setError] = useState('');
  const c = copy[lang];
  useEffect(() => {
    let current = true;
    setLang(navigator.language.startsWith('es') ? 'es' : 'en');
    if (!secret.current) {
      const m = /^#([a-f\d-]{36})\.([A-Za-z0-9_-]{43})$/i.exec(location.hash);
      history.replaceState(null, '', location.pathname);
      if (!m) {
        setLost(true);
        return;
      }
      secret.current = { tenantId: m[1], token: m[2] };
    }
    staffPost<Preview>('invitationPreview', secret.current)
      .then((data) => {
        if (current) {
          setEntry(data);
          setLang(data.locale);
        }
      })
      .catch(() => {
        if (current) setLost(true);
      });
    return () => {
      current = false;
    };
  }, []);
  async function accept(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !secret.current || !entry) return;
    setError('');
    if (!entry.existingCredential && password !== confirm) {
      setError(c.mismatch);
      return;
    }
    setBusy(true);
    try {
      await staffPost('invitationAccept', { ...secret.current, password });
      secret.current = null;
      setPassword('');
      setConfirm('');
      router.replace('/schedule');
      router.refresh();
    } catch {
      setError(c.error);
      setBusy(false);
    }
  }
  return (
    <main className="login" lang={lang}>
      <section className="login-brand"><p className="brand">Fieldwork<span aria-hidden="true">.</span></p>
        {entry&&<div className="login-title">{entry.workspace}</div>}</section>
      <section className="login-panel"><div>

        <h1>{c.title}</h1>
        {lost ? (
          <><p role="alert">{c.unavailable}</p><a href="/login">{lang==='es'?'Volver a iniciar sesión':'Return to sign in'}</a></>
        ) : !entry ? (
          <p role="status">{c.opening}</p>
        ) : (
          <>
            <dl>

              <dt>{c.role}</dt>
              <dd>{roleNames[entry.role]?.[lang === 'es' ? 1 : 0] ?? entry.role}</dd>
              <dt>{c.email}</dt>
              <dd>{entry.email}</dd>
            </dl>
            <form className="form" onSubmit={accept}>
              <label>
                {entry.existingCredential ? c.password : c.newPassword}
                <input
                  type="password"
                  autoComplete={entry.existingCredential ? 'current-password' : 'new-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  minLength={entry.existingCredential ? 1 : 15}
                  maxLength={1024}
                  required
                />
              </label>
              {!entry.existingCredential && (
                <>
                  <p>{c.hint}</p>
                  <label>
                    {c.confirm}
                    <input
                      autoComplete="new-password"
                      type="password"
                      value={confirm}
                      onChange={(e) => setConfirm(e.target.value)}
                      required
                    />
                  </label>
                </>
              )}
              {error && <p role="alert">{error}</p>}
              <button className="primary" disabled={busy} type="submit">
                {busy ? c.busy : c.action}
              </button>
            </form>
          </>
        )}
      </div></section>
    </main>
  );
}
