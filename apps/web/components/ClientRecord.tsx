'use client';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import type { Client } from '../lib/models';
import { detailFields } from '../lib/models';
import { graph, message, titleCase } from '../lib/staff';
import { ClientEditor, ContactEditor, PropertyEditor } from './RecordEditors';
import { RecordForm, value } from './RecordForm';
import { MembershipsPanel } from './MembershipsPanel';
import { EquipmentPanel } from './EquipmentPanel';
import { RecordCustomFields } from './RecordCustomFields';
import { ClientBalances } from './ClientBalances';
import { useOffice } from './workspace/OfficeContext';
import { useStaffRead } from '../lib/use-staff-read';
import { CustomerHistory } from './CustomerHistory';
import { useWorkspace } from './WorkspaceContext';
import { Alert, Feedback, Icon, Monogram } from './ui';
type Edit = {
  kind: 'client' | 'property' | 'contact' | 'inquiry' | 'archive' | 'convert' | 'assign';
  id?: string;
};
export function ClientRecord({ id }: { id: string }) {
  const [client, setClient] = useState<Client | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [refresh, reload] = useState(0),
    [edit, setEdit] = useState<Edit | null>(null);
  const {card}=useOffice();
  const summary=useStaffRead<{nextVisit:string|null;lastService:string|null;openQuotes:number|null}>('query($id:ID!){result:officeClientSummary(clientId:$id)}',{id},refresh)?.data;
  const { portalOrigin } = useWorkspace();
  const [mediaAvailable,setMediaAvailable]=useState(false);
  const [insightLinks, setInsightLinks] = useState<string[]>([]);
  const [actions, setActions] = useState<string[]>([]),
    [hubBusy, setHubBusy] = useState(false);
  const [tagInput, setTagInput] = useState('');
  async function editTag(label: string, remove: boolean) {
    try {
      await graph('mutation($i:BulkTagClientsInput!){bulkTagClients(input:$i)}', {
        i: {
          requestId: crypto.randomUUID(),
          clientIds: [id],
          add: remove ? [] : [label],
          remove: remove ? [label] : [],
        },
      });
      setTagInput('');
      reload((n) => n + 1);
    } catch (e) {
      setError(message(e));
    }
  }
  async function archiveProperty(p: Client['properties'][number]) {
    const op = p.archivedAt ? 'restoreProperty' : 'archiveProperty';
    try {
      await graph('mutation($i:ArchivePropertyInput!){' + op + '(input:$i){id}}', {
        i: { requestId: crypto.randomUUID(), clientId: id, propertyId: p.id, expectedRevision: p.revision },
      });
      reload((n) => n + 1);
    } catch (e) {
      setError(message(e));
    }
  }
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (client?.id === id && ['#contacts', '#memberships'].includes(window.location.hash))
      document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, [id, client?.id]);
  const propertyVersions = client?.properties.map((p) => p.id + '-' + p.revision).join(',') ?? '';
  useEffect(() => {
    let live = true;
    if (!propertyVersions) {
      setInsightLinks([]);
      return;
    }
    graph<{ propertyIntelligenceLinks: string[] }>(
      'query Links($client:ID!){propertyIntelligenceLinks(clientId:$client)}',
      { client: id }
    )
      .then((r) => {
        if (live) setInsightLinks(r.propertyIntelligenceLinks);
      })
      .catch(() => {
        if (live) setInsightLinks([]);
      });
    return () => {
      live = false;
    };
  }, [id, propertyVersions]);

  useEffect(() => {
    let active = true;
    setError('');
    graph<{ clientDetail: Client; clientActions: string[]; clientMediaAvailable: boolean }>(
      `query Record($id:ID!){clientDetail(clientId:$id,includeArchivedProperties:true){${detailFields}} clientActions(clientId:$id) clientMediaAvailable(clientId:$id)}`,
      { id },
    )
      .then((r) => {
        if (active) {
          setClient(r.clientDetail);
          setActions(r.clientActions);
          setMediaAvailable(r.clientMediaAvailable);
        }
      })
      .catch((e) => {
        if (active) setError(message(e));
      });
    return () => {
      active = false;
    };
  }, [id, refresh]);
  useEffect(() => {
    if (edit) {
      editor.current?.scrollIntoView({ block: 'start' });
      editor.current?.querySelector<HTMLElement>('input,button')?.focus({ preventScroll: true });
    }
  }, [edit]);
  function begin(next: Edit) {
    setNotice('');
    setEdit(next);
  }
  function done(text: string, needsRefresh = false) {
    setNotice(text);
    setEdit(null);
    if (needsRefresh) reload((n) => n + 1);
  }
  async function hub(contactId: string, preview: boolean) {
    setHubBusy(true);
    setError('');
    setNotice('');
    try {
      if (preview) {
        const r = await graph<{ startHubPreview: { sessionToken: string } }>(
          'mutation Preview($input:HubContactInput!){startHubPreview(input:$input){sessionToken}}',
          { input: { clientId: id, contactId } }
        );
        const destination = new URL('/', portalOrigin);
        destination.hash = 'preview=' + encodeURIComponent(r.startHubPreview.sessionToken);
        window.location.assign(destination.href);
      } else {
        await graph('mutation Invite($input:HubContactInput!){issueHubInvitation(input:$input){accepted}}', {
          input: { clientId: id, contactId },
        });
        setNotice('Client Hub invitation queued for delivery.');
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setHubBusy(false);
    }
  }
  const back = (
    <Link className="back" href="/clients">
      <Icon name="back" />
      Client directory
    </Link>
  );
  if (!client)
    return (
      <>
        {back}
        <Alert>{error}</Alert>
        {error ? (
          <button onClick={() => reload((n) => n + 1)}>Retry</button>
        ) : (
          <p role="status">Loading client record…</p>
        )}
      </>
    );
  const props = { client, onCancel: () => setEdit(null) };
  return (
    <>
      {back}
      <header className="pagehead">
        <div className="record-title">
          <Monogram name={client.displayName} />
          <div>
            <h1>{client.displayName}</h1>
            <div className="meta">
              {titleCase(client.kind)}
              <span>·</span>
              <span className={'status ' + client.lifecycle}>{titleCase(client.lifecycle)}</span>
              {client.archived && <span className="status">Archived</span>}
            </div>
          </div>
        </div>
        <div className="actions">
          <Link className="secondary" href={'/clients/' + id + '/contacts'}>
            Notification preferences
          </Link>
          {mediaAvailable && (
            <Link className="secondary" href={'/clients/' + id + '/media'}>
              Files &amp; media
            </Link>
          )}
          {actions.includes('editClient') && (
            <button className="primary" onClick={() => begin({ kind: 'client' })}>
              Edit client
            </button>
          )}
          {card?.actions.includes('quotes') && <Link href={'/quotes/new?client='+id}>New quote</Link>}
          {card?.actions.includes('jobs') && <Link href={'/jobs/new?client='+id}>New job</Link>}
          {card?.actions.includes('invoices') && <Link href={'/billing?client='+id+'#new-invoice'}>New invoice</Link>}
          {actions.includes('recordInquiry') && <Link href={'/requests/new?client='+id}>Record request</Link>}
        </div>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      <section className="panel cols"><ClientBalances clientId={id} summary/>
        {summary && <dl><dt>Next upcoming visit</dt><dd>{summary.nextVisit?new Date(summary.nextVisit).toLocaleString():'—'}</dd>
          {summary.openQuotes!==null && <><dt>Open quotes</dt><dd>{summary.openQuotes}</dd></>}
          <dt>Last service</dt><dd>{summary.lastService?new Date(summary.lastService).toLocaleDateString():'—'}</dd></dl>}
      </section>
      <div ref={editor}>
        {edit?.kind === 'client' && (
          <ClientEditor
            {...props}
            onSaved={(next) => {
              setClient({ ...client, ...next });
              done('Client details saved.');
            }}
          />
        )}
        {edit?.kind === 'property' && (
          <PropertyEditor
            key={edit.id || 'new-property'}
            {...props}
            property={client.properties.find((p) => p.id === edit.id)}
            onSaved={(next) => {
              setClient({
                ...client,
                properties: [...client.properties.filter((p) => p.id !== next.id), next],
              });
              done('Property saved.');
            }}
          />
        )}
        {edit?.kind === 'contact' && (
          <ContactEditor
            key={edit.id || 'new-contact'}
            {...props}
            contact={client.contacts.find((c) => c.id === edit.id)}
            onSaved={(next) => {
              setClient({ ...client, contacts: [...client.contacts.filter((c) => c.id !== next.id), next] });
              done('Contact saved.');
            }}
          />
        )}
        {edit?.kind === 'inquiry' && (
          <Inquiry
            client={client}
            onSaved={() => done('Request recorded. Review it in Requests.')}
            onCancel={() => setEdit(null)}
          />
        )}
        {edit?.kind === 'assign' && (
          <RecordForm
            title="Assign property contact"
            submitLabel="Assign contact"
            operation="assignPropertyContact"
            inputType="AssignPropertyContactInput"
            fields=""
            prepare={(d) => ({
              clientId: id,
              propertyId: edit.id,
              contactId: value(d, 'contact'),
              billingContact: d.has('billing'),
            })}
            onSaved={() => done('Property contact assigned.', true)}
            onCancel={() => setEdit(null)}
          >
            <label>
              Contact
              <select name="contact" required>
                {client.contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.displayName}
                  </option>
                ))}
              </select>
            </label>
            <label className="check">
              <input name="billing" type="checkbox" />
              Billing contact for this property
            </label>
          </RecordForm>
        )}
        {edit?.kind === 'archive' && (
          <RecordForm
            title={client.archived ? 'Restore this client?' : 'Archive this client?'}
            submitLabel={client.archived ? 'Restore client' : 'Archive client'}
            operation="setClientArchived"
            inputType="SetClientArchivedInput"
            fields="{id}"
            prepare={() => ({ clientId: id, expectedRevision: client.revision, archived: !client.archived })}
            onSaved={() => done(client.archived ? 'Client restored.' : 'Client archived.', true)}
            onCancel={() => setEdit(null)}
          >
            <p>The record will move to the {client.archived ? 'current' : 'archived'} directory.</p>
          </RecordForm>
        )}
        {edit?.kind === 'convert' && (
          <RecordForm
            title="Convert this lead to a client?"
            submitLabel="Confirm conversion"
            operation="convertLead"
            inputType="ConvertLeadInput"
            fields="{id}"
            prepare={() => ({ clientId: id })}
            onSaved={() => done('Lead converted to client.', true)}
            onCancel={() => setEdit(null)}
          >
            <p>This permanently advances the record to client status.</p>
          </RecordForm>
        )}
      </div>
      <section className="record-section">
        <div className="split">
          <h2>Properties</h2>
          {actions.includes('createProperty') && (
            <button className="secondary" onClick={() => begin({ kind: 'property' })}>
              <Icon name="plus" />
              Add property
            </button>
          )}
        </div>
        <div className="list">
          {client.properties.length ? (
            client.properties.map((p) => (
              <div key={p.id}>
                <div className="detail-row">
                  <span className="square">
                    <Icon name="pin" />
                  </span>
                  <div className="row-content">
                    <strong>{p.label || p.addressLine}</strong>
                    <p>
                      {[p.label ? p.addressLine : null, p.city, p.region, p.postalCode, p.countryCode]
                        .filter(Boolean)
                        .join(', ')}
                    </p>
                    {p.contactIds.length > 0 && (
                      <small>
                        {client.contacts
                          .filter((c) => p.contactIds.includes(c.id))
                          .map((c) => c.displayName)
                          .join(', ')}
                      </small>
                    )}
                  </div>
                  <div className="actions">
                    {client.contacts.length > 0 && actions.includes('assignPropertyContact') && (
                      <button className="text-button" onClick={() => begin({ kind: 'assign', id: p.id })}>
                        Assign contact
                      </button>
                    )}
                    <Link className="text-button" href={'/properties/' + p.id + '/measurements'}>
                      Roof measurements
                    </Link>
                    {insightLinks.includes(p.id) && (
                      <Link className="text-button" href={'/properties/' + p.id + '/intelligence'}>
                        Property insights
                      </Link>
                    )}
                    {actions.includes('updateProperty') && (
                      <button className="secondary" onClick={() => begin({ kind: 'property', id: p.id })}>
                        Edit
                      </button>
                    )}
                  </div>
                </div>
                <div className="property-custom">
                  {actions.includes('updateProperty') && (
                    <button onClick={() => archiveProperty(p)}>
                      {p.archivedAt ? 'Restore property' : 'Archive property'}
                    </button>
                  )}
                  {p.archivedAt && <span>Archived property</span>}
                  <EquipmentPanel propertyId={p.id} clientId={id} />
                  <RecordCustomFields entityKind="property" entityId={p.id} />
                </div>
              </div>
            ))
          ) : (
            <p className="empty">No service properties on this record.</p>
          )}
        </div>
      </section>
      <section id="contacts" className="record-section">
        <div className="split">
          <h2>Contacts</h2>
          {actions.includes('createClientContact') && (
            <button className="secondary" onClick={() => begin({ kind: 'contact' })}>
              <Icon name="plus" />
              Add contact
            </button>
          )}
        </div>
        <div className="list">
          {client.contacts.length ? (
            client.contacts.map((c) => (
              <div className="detail-row" key={c.id}>
                <Monogram name={c.displayName} />
                <div className="row-content">
                  <strong>{c.displayName}</strong>
                  <p>
                    {[
                      c.roleLabel,
                      c.billingContact ? 'Billing contact' : null,
                      c.hubAccess ? 'Hub access' : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                  {c.methods.map((m) => (
                    <small key={m.id}>
                      {m.kind==='email' ? <a href={'mailto:'+m.value}>{m.value}</a> : <><a href={'tel:'+m.value}>{m.value}</a> · <a href={'sms:'+m.value}>SMS</a></>}
                      {m.label ? ' · ' + m.label : ''}
                    </small>
                  ))}
                </div>
                <div className="actions contact-actions">
                  {c.hubAccess && actions.includes('issueHubInvitation') && (
                    <button className="text-button" disabled={hubBusy} onClick={() => hub(c.id, false)}>
                      Invite to Client Hub
                    </button>
                  )}
                  {c.hubAccess && actions.includes('startHubPreview') && (
                    <button className="text-button" disabled={hubBusy} onClick={() => hub(c.id, true)}>
                      Read-only preview
                    </button>
                  )}
                  {actions.includes('updateClientContact') && (
                    <button className="secondary" onClick={() => begin({ kind: 'contact', id: c.id })}>
                      Edit
                    </button>
                  )}
                </div>
              </div>
            ))
          ) : (
            <p className="empty">No contacts on this record.</p>
          )}
        </div>
      </section>
      {(actions.includes('bulkTagClients') || client.tags.length > 0 || client.attributions.length > 0) && (
        <section className="record-section">
          <h2>Tags and attribution</h2>
          <div className="meta">
            {client.tags.map((t) => (
              <span className="status" key={t}>
                {t}{' '}
                {actions.includes('bulkTagClients') && (
                  <button aria-label={'Remove tag ' + t} onClick={() => editTag(t, true)}>
                    ×
                  </button>
                )}
              </span>
            ))}
          </div>
          {actions.includes('bulkTagClients') && (
            <label>
              Add tag <input value={tagInput} onChange={(e) => setTagInput(e.target.value)} />
              <button disabled={!tagInput.trim()} onClick={() => editTag(tagInput.trim(), false)}>
                Add
              </button>
            </label>
          )}
          {client.attributions.map((a, i) => (
            <p key={i}>{[a.source, a.medium, a.campaign, a.term, a.content].filter(Boolean).join(' / ')}</p>
          ))}
        </section>
      )}
      <div id="memberships">
        <MembershipsPanel clientId={id} />
      </div>
      <RecordCustomFields entityKind="client" entityId={id} />
      {client.contacts.some((contact) => contact.methods.some((m) => m.kind === 'phone')) && (
        <Link href={'/clients/' + id + '/call'}>Call from Quo</Link>
      )}
      {client.billingAddress && (
        <section className="panel">
          <h2>Billing address</h2>
          <address>
            {client.billingAddress.addressLine}
            <br />
            {client.billingAddress.line2 && (
              <>
                {client.billingAddress.line2}
                <br />
              </>
            )}
            {[client.billingAddress.city, client.billingAddress.region, client.billingAddress.postalCode]
              .filter(Boolean)
              .join(' ')}
            <br />
            {client.billingAddress.countryCode}
          </address>
        </section>
      )}
      <CustomerHistory clientId={id} />
      <div className="actions record-tools">
        {client.lifecycle === 'lead' && actions.includes('convertLead') && (
          <button className="secondary" onClick={() => begin({ kind: 'convert' })}>
            Convert to client
          </button>
        )}
        {actions.includes('setClientArchived') && (
          <button className="text-button" onClick={() => begin({ kind: 'archive' })}>
            {client.archived ? 'Restore client' : 'Archive client'}
          </button>
        )}
      </div>
    </>
  );
}
export function Inquiry({
  client,
  onSaved,
  onCancel,
}: {
  client: Client;
  onSaved: (id:string) => void;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const key = useRef<{ signature: string; id: string } | null>(null);
  return (
    <form
      className="form panel active-form"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError('');
        const d = new FormData(event.currentTarget);
        const input = {
          clientId: client.id,
          propertyId: value(d, 'property') || null,
          summary: value(d, 'summary'),
        };
        const signature = JSON.stringify(input);
        if (key.current?.signature !== signature) key.current = { signature, id: crypto.randomUUID() };
        try {
          const result=await graph<{recordInquiry:{id:string}}>('mutation Inquiry($input:RecordInquiryInput!){recordInquiry(input:$input){id}}', {
            input: { ...input, commandId: key.current.id },
          });
          onSaved(result.recordInquiry.id);
        } catch (e) {
          setError(message(e));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>Record request</h2>
      <label>
        Summary
        <textarea name="summary" required rows={3} />
      </label>
      <label>
        Property
        <select name="property" aria-label="Property">
          <option value="">No property selected</option>
          {client.properties
            .filter((p) => !p.archivedAt)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.label || p.addressLine}
              </option>
            ))}
        </select>
      </label>
      <Alert>{error}</Alert>
      <div className="actions">
        <button className="primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save request'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
