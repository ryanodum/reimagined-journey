'use client';
import { useState, useEffect } from 'react';
import { staffPost, message } from '../../../lib/staff';
import { Alert } from '../../../components/ui';
export default function Recover() {
  const [token, secret] = useState(''),
    [done, setDone] = useState(false),
    [error, fail] = useState(''),
    [busy, wait] = useState(false);
  const [company, setCompany] = useState(false), [code,setCode] = useState('');
  useEffect(() => {
    const linked = new URLSearchParams(location.search).get('workspace');
    setCode(linked ?? localStorage.getItem('fieldwork.workspace') ?? '');
    setCompany(!!linked);
    const t = new URLSearchParams(location.hash.slice(1)).get('reset');
    if (t) {
      secret(t);
      history.replaceState(null, '', location.pathname);
    }
  }, []);
  return (
    <main className="auth-shell">
      <div className="auth-card">
        <h1>{token ? 'Reset password' : 'Recover your account'}</h1>
        <Alert>{error}</Alert>
        {done ? (
          <p>
            {token
              ? 'Password changed. Sign in with the new password.'
              : 'If a matching account exists, a recovery link will arrive by email.'}
          </p>
        ) : (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const d = new FormData(e.currentTarget);
              wait(true);
              fail('');
              try {
                if (token) await staffPost('resetPassword', { token, password: d.get('password') });
                else await staffPost('recover', { tenantId: company ? code.trim() || undefined : undefined, email: d.get('email') });
                setDone(true);
              } catch (v) {
                fail(message(v));
              } finally {
                wait(false);
              }
            }}
          >
            {token ? (
              <label>
                New password (at least 15 characters)
                <input name="password" autoComplete="new-password" minLength={15} type="password" required />
              </label>
            ) : (
              <>
                <button type="button" onClick={()=>setCompany(!company)}>Company code</button>
                {company && <label>Company code<input required pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" title="Enter the company code from your invitation." value={code} onChange={e=>setCode(e.target.value)}/></label>}
                <label>
                  Email
                  <input name="email" type="email" required />
                </label>
              </>
            )}
            <button className="primary" disabled={busy}>
              {token ? 'Change password' : 'Request recovery link'}
            </button>
          </form>
        )}
        <p>
          <a href="/login">Sign in</a>
        </p>
      </div>
    </main>
  );
}
