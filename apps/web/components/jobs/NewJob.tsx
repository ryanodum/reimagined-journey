'use client';
import { AddProperty } from '../ServiceAddress';
import { useWebLocale } from '../WebLocale';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { graph, message, titleCase } from '../../lib/staff';
import { Alert } from '../ui';
import { writeJob } from './model';
import './jobs.css';
type Choice = { id: string; displayName: string };
type Property = { id: string; addressLine: string; city: string };
export function NewJob({initialClient=''}:{initialClient?:string}) {
  const { t } = useWebLocale();
  const router = useRouter(),
    [query, setQuery] = useState(''),
    [clients, setClients] = useState<Choice[]>([]),
    [client, setClient] = useState(initialClient),
    [selectedName,setSelectedName]=useState(''),
    [properties, setProperties] = useState<Property[]>([]),
    [property, setProperty] = useState(''),
    [kind, setKind] = useState('one_off'),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    graph<{ clientDirectory: Choice[] }>(
      'query($s:String){clientDirectory(search:$s,archived:false,limit:100){id displayName}}',
      { s: query }
    )
      .then((r) => {
        if (live) setClients(r.clientDirectory);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [query]);
  useEffect(() => {
    let live = true;
    setProperties([]);
    setProperty('');
    if (client)
      graph<{ clientDetail: { displayName:string; properties: Property[] } }>(
        'query($id:ID!){clientDetail(clientId:$id){displayName properties{id addressLine city}}}',
        { id: client }
      )
        .then((r) => {
          if (live) {
            setSelectedName(r.clientDetail.displayName);
            setProperties(r.clientDetail.properties);
            setProperty(r.clientDetail.properties[0]?.id ?? '');
          }
        })
        .catch((e) => {
          if (live) setError(message(e));
        });
    return () => {
      live = false;
    };
  }, [client]);
  return (
    <section className="jobs">
      <Link href="/jobs">{t('← Jobs')}</Link>
      <header className="pagehead">
        <h1>{t('New job')}</h1>
      </header>
      <Alert>{error}</Alert>
      <form
        className="panel form"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          setBusy(true);
          setError('');
          try {
            const j = await writeJob('createJob', 'CreateJobInput', {
              clientId: client,
              propertyId: property,
              kind,
              title: f.get('title'),
              instructions: f.get('instructions') || '',
              startsOn: f.get('start') || null,
              endsOn: f.get('end') || null
            });
            router.push('/jobs/' + j.id);
          } catch (ex) {
            setError(message(ex));
            setBusy(false);
          }
        }}
      >
        <label>
          {t('Job title')}
          <input name="title" required maxLength={255} />
        </label>
        <div className="cols">
          <label>
            {t('Find customer')}
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('Search by name')}
            />
          </label>
          <label>
            {t('Customer')}
            <select
              aria-label={t('Customer')}
              required
              value={client}
              onChange={(e) => setClient(e.target.value)}
            >
              <option value="">{t('Choose customer')}</option>
              {client && !clients.some(c=>c.id===client) && <option value={client}>{selectedName}</option>}
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.displayName}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          {t('Service property')}
          <select required value={property} onChange={(e) => setProperty(e.target.value)}>
            <option value="">{t('Choose property')}</option>
            {properties.map((p) => (
              <option value={p.id} key={p.id}>
                {p.addressLine}, {p.city}
              </option>
            ))}
          </select>
        </label>
        {client && !properties.length && <AddProperty key={client} clientId={client} onSaved={p=>{setProperties([p]);setProperty(p.id);}}/>}
        <label>
          {t('Job kind')}
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            {['one_off', 'recurring', 'as_needed'].map((k) => (
              <option key={k} value={k}>
                {t(titleCase(k))}
              </option>
            ))}
          </select>
        </label>
        <div className="cols">
          <label>
            {t('Start date')}
            <input type="date" name="start" />
          </label>
          <label>
            {t('End date')}
            <input type="date" name="end" />
          </label>
        </div>
        <label>
          {t('Internal instructions')}
          <textarea name="instructions" rows={3} />
        </label>
        <button className="primary" disabled={busy || !property}>
          {t('Create job')}
        </button>
      </form>
    </section>
  );
}
