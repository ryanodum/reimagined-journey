'use client';
import { useWebLocale } from '../WebLocale';
import { useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Alert, Feedback } from '../ui';
import { val } from './model';
import { useBillingMutation } from './commands';

export function downloadPdf(base64: string, filename: string) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
    url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export default function StatementExport({
  clientId,
  currency,
  today
}: {
  clientId: string;
  currency: string;
  today: string;
}) {
  const mutate = useBillingMutation();
  const { t } = useWebLocale();
  const [contacts, setContacts] = useState<{ id: string; name: string; email: string }[]>(),
    [error, setError] = useState(''),
    [info, setInfo] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    setContacts(undefined);
    setError('');
    graph<{ statementRecipients: { id: string; name: string; email: string }[] }>(
      'query($id:ID!){statementRecipients(clientId:$id)}',
      { id: clientId }
    )
      .then((r) => {
        if (current) setContacts(r.statementRecipients);
      })
      .catch(() => {
        if (current) setContacts(undefined);
      });
    return () => {
      current = false;
    };
  }, [clientId]);
  if (!contacts) return null;
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        setBusy(true);
        setError('');
        setInfo('');
        try {
          const r = await mutate<{ pdf: string; filename: string; recipient?: string }>(
            'exportClientStatement',
            'StatementExportInput',
            {
              clientId,
              currency,
              from: val(f, 'from'),
              to: val(f, 'to'),
              contactId: val(f, 'contact') || undefined
            }
          );
          downloadPdf(r.pdf, r.filename);
          setInfo(
            r.recipient
              ? t('Statement prepared for delivery to ') + r.recipient + '.'
              : t('Statement downloaded.')
          );
        } catch (err) {
          setError(message(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="wf-fields">
        <label>
          {t('From')}
          <input name="from" type="date" required defaultValue={today.slice(0, 7) + '-01'} />
        </label>
        <label>
          {t('Through')}
          <input name="to" type="date" required defaultValue={today} />
        </label>
        <label>
          {t('Delivery')}
          <select name="contact">
            <option value="">{t('Download only')}</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {t('Email ')}
                {c.name} · {c.email}
              </option>
            ))}
          </select>
        </label>
      </div>
      <button disabled={busy}>{t('Export statement PDF')}</button>
      <Feedback>{info}</Feedback>
      <Alert>{error}</Alert>
    </form>
  );
}
