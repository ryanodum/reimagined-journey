'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { staffPost, message } from '../lib/staff';
import { Alert, Icon } from './ui';
import { OfficeBrand } from './workspace/OfficeIcon';
export function Login() {
  const [error, setError] = useState('');
  const [challenge, setChallenge] = useState<{ handle: string; maskedPhone: string } | null>(null);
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
      if (challenge) {
        await staffPost('confirmLogin', {
          handle: challenge.handle,
          code: f.get('verification'),
          remember: f.get('remember') === 'on',
        });
      } else {
        const result = await staffPost<{
          handle?: string;
          verificationRequired?: boolean;
          maskedPhone?: string;
        }>('login', {
          tenantId: f.get('workspace'),
          email: f.get('email'),
          password: f.get('password'),
          deviceRef: 'staff-web',
        });
        if (result.verificationRequired && result.handle) {
          setChallenge({ handle: result.handle, maskedPhone: result.maskedPhone ?? '' });
          setBusy(false);
          return;
        }
      }
      const value = new URLSearchParams(window.location.search).get('returnTo');
      let destination = '/today';
      if (value) {
        const target = new URL(value, window.location.origin);
        if (target.origin === window.location.origin && target.pathname === '/developers/consent')
          destination = target.pathname + target.search;
      }
      router.replace(destination);
      router.refresh();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  return (
    <main className="login office-login">
      <section className="login-brand">
        <OfficeBrand />
        <div className="login-title">Staff workspace</div>
      </section>
      <div className="login-panel">
        <div>
          <h1>Sign in</h1>
          <p className="subtitle">Use your staff account to open your workspace.</p>
          <form method="post" className="form" onSubmit={submit}>
            {challenge ? (
              <>
                <label>
                  {challenge.maskedPhone
                    ? 'SMS code sent to ' + challenge.maskedPhone
                    : 'Enter the code from your authenticator app'}
                  <input
                    name="verification"
                    autoComplete="one-time-code"
                    inputMode="numeric"
                    pattern="[0-9]{6}"
                    required
                  />
                </label>
                {challenge.maskedPhone && (
                  <label>
                    <span>
                      <input type="checkbox" name="remember" />
                      Remember this device for 30 days
                    </span>
                  </label>
                )}
              </>
            ) : (
              <>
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
              </>
            )}
            <Alert>{error}</Alert>
            <button className="primary" disabled={busy || !hydrated}>
              {busy ? 'Signing in…' : challenge ? 'Verify code' : 'Sign in'}
              <Icon name="arrow" />
            </button>
          </form>
          <p>
            <a href="/account/recover">Forgot your password?</a>{' '}
            <a href="/account/recover-phone">Recover your verification phone</a>
          </p>
        </div>
      </div>
    </main>
  );
}
