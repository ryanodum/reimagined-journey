'use client';
import { useEffect, useState } from 'react';
import { graph, message, titleCase } from '../../lib/staff';
type Contact = {
  id: string;
  name: string;
  billing: boolean;
  emails: string[];
  phones: string[];
  emailAllowed: boolean;
  smsAllowed: boolean;
  preferences: Record<string, boolean>;
};
type Appointment = {
  trackingMemberId?: string;
  item: string;
  revision: number;
  kind: 'visit' | 'assessment';
  title: string;
  day: string;
  confirmed: boolean;
  contacts: Contact[];
  lastEta: number | null;
};
type Preview = {
  body: string;
  subject: string;
  recipient: string;
  linkEnabled: boolean;
  callback: string;
};
const purposes = [
  'booking',
  'reminder',
  'reschedule',
  'on_my_way',
  'followup',
  'quote_followup',
  'invoice_followup',
  'receipt',
];
const nameFor = (s: string) =>
  ({
    booking: 'Booking confirmation',
    on_my_way: 'On my way',
    followup: 'Job follow-up',
    quote_followup: 'Quote follow-up',
    invoice_followup: 'Invoice follow-up',
  })[s] ?? titleCase(s);
export async function mutation<T>(
  name: string,
  type: string,
  input: Record<string, unknown>,
  fields = ''
) {
  const data = await graph<Record<string, T>>(
    'mutation($input:' + type + '!){' + name + '(input:$input)' + fields + '}',
    { input: { ...input, commandId: crypto.randomUUID() } }
  );
  return data[name];
}
function ContactSelect({
  contacts,
  value,
  onChange,
}: {
  contacts: Contact[];
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <label>
      Recipient
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {contacts.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
            {c.billing ? ' · Billing contact' : ''}
          </option>
        ))}
      </select>
    </label>
  );
}
export function AppointmentActions({ id }: { id: string }) {
  const [team, setTeam] = useState<{ id: string; displayName: string }[]>([]),
    [reply, setReply] = useState('');
  useEffect(() => {
    graph<{ teamMembers: { id: string; displayName: string; state: string }[] }>(
      '{teamMembers(limit:100){id displayName state}}'
    )
      .then((r) => setTeam(r.teamMembers.filter((m) => m.state === 'active')))
      .catch(() => {});
  }, []);
  const [trackingUrl, setTrackingUrl] = useState('');
  const [slot, setSlot] = useState<Appointment>(),
    [contact, setContact] = useState(''),
    [kind, type] = useState('booking'),
    [channel, medium] = useState('email'),
    [body, edit] = useState(''),
    [includeLiveLink, setIncludeLiveLink] = useState(true),
    [eta, setEta] = useState(15),
    [preview, setPreview] = useState<Preview>(),
    [status, say] = useState(''),
    [busy, lock] = useState(false);
  useEffect(() => {
    let live = true;
    graph<{ serviceNoticeAppointment: Appointment }>(
      'query($id:ID!){serviceNoticeAppointment(scheduleId:$id)}',
      { id }
    )
      .then(({ serviceNoticeAppointment: v }) => {
        if (live) {
          setSlot(v);
          setContact(v.contacts[0]?.id ?? '');
          setEta(Math.max(5, Math.min(60, v.lastEta ?? 15)));
        }
      })
      .catch((e) => live && say(message(e)));
    return () => {
      live = false;
    };
  }, [id]);
  useEffect(() => {
    setPreview(undefined);
  }, [kind, channel, contact, body, eta, reply, includeLiveLink]);
  async function act(action: 'preview' | 'send' | 'skip') {
    if (!slot || !contact) return;
    lock(true);
    say('');
    try {
      const input = {
        scheduleId: slot.item,
        contactId: contact,
        expectedRevision: slot.revision,
        channel: kind === 'on_my_way' ? 'sms' : channel,
        ...(channel === 'email' && kind !== 'on_my_way' && reply ? { replyMemberId: reply } : {}),
        ...(body ? { body } : {}),
        ...(kind === 'on_my_way' ? { etaMinutes: eta, includeLiveLink, trackingMemberId: slot.trackingMemberId } : {}),
      };
      if (action === 'preview') {
        const v = await graph<{ appointmentNoticePreview: Preview }>(
          'query($kind:String!,$i:NoticeInput!){appointmentNoticePreview(kind:$kind,input:$i){body subject recipient callback linkEnabled}}',
          { kind, i: { ...input, commandId: crypto.randomUUID() } }
        );
        setPreview(v.appointmentNoticePreview);
      } else {
        const method = {
          booking: 'confirmScheduledBooking',
          reminder: 'sendAppointmentReminder',
          on_my_way: 'sendOnMyWay',
          reschedule: 'rescheduleVisitNotice',
        }[kind]!;
        const result = await mutation<{ trackingUrl?: string }>(
          method,
          'NoticeInput',
          { ...input, decision: action },
          '{state trackingUrl}',
        );
        setTrackingUrl(result.trackingUrl ?? '');
        say(action === 'skip' ? 'Reschedule notice skipped.' : 'Message queued for delivery.');
        setPreview(undefined);
      }
    } catch (e) {
      say(message(e));
    } finally {
      lock(false);
    }
  }
  return (
    <section className="card">
      <h1>Appointment messages</h1>
      {trackingUrl && (
        <a href={trackingUrl} target="_blank" rel="noreferrer">
          Open live arrival tracking
        </a>
      )}
      {slot && (
        <>
          <p>
            {slot.title} · {slot.day}
            {slot.confirmed ? ' · Confirmed' : ''}
          </p>
          <label>
            Message
            <select aria-label="Appointment message type" value={kind} onChange={(e) => type(e.target.value)}>
              {(slot.kind === 'visit'
                ? ['booking', 'reminder', 'reschedule', 'on_my_way']
                : ['booking', 'reminder']
              ).map((k) => (
                <option key={k} value={k}>
                  {nameFor(k)}
                </option>
              ))}
            </select>
          </label>
          <ContactSelect value={contact} contacts={slot.contacts} onChange={setContact} />
          {kind === 'on_my_way' ? (
            <label>
              Fallback arrival in minutes
              <input
                type="number"
                min={5}
                max={60}
                value={eta}
                onChange={(e) => setEta(Number(e.target.value))}
              />
            </label>
          ) : (
            <label>
              Channel
              <select aria-label="Delivery channel" value={channel} onChange={(e) => medium(e.target.value)}>
                <option value="email">Email</option>
                <option value="sms">SMS</option>
              </select>
            </label>
          )}
          {channel === 'email' && kind !== 'on_my_way' && team.length > 0 && (
            <label>
              Replies for this message
              <select value={reply} onChange={(e) => setReply(e.target.value)}>
                <option value="">Use work settings</option>
                {team.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Custom message (optional)
            <textarea value={body} onChange={(e) => edit(e.target.value)} />
          </label>
          <button disabled={busy || !contact} onClick={() => act('preview')}>
            Preview message
          </button>
          {preview && (
            <article>
              <h2>{preview.subject}</h2>
              <p>{preview.recipient}</p>
              <p>{preview.body}</p>
              {preview.linkEnabled && <small>Includes a secure appointment link.</small>}
              <button disabled={busy} onClick={() => act('send')}>
                Send message
              </button>
            </article>
          )}
          {kind === 'reschedule' && (
            <button disabled={busy} onClick={() => act('skip')}>
              Skip notification
            </button>
          )}
        </>
      )}
      <p role="status">{status}</p>
    </section>
  );
}
export function ContactNotices({ id, job }: { id: string; job?: boolean }) {
  const [contacts, setContacts] = useState<Contact[]>([]),
    [client, setClient] = useState(job ? '' : id),
    [chosen, choose] = useState(''),
    [body, edit] = useState(''),
    [survey, setSurvey] = useState(true),
    [status, say] = useState(''),
    [busy, lock] = useState(false);
  useEffect(() => {
    let live = true;
    (async () => {
      const clientId = job
        ? (await graph<{ job: { clientId: string } }>('query($id:ID!){job(id:$id){clientId}}', { id }))
            .job.clientId
        : id;
      const c = (
        await graph<{ serviceNoticeContacts: Contact[] }>(
          'query($id:ID!){serviceNoticeContacts(clientId:$id)}',
          { id: clientId }
        )
      ).serviceNoticeContacts;
      if (live) {
        setClient(clientId);
        setContacts(c);
        choose(c[0]?.id ?? '');
      }
    })().catch((e) => live && say(message(e)));
    return () => {
      live = false;
    };
  }, [id, job]);
  const person = contacts.find((c) => c.id === chosen);
  async function toggle(key: string, on: boolean) {
    lock(true);
    try {
      await mutation('configureContactNotices', 'NoticePreference', {
        clientId: client,
        contactId: chosen,
        purpose: key,
        allowed: on,
      });
      setContacts(
        contacts.map((c) =>
          c.id !== chosen ? c : { ...c, preferences: { ...c.preferences, [key]: on } }
        )
      );
      say('Preference saved.');
    } catch (e) {
      say(message(e));
    } finally {
      lock(false);
    }
  }
  async function send() {
    lock(true);
    try {
      await mutation(
        'sendJobSurvey',
        'NoticeSurvey',
        { jobId: id, contactId: chosen, includeSurvey: survey, ...(body ? { body } : {}) },
        '{state}'
      );
      say('Job follow-up queued.');
    } catch (e) {
      say(message(e));
    } finally {
      lock(false);
    }
  }
  return (
    <section className="card">
      <h1>{job ? 'Job follow-up' : 'Contact notifications'}</h1>
      <ContactSelect value={chosen} contacts={contacts} onChange={choose} />
      {person && (
        <p>
          {person.emailAllowed ? person.emails.join(', ') : 'Email disabled'} ·{' '}
          {person.smsAllowed ? person.phones.join(', ') : 'SMS disabled'}
        </p>
      )}
      {job ? (
        <>
          <label>
            Personal message (optional)
            <textarea value={body} onChange={(e) => edit(e.target.value)} />
          </label>
          <label>
            <input type="checkbox" checked={survey} onChange={(e) => setSurvey(e.target.checked)} />{' '}
            Include satisfaction survey
          </label>
          <button disabled={busy || !chosen} onClick={send}>
            Send follow-up
          </button>
        </>
      ) : (
        person &&
        purposes.map((k) => (
          <label key={k}>
            <input
              type="checkbox"
              checked={
                k === 'receipt' ? person.preferences[k] === true : person.preferences[k] !== false
              }
              disabled={busy}
              onChange={(e) => toggle(k, e.target.checked)}
            />
            {nameFor(k)}
          </label>
        ))
      )}
      <p role="status">{status}</p>
    </section>
  );
}
export function BrandedCompose({ initialClient = '' }: { initialClient?: string }) {
  const [clients, list] = useState<{ id: string; displayName: string }[]>([]),
    [search, filter] = useState(''),
    [client, select] = useState(initialClient),
    [contacts, setContacts] = useState<Contact[]>([]),
    [contact, choose] = useState(''),
    [subject, setSubject] = useState(''),
    [body, edit] = useState(''),
    [cc, setCc] = useState(''),
    [bcc, setBcc] = useState(''),
    [files, setFiles] = useState<File[]>([]),
    [status, say] = useState(''),
    [busy, lock] = useState(false);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      graph<{ clientDirectory: { id: string; displayName: string }[] }>(
        'query($search:String){clientDirectory(search:$search,limit:50){id displayName}}',
        { search }
      )
        .then((v) => live && list(v.clientDirectory))
        .catch((e) => live && say(message(e)));
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search]);
  useEffect(() => {
    let live = true;
    setContacts([]);
    choose('');
    if (client)
      graph<{ serviceNoticeContacts: Contact[] }>(
        'query($id:ID!){serviceNoticeContacts(clientId:$id)}',
        { id: client }
      )
        .then((v) => {
          if (live) {
            setContacts(v.serviceNoticeContacts);
            choose(v.serviceNoticeContacts[0]?.id ?? '');
          }
        })
        .catch((e) => live && say(message(e)));
    return () => {
      live = false;
    };
  }, [client]);
  async function send() {
    lock(true);
    say('');
    try {
      const fileIds: string[] = [];
      for (const f of files) {
        if (f.size > 2000000) throw new Error('Each attachment must be 2 MB or less.');
        const str = await new Promise<string>((ok, no) => {
          const r = new FileReader();
          r.onerror = () => no(Error('Cannot read attachment.'));
          r.onload = () => ok(String(r.result).split(',')[1]);
          r.readAsDataURL(f);
        });
        fileIds.push(
          await mutation<string>('uploadServiceNoticeFile', 'NoticeFile', {
            clientId: client,
            name: f.name,
            mimeType: f.type,
            base64: str,
          })
        );
      }
      const recipients = (v: string) =>
        v
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
      await mutation(
        'composeBrandedMessage',
        'GeneralMessage',
        {
          clientId: client,
          contactId: contact,
          subject,
          body,
          cc: recipients(cc),
          bcc: recipients(bcc),
          fileIds,
        },
        '{id}'
      );
      say('Message queued.');
      setSubject('');
      edit('');
      setFiles([]);
    } catch (e) {
      say(message(e));
    } finally {
      lock(false);
    }
  }
  return (
    <section className="card">
      <h1>Email a customer</h1>
      <label>
        Find client
        <input value={search} onChange={(e) => filter(e.target.value)} />
      </label>
      <label>
        Client
        <select value={client} onChange={(e) => select(e.target.value)}>
          <option value="">Choose a client</option>
          {clients.map((c) => (
            <option key={c.id} value={c.id}>
              {c.displayName}
            </option>
          ))}
        </select>
      </label>
      <ContactSelect value={contact} contacts={contacts} onChange={choose} />
      <label>
        Subject
        <input value={subject} onChange={(e) => setSubject(e.target.value)} />
      </label>
      <label>
        Message
        <textarea value={body} onChange={(e) => edit(e.target.value)} />
      </label>
      <label>
        Cc
        <input value={cc} onChange={(e) => setCc(e.target.value)} />
      </label>
      <label>
        Bcc
        <input value={bcc} onChange={(e) => setBcc(e.target.value)} />
      </label>
      <label>
        Attachments
        <input
          type="file"
          multiple
          accept="application/pdf,image/jpeg,image/png,image/webp"
          onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
        />
      </label>
      <button disabled={busy || !contact || !body || !subject} onClick={send}>
        Send email
      </button>
      <p role="status">{status}</p>
    </section>
  );
}

export function ReplyAlerts() {
  const [rows, setRows] = useState<
    { id: string; workType: string; subject: string | null; createdAt: string }[]
  >([]);
  useEffect(() => {
    let active = true;
    graph<{ replyWorkAlerts: typeof rows }>('{replyWorkAlerts}')
      .then((r) => active && setRows(r.replyWorkAlerts))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  return rows.length ? (
    <section className="card">
      <h2>Replies assigned to you</h2>
      <ul>
        {rows.map((row) => (
          <li key={row.id}>
            <strong>{row.subject || titleCase(row.workType)}</strong> ·{' '}
            {new Date(row.createdAt).toLocaleDateString()}
          </li>
        ))}
      </ul>
    </section>
  ) : null;
}
