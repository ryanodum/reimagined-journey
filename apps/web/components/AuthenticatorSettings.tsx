'use client';
import { useState } from 'react';
import { message, staffPost } from '../lib/staff';
import { usePanelQuery } from './enterprise-forms';
export function AuthenticatorSettings() {
  const { data, error, refresh } = usePanelQuery<{ myAuthenticatorEnabled: boolean }>(
    '{myAuthenticatorEnabled}',
  );
  const [setup, setSetup] = useState(''),
    [busy, setBusy] = useState(false),
    [feedback, notify] = useState('');
  const enabled = data?.myAuthenticatorEnabled;
  return (
    <section>
      <h2>Authenticator app</h2>
      {setup && (
        <p>
          Enter this setup key in your authenticator app <code>{setup}</code>
        </p>
      )}
      {(error || feedback) && <p role="status">{error || feedback}</p>}
      {data && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            setBusy(true);
            notify('');
            try {
              if (!enabled && !setup) {
                const r = await staffPost<{ secret: string }>('enrollTotp', { password: f.get('password') });
                setSetup(r.secret);
              } else {
                await staffPost(enabled ? 'disableTotp' : 'verifyTotp', { code: f.get('code') });
                setSetup('');
                await refresh();
                notify(enabled ? 'Authenticator disabled.' : 'Authenticator enabled.');
              }
            } catch (e) {
              notify(message(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          {enabled || setup ? (
            <label>
              Authenticator code
              <input key="code" name="code" required pattern="[0-9]{6}" autoComplete="one-time-code" />
            </label>
          ) : (
            <label>
              Current password
              <input
                key="password"
                type="password"
                name="password"
                required
                autoComplete="current-password"
              />
            </label>
          )}
          <button disabled={busy}>
            {enabled ? 'Disable authenticator' : setup ? 'Verify authenticator' : 'Set up authenticator'}
          </button>
        </form>
      )}
    </section>
  );
}
