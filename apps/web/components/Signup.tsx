'use client';
import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { message } from '../lib/staff';
import { OfficeBrand } from './workspace/OfficeIcon';
import { useWebLocale } from './WebLocale';

export function Signup() {
  const { t } = useWebLocale();
  const router = useRouter();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch('/api/staff/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...Object.fromEntries(form),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message ?? 'Could not create your workspace.');
      localStorage.setItem('fieldwork.workspace', result.workspaceId);
      router.replace('/today');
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
      </section>
      <div className="login-panel">
        <div>
          <h1>{t('Start your 14-day free trial')}</h1>
          <form method="post" className="form" onSubmit={submit}>
            <label>
              {t('Business name')}
              <input name="businessName" autoComplete="organization" maxLength={160} required />
            </label>
            <label>
              {t('Your name')}
              <input name="ownerName" autoComplete="name" maxLength={160} required />
            </label>
            <label>
              {t('Email')}
              <input name="email" type="email" autoComplete="email" maxLength={254} required />
            </label>
            <label>
              {t('Password (15 or more characters)')}
              <input type="password" name="password" autoComplete="new-password" minLength={15} required />
            </label>
            <label>
              {t('Plan')}
              <select name="plan" defaultValue="Solo">
                <option value="Solo">{t('Solo · $39/month for one user')}</option>
                <option value="Crew">{t('Crew · $99/month for up to 10 users')}</option>
              </select>
            </label>
            <label>
              {t('Country')}
              <select name="country" defaultValue="US">
                <option value="US">{t('United States')}</option>
                <option value="CA">{t('Canada')}</option>
              </select>
            </label>
            {error && <p role="alert">{t(error)}</p>}
            <button className="primary" disabled={busy}>
              {t('Create workspace')}
            </button>
          </form>
          <p>
            <a href="/login">{t('Sign in')}</a>
          </p>
        </div>
      </div>
    </main>
  );
}
