'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { staffPost, message } from '../lib/staff';
import { Alert, Icon } from './ui';
import { useWebLocale } from './WebLocale';
import { OfficeBrand } from './workspace/OfficeIcon';
export function Login() {
  const { t } = useWebLocale();
  const [error, setError] = useState('');
  const [challenge, setChallenge] = useState<{ handle: string; maskedPhone: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [choices, setChoices] = useState<{id:string; displayName:string}[]>([]);
  const [company, setCompany] = useState(false);
  const [code, setCode] = useState('');
  useEffect(() => {
    const linked = new URLSearchParams(location.search).get('workspace');
    setCode(linked ?? localStorage.getItem('fieldwork.workspace') ?? '');
    setCompany(!!linked);
    setHydrated(true);
  }, []);
  const router = useRouter();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget, (event.nativeEvent as SubmitEvent).submitter);
    setError('');
    setBusy(true);
    try {
      if (challenge) {
        const result = await staffPost<{workspaceId:string}>('confirmLogin', {
          handle: challenge.handle,
          code: f.get('verification'),
          remember: f.get('remember') === 'on',
        });
        localStorage.setItem('fieldwork.workspace', result.workspaceId);
      } else {
        const result = await staffPost<{
          workspaceId?: string;
          requiresWorkspaceSelection?: boolean;
          workspaces: {id:string;displayName:string}[];
          handle?: string;
          verificationRequired?: boolean;
          maskedPhone?: string;
        }>('login', {
          tenantId: f.get('choice') || (company && code.trim()) || undefined,
          email: f.get('email'),
          password: f.get('password'),
          deviceRef: 'staff-web',
        });
        if (result.requiresWorkspaceSelection) {
          setChoices(result.workspaces);
          setBusy(false);
          return;
        }
        if (result.workspaceId) localStorage.setItem('fieldwork.workspace', result.workspaceId);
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
      setError(/pattern/.test(message(e)) ? 'Check the company code in your invitation.'
        : /workspace ID, email/.test(message(e)) ? 'Check your email and password.' : message(e));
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
          <form method="post" className="form" onKeyDown={e=>{if (choices.length && e.key==='Enter' && (e.target as HTMLElement).tagName!=='BUTTON') e.preventDefault();}} onSubmit={submit}>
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
                  Email
                  <input onChange={() => setChoices([])} name="email" type="email" autoComplete="username" required />
                </label>
                <label>
                  Password
                  <input type="password" name="password" autoComplete="current-password" required />
                </label>
                {choices.length ? <fieldset><legend>Choose your company</legend>
                  {choices.map(w => <button key={w.id} disabled={busy} name="choice" value={w.id}>{w.displayName}</button>)}
                </fieldset> : <><button type="button" onClick={() => setCompany(!company)}>Company code</button>
                  {company && <label>Company code<input name="workspace" value={code} onChange={e=>setCode(e.target.value)} /></label>}</>}
              </>
            )}
            <Alert>{error}</Alert>
            <button hidden={!!choices.length && !challenge} className="primary" disabled={busy || !hydrated}>
              {busy ? 'Signing in…' : challenge ? 'Verify code' : 'Sign in'}
              <Icon name="arrow" />
            </button>
            {challenge && <button type="button" onClick={()=>{setChallenge(null);setChoices([]);setError('');}}>Start over</button>}
          </form>
          <p><a href="/signup">{t('New to Fieldwork? Start a 14-day free trial')}</a></p>
          <p>
            <a href="/account/recover">Forgot your password?</a>{' '}
            <a href="/account/recover-phone">Recover your verification phone</a>
          </p>
        </div>
      </div>
    </main>
  );
}
