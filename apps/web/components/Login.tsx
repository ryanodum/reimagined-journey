'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { staffPost, message } from '../lib/staff';
import { Alert, Icon } from './ui';
export function Login() {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const router = useRouter();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    setError('');
    setBusy(true);
    try {
      await staffPost('login', {
        tenantId: f.get('workspace'),
        email: f.get('email'),
        password: f.get('password'),
        deviceRef: 'staff-web',
      });
      const value=new URLSearchParams(window.location.search).get('returnTo');
      let destination='/clients';
      if(value){const target=new URL(value,window.location.origin);if(target.origin===window.location.origin&&target.pathname==='/developers/consent')destination=target.pathname+target.search;}
      router.replace(destination);
      router.refresh();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  return (
    <main className="login">
      <section className="login-brand">
        <div className="brand">
          Fieldwork<span>.</span>
        </div>
        <div className="login-title">Staff workspace</div>
      </section>
      <div className="login-panel">
        <div>
          <h1>Sign in</h1>
          <p className="subtitle">Use your staff account to open your workspace.</p>
          <form method="post" className="form" onSubmit={submit}>
            <label>
              Workspace ID
              <input required name="workspace" autoComplete="organization" spellCheck={false} />
            </label>
            <label>
              Email
              <input name="email" type="email" autoComplete="username" required />
            </label>
            <label>
              Password
              <input type="password" name="password" autoComplete="current-password" required />
            </label>
            <Alert>{error}</Alert>
            <button className="primary" disabled={busy || !hydrated}>
              {busy ? 'Signing in…' : 'Sign in'}
              <Icon name="arrow" />
            </button>
          </form>
        </div>
      </div>
    </main>
  );
}
