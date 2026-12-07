'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { graph, message } from '../lib/staff';
interface View {
  title: string;
  revision: number;
  extended: boolean;
  contacts: { id: string; name: string }[];
  records: { id: string; state: string; revision: number; scopeMessage: string | null; signed: boolean }[];
}
export function JobAgreements({ jobId, kind,collapsible=false }: { collapsible?:boolean;jobId: string; kind: 'service_contract' | 'change_order' }) {
  const [v, set] = useState<View | null>(null),
    [err, error] = useState(''),
    [busy, setBusy] = useState(false),
    [msg, notice] = useState('');
  const load = useCallback(
    async () =>
      set(
        (
          await graph<{ jobPartnerAgreements: View }>(
            'query($j:ID!,$k:String!){jobPartnerAgreements(jobId:$j,kind:$k)}',
            { j: jobId, k: kind },
          )
        ).jobPartnerAgreements,
      ),
    [jobId, kind],
  );
  useEffect(() => {
    load().catch((e) => error(message(e)));
  }, [load]);
  const change = kind === 'change_order';
  async function action(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    error('');
    try {
      await fn();
      await load();
      notice(ok);
    } catch (e) {
      error(message(e));
    } finally {
      setBusy(false);
    }
  }
  function draft(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!v) return;
    const f = new FormData(e.currentTarget),
      op = change ? 'requestChangeOrderSignature' : 'draftRecurringAgreement';
    void action(
      () =>
        graph('mutation($i:JobAgreementInput!){' + op + '(input:$i)}', {
          i: {
            jobId,
            commandId: crypto.randomUUID(),
            revision: v.revision,
            templateId: f.get('template'),
            signerRole: f.get('role'),
            contactId: f.get('contact'),
            scopeMessage: change ? f.get('scope') : undefined,
            includeWorkDetails: f.has('details'),
          },
        }),
      'Envelope draft queued. Refresh to see its status.',
    );
  }
  if (collapsible && !v) return null;
  const content=(
    <section>
      <Link href={'/jobs/' + jobId}>← Job</Link>
      <h1>{change ? 'Change orders' : 'Service agreements'}</h1>
      {err && (
        <p role="alert">
          {err} <Link href="/integrations/docusign">DocuSign connection</Link>
        </p>
      )}
      {msg && <p role="status">{msg}</p>}
      {v && (
        <>
          <p>
            {v.title} · Scope revision {v.revision}
          </p>
          <form className="panel form" onSubmit={draft}>
            <h2>{change ? 'New scope change' : 'New service agreement'}</h2>
            <label>
              DocuSign template ID
              <input name="template" required />
            </label>
            <label>
              Template signer role
              <input name="role" defaultValue="Customer" required />
            </label>
            <label>
              Customer signer
              <select name="contact" required defaultValue="">
                <option disabled value="">
                  Choose contact
                </option>
                {v.contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            {change && (
              <label>
                Scope change for the signer
                <textarea name="scope" maxLength={2000} required />
              </label>
            )}
            {v.extended && (
              <label>
                <input type="checkbox" name="details" />
                Include job and property fields
              </label>
            )}
            <button className="primary" disabled={busy || !v.contacts.length}>
              Draft envelope
            </button>
          </form>
          <div className="panel">
            <h2>Signature history</h2>
            <button disabled={busy} onClick={() => action(load, 'Signature history refreshed.')}>
              Refresh status
            </button>
            {v.records.length === 0 && <p>No envelopes on this job.</p>}
            {v.records.map((r) => (
              <article key={r.id}>
                <h3>Revision {r.revision}</h3>
                <p>{r.state}</p>
                {r.scopeMessage && <p>{r.scopeMessage}</p>}
                {r.signed && <a href={'/api/agreements/' + r.id}>Download signed PDF</a>}
                {r.state === 'draft' && r.revision === v.revision && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      action(
                        () =>
                          graph('mutation($i:ProviderWorkInput!){queueProviderWork(input:$i)}', {
                            i: {
                              provider: 'docusign',
                              commandId: crypto.randomUUID(),
                              operation: 'agreement.send',
                              inputs: { envelopeId: r.id },
                            },
                          }),
                        'Envelope delivery queued.',
                      )
                    }
                  >
                    Send for signature
                  </button>
                )}
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
  return collapsible ? <details><summary>DocuSign envelopes</summary>{content}</details> : content;
}
