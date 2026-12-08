'use client';
import { ServiceAddress } from './ServiceAddress';
import { readServiceAddress } from '../lib/service-address';
import { BillingAddress, readBillingAddress } from './BillingAddress';
import { LeadSourcePicker } from './RecordEditors';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';
import { graph, message } from '../lib/staff';
import { Alert, Icon } from './ui';
export function NewClient({fromQuote=false, initialName=''}:{fromQuote?:boolean;initialName?:string}) {
  const back=fromQuote?'/quotes/new?q='+encodeURIComponent(initialName):'/clients';
  const router = useRouter();
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const pending = useRef<{ signature: string; id: string } | null>(null);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const f = new FormData(event.currentTarget);
    const text = (key: string) => String(f.get(key) || '').trim();
    const name = text('name'),
      email = text('email'),
      phone = text('phone'),
      contact = text('contact');
    const address=readServiceAddress(f);
    const serviceAddress=Object.values(address).some(Boolean) ? address : undefined;
    if (serviceAddress && (!address.addressLine || !address.city || !/^[A-Z]{2}$/.test(address.countryCode))) {
      setError('Complete the service street, city and country code, or leave the service address blank.');
      setBusy(false);
      return;
    }
    const data = {
      serviceAddress,
      displayName: name,
      kind: text('kind'),
      billingAddress: f.has('billingSameAsService') ? serviceAddress : readBillingAddress(f),
      lifecycle: text('lifecycle'),
      leadSourceId: text('leadSource') || null,
      ...(email || phone || contact
        ? {
            contact: {
              displayName: contact || name,
              methods: [
                ...(email ? [{ kind: 'email', value: email, primary: true }] : []),
                ...(phone ? [{ kind: 'phone', value: phone, primary: true }] : []),
              ],
            },
          }
        : {}),
    };
    const signature = JSON.stringify(data);
    if (pending.current?.signature !== signature) pending.current = { signature, id: crypto.randomUUID() };
    try {
      const result = await graph<{ createClient: { id: string } }>(
        'mutation Create($input:CreateClientInput!){createClient(input:$input){id}}',
        { input: { ...data, requestId: pending.current.id } }
      );
      router.replace(fromQuote?'/quotes/new?client='+encodeURIComponent(result.createClient.id):'/clients/' + result.createClient.id);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  return (
    <>
      <Link className="back" href={back}>
        <Icon name="back" />
        {fromQuote ? 'Back to new quote' : 'Client directory'}
      </Link>
      <header className="pagehead">
        <h1>Add client</h1>
      </header>
      <form onSubmit={save} className="form panel">
        <h2>Client details</h2>
        <label>
          Name
          <input defaultValue={initialName} required name="name" maxLength={200} autoComplete="off" />
        </label>
        <div className="cols">
          <label>
            Kind
            <select name="kind">
              <option value="person">Person</option>
              <option value="company">Company</option>
            </select>
          </label>
          <label>
            Lifecycle
            <select name="lifecycle">
              <option value="client">Client</option>
              <option value="lead">Lead</option>
            </select>
          </label>
        </div>
        <h2>
          Primary contact <small>Optional</small>
        </h2>
        <label>
          Contact name
          <input name="contact" autoComplete="name" />
        </label>
        <div className="cols">
          <label>
            Email
            <input name="email" type="email" autoComplete="email" />
          </label>
          <label>
            Phone
            <input name="phone" type="tel" autoComplete="tel" />
          </label>
        </div>
        <Alert>{error}</Alert>
        <LeadSourcePicker />
        <ServiceAddress optional/>
        <BillingAddress sameAsService/>
        <div className="actions">
          <button className="primary" disabled={busy}>
            {busy ? 'Saving…' : 'Create client'}
          </button>
          <Link className="secondary" href={back}>
            Cancel
          </Link>
        </div>
      </form>
    </>
  );
}
