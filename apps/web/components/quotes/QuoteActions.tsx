'use client';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useStaffRead } from '../../lib/use-staff-read';
import { graph, message } from '../../lib/staff';
import type { StaffQuote } from './model';
import type { Contact, Property } from '../../lib/models';
export function QuoteActions({
  quote,
  sendOpen, setSendOpen,
  dirty,
  reload,
  notify,
  problem
}: {
  quote: StaffQuote;
  dirty: boolean; sendOpen:boolean;setSendOpen:(v:boolean)=>void;
  reload: () => Promise<void>;
  notify: (v: string) => void;
  problem: (v: string) => void;
}) {
  const [contacts, setContacts] = useState<Contact[]>([]),
    [properties, setProperties] = useState<Property[]>([]),
    [recipient, setRecipient] = useState(''),
    [where, setWhere] = useState(quote.propertyId ?? '');
  const [channel, setChannel] = useState('email'),
    [customMessage,setCustomMessage]=useState(''),
    [pdf, setPdf] = useState(true),
    [attachmentIds, setAttachments] = useState<string[]>([]),
    [reminders, setReminders] = useState(''),
    [internal, setInternal] = useState('');
  const [name, setName] = useState(''),
    [templates, setTemplates] = useState<{ id: string; name: string; revision: number }[]>([]),
    [template, setTemplate] = useState(''),
    [lost, setLost] = useState(''),
    [busy, setBusy] = useState(false);
  const [conversion, setConversion] = useState<{ quoteId: string; jobId: string }>();
  const attempt = useRef({ key: '', id: '' });
  const history=useStaffRead<{id:string;channel:string;status:string;sentAt:string|null;viewedAt:string|null;approvedAt:string|null}[]>(
    'query($id:ID!){result:quoteDeliveries(quoteId:$id){id channel status sentAt viewedAt approvedAt}}',{id:quote.id},quote.revision);
  const editable = quote.availableFeatures.includes('FIN-002');
  async function fetchTemplates() {
    const d = await graph<{ quoteTemplates: { id: string; name: string; revision: number }[] }>(
      '{quoteTemplates{id name revision}}'
    );
    setTemplates(d.quoteTemplates);
  }
  useEffect(() => {
    let live = true;
    graph<{ clientDetail: { contacts: Contact[]; properties: Property[] } }>(
      'query($id:ID!){clientDetail(clientId:$id){contacts{id displayName methods{kind value}} properties{id label addressLine city}}}',
      { id: quote.clientId }
    )
      .then((d) => {
        if (live) {
          setContacts(d.clientDetail.contacts);
          setProperties(d.clientDetail.properties);
        }
      })
      .catch((e) => {
        if (live) problem(message(e));
      });
    return () => {
      live = false;
    };
  }, [quote.clientId, problem]);
  function offsets(value: string, max: number) {
    if (!value.trim()) return [];
    const list = value.split(',').map((s) => Number(s.trim()));
    if (list.length > max || list.some((i) => !Number.isInteger(i) || i < 1 || i > 90))
      throw new Error('Use one to 90 days for reminders, separated by commas.');
    return list;
  }
  async function run(
    action: string,
    type: string,
    input: Record<string, unknown>,
    label: string,
    after?: () => Promise<void>
  ) {
    if (busy) return;
    setBusy(true);
    problem('');
    try {
      const key = JSON.stringify([action, quote.id, quote.revision, input]);
      if (attempt.current.key !== key) attempt.current = { key, id: crypto.randomUUID() };
      const payload = {
        quoteId: quote.id,
        expectedRevision: quote.revision,
        ...input,
        [action === 'sendQuote' ? 'commandId' : 'requestId']: attempt.current.id
      };
      const fields = action === 'convertQuoteToJob' ? 'id jobId' : 'id';
      const result = await graph<Record<string, { id: string; jobId?: string }>>(
        `mutation($input:${type}!){${action}(input:$input){${fields}}}`, { input: payload }
      );
      const jobId = result[action].jobId;
      if (jobId) setConversion({ quoteId: quote.id, jobId });
      await reload();
      if (after) await after();
      notify(label);
    } catch (e) {
      problem(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="quote-panel">
      <h2>Quote actions</h2>
      {conversion?.quoteId === quote.id && <div><Link href={'/jobs/' + conversion.jobId}>Open created job</Link>
        <Link href={'/jobs/'+conversion.jobId+'/schedule#first-visit'}>Schedule first visit</Link></div>}
      {!!history?.data?.length && <section><h3>Delivery history</h3><ul>{history.data.map(d=><li key={d.id}>{d.channel} · {d.status}
        {d.sentAt && <p>Sent · {new Date(d.sentAt).toLocaleString()}</p>}
        {d.viewedAt && <p>Viewed · {new Date(d.viewedAt).toLocaleString()}</p>}
        {d.approvedAt && <p>Approved · {new Date(d.approvedAt).toLocaleString()}</p>}</li>)}</ul></section>}
      {dirty && <p>Save your changes to use these actions.</p>}
      <fieldset disabled={busy || dirty} className="quote-action-list">
        {quote.availableFeatures.includes('FIN-011') && <details><summary>Capture customer approval</summary>
          <form onSubmit={e=>{e.preventDefault();const f=new FormData(e.currentTarget),name=String(f.get('signer') ?? '').trim();
            void run('captureOnsiteApproval','ApproveQuoteInput',{selectedOptionId:f.get('optionId') || null,selectedIds:f.getAll('addon'),
              consent:true,...(name?{signature:{method:'typed',name,consent:true}}:{})},'Customer approval recorded.');}}>
            {!!quote.options?.length && <label>Proposal<select name="optionId" required defaultValue=""><option value="" disabled>Choose one</option>{quote.options.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
            {quote.lines.filter(l=>l.optional).map(l=><label key={l.id}><input type="checkbox" name="addon" value={l.id} defaultChecked={l.preselected}/>{l.name}</label>)}
            <label>Customer signature<input name="signer" required={quote.signatureRequired}/></label>
            <label><input type="checkbox" required/>Customer approves this proposal and its terms</label><button>Record approval</button>
          </form></details>}
        {editable && (
          <>
            <details hidden={!quote.availableFeatures.includes('FIN-003')}>
              <summary>Quote templates</summary>
              <label>
                Template name
                <input value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <button
                disabled={!name.trim()}
                type="button"
                onClick={() =>
                  run(
                    'saveQuoteTemplate',
                    'SaveQuoteTemplateInput',
                    { name },
                    'Template saved.',
                    fetchTemplates
                  )
                }
              >
                Save as template
              </button>
              <button type="button" onClick={() => fetchTemplates().catch((e) => problem(message(e)))}>
                Browse templates
              </button>
              {templates.length > 0 && (
                <>
                  <label>
                    Apply template
                    <select value={template} onChange={(e) => setTemplate(e.target.value)}>
                      <option value="">Select a template</option>
                      {templates.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    disabled={!template}
                    type="button"
                    onClick={() =>
                      run(
                        'applyQuoteTemplate',
                        'ApplyQuoteTemplateInput',
                        { templateId: template },
                        'Template applied.'
                      )
                    }
                  >
                    Apply to draft
                  </button>
                </>
              )}
            </details>
            {sendOpen && <section className="form panel" id="quote-send" aria-label="Send quote"><h3>Send quote</h3>
              <label>
                Recipient
                <select
                  aria-label="Recipient"
                  value={recipient}
                  onChange={(e) => setRecipient(e.target.value)}
                >
                  <option value="">Select a contact</option>
                  {contacts.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.displayName} · {c.methods.map(m=>m.value).join(' · ')}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Delivery channel
                <select value={channel} onChange={(e) => setChannel(e.target.value)}>
                  <option value="email">Email</option>
                  <option value="sms">SMS</option>
                </select>
              </label>
              <label>Customer message<textarea value={customMessage} maxLength={channel==='sms'?1000:6000}
                onChange={e=>setCustomMessage(e.target.value)}/></label>
              {channel === 'email' && (
                <>
                  <label className="quote-check">
                    <input type="checkbox" checked={pdf} onChange={(e) => setPdf(e.target.checked)} />
                    Include PDF
                  </label>
                  {quote.sections
                    .filter((s) => s.kind === 'attachments')
                    .flatMap((s) => s.assetIds)
                    .map((a, i) => (
                      <label key={a} className="quote-check">
                        <input
                          type="checkbox"
                          checked={attachmentIds.includes(a)}
                          onChange={(e) =>
                            setAttachments(
                              e.target.checked ? [...attachmentIds, a] : attachmentIds.filter((x) => x !== a)
                            )
                          }
                        />
                        Include attachment {i + 1}
                      </label>
                    ))}
                </>
              )}
              <label>
                Customer follow-up days
                <input
                  value={reminders}
                  onChange={(e) => setReminders(e.target.value)}
                  placeholder="For example, 7, 14"
                />
              </label>
              <div>{[3,7,14].map(days=><button type="button" key={days} aria-pressed={reminders===String(days)} onClick={()=>setReminders(String(days))}>{days}d</button>)}</div>
              <label>
                Staff reminder days
                <input value={internal} onChange={(e) => setInternal(e.target.value)} />
              </label>
              <button
                type="button"
                className="primary"
                disabled={!recipient}
                onClick={() => {
                  try {
                    void run(
                      'sendQuote',
                      'SendQuoteInput',
                      {
                        contactId: recipient, message:customMessage,
                        channel,
                        includePdf: channel === 'email' && pdf,
                        attachmentIds: channel === 'email' ? attachmentIds : [],
                        reminderDays: offsets(reminders, 2),
                        internalReminderDays: offsets(internal, 30)
                      },
                      'Quote queued for delivery.'
                    );
                  } catch (e) {
                    problem(message(e));
                  }
                }}
              >
                Send to customer
              </button>
              <button type="button" onClick={()=>setSendOpen(false)}>Close</button>
            </section>}
          </>
        )}
        {quote.status === 'approved' && (
          <details>
            <summary>Convert to job</summary>
            <label>
              Job property
              <select value={where} onChange={(e) => setWhere(e.target.value)}>
                <option value="">Select a property</option>
                {properties.map((p) => (
                  <option value={p.id} key={p.id}>
                    {p.label || p.addressLine}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="primary"
              type="button"
              disabled={!where}
              onClick={() =>
                run(
                  'convertQuoteToJob',
                  'ConvertQuoteInput',
                  { propertyId: where },
                  'Job created from the signed quote.'
                )
              }
            >
              Create job
            </button>
          </details>
        )}
        {['archived','awaiting_response'].includes(quote.status) && (
          <button type="button" onClick={() => run('reopenQuote', 'ReopenQuoteInput', {}, 'Quote reopened.')}>
            {quote.status==='awaiting_response' ? 'Revise quote and validity date' : 'Reopen quote'}
          </button>
        )}
        {['draft', 'awaiting_response', 'changes_requested'].includes(quote.status) && (
          <details>
            <summary>Archive quote</summary>
            <label>
              Loss reason
              <input value={lost} onChange={(e) => setLost(e.target.value)} />
            </label>
            <button
              type="button"
              onClick={() =>
                run('archiveQuote', 'ArchiveQuoteInput', { reason: lost.trim() || null }, 'Quote archived.')
              }
            >
              Archive this quote
            </button>
          </details>
        )}
      </fieldset>
    </section>
  );
}
