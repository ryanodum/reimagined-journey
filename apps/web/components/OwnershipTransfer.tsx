'use client';
import { useState, type FormEvent } from 'react';
import { message, staffPost } from '../lib/staff';
import { useWebLocale } from './WebLocale';

type Props = {
  member: { id: string; displayName: string };
  canStart: boolean;
};

export default function OwnershipTransfer({ member, canStart }: Props) {
  const { t } = useWebLocale();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  function reset(stayOpen: boolean) {
    setRequestId(crypto.randomUUID());
    setSent(false);
    setCode('');
    setPassword('');
    setError('');
    setOpen(stayOpen);
  }
  // A committed transfer can change the current role before its response reaches the browser.
  // Keep the pending receipt accessible to this session until confirmation succeeds.
  if (!canStart && !sent) return null;
  if (!open) return <button onClick={() => setOpen(true)}>{t('Transfer workspace ownership')}</button>;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (sent) {
        await staffPost('confirmOwnership', { requestId, successorId: member.id, code });
        window.location.reload();
      } else {
        await staffPost('beginOwnership', { requestId, successorId: member.id, password });
        setPassword('');
        setSent(true);
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="form" onSubmit={submit}>
      <h3>{t('Transfer workspace ownership')}</h3>
      <p>
        {t('{name} will become the owner of this workspace. You will become an administrator.').replace(
          '{name}',
          () => member.displayName,
        )}
      </p>
      {sent ? (
        <>
          <p role="status">
            {t('A verification code was sent to your owner email address. It expires in ten minutes.')}
          </p>
          <label>
            {t('Ownership transfer code')}
            <input
              required
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </label>
        </>
      ) : (
        <label>
          {t('Current owner password')}
          <input
            required
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
      )}
      {error && <p role="alert">{t(error)}</p>}
      <button disabled={busy}>
        {t(sent ? 'Confirm ownership transfer' : 'Send ownership verification code')}
      </button>
      {sent && canStart && (
        <button type="button" disabled={busy} onClick={() => reset(true)}>
          {t('Request a new transfer code')}
        </button>
      )}
      <button type="button" disabled={busy} onClick={() => reset(false)}>
        {t('Cancel')}
      </button>
    </form>
  );
}
