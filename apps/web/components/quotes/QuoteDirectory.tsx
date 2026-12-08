'use client';
import Link from 'next/link';
import { AddProperty } from '../ServiceAddress';
import ListInsights from '../ListInsights';
import { useOffice } from '../workspace/OfficeContext';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { graph, message, titleCase } from '../../lib/staff';
import { Alert } from '../ui';
import { money, type QuoteSummary } from './model';
import './quotes.css';

type Summary = QuoteSummary & { clientName: string; createdAt: string; expiresOn:string|null; totalMinor:string|null };
type QuoteNotice = {
  id: string;
  quoteId: string;
  number: string;
  kind: 'approved' | 'changes_requested';
  createdAt: string;
};
export function QuoteDirectory({initialStatus=''}:{initialStatus?:string}) {
  const router = useRouter(),
    [notices, setNotices] = useState<QuoteNotice[]>([]),
    [canReport,setCanReport]=useState(false);
  async function openNotice(notice: QuoteNotice) {
    try {
      await graph('mutation($id:ID!){readQuoteNotice(id:$id){id}}', { id: notice.id });
      router.push('/quotes/' + notice.quoteId);
    } catch (e) {
      setError(message(e));
    }
  }
  const [rows, setRows] = useState<Summary[]>([]),
    [status,setStatus]=useState(initialStatus),[previous,setPrevious]=useState<number[]>([]),[next,setNext]=useState<number|null>(null),
    [offset, setOffset] = useState(0),
    [loading, setLoading] = useState(true),
    [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    graph<{ officeQuotePage:{items:Summary[];next:number|null}; quoteNotices: QuoteNotice[];sellerConversionAccess:boolean }>(
      'query($offset:Int!,$status:String){sellerConversionAccess quoteNotices(unreadOnly:true,limit:20){id quoteId number kind createdAt} officeQuotePage(offset:$offset,status:$status)}',
      { offset,status:status || null }
    )
      .then((r) => {
        if (current) {
          setRows(r.officeQuotePage.items);setNext(r.officeQuotePage.next);
          setNotices(r.quoteNotices);setCanReport(r.sellerConversionAccess);
        }
      })
      .catch((e) => {
        if (current) setError(message(e));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [offset,status]);
  return (
    <section className="quote-screen">
      <header className="quote-heading">
        <h1>Quotes</h1>
        <div>
          {canReport&&<Link className="secondary" href="/reports/salesperson">Salesperson report</Link>}
          <Link className="secondary" href="/pricebook">
            Pricebook
          </Link>
          <Link className="primary" href="/quotes/new">
            New quote
          </Link>
        </div>
      </header>
      {!loading&&!error&&<ListInsights kind="quotes" ids={rows.slice(0,25).map(q=>q.id)}/>}
      <nav className="wf-tabs" aria-label="Quote status">{['','draft','awaiting_response','changes_requested','approved','converted','archived'].map(k=>
        <button key={k} aria-pressed={status===k} onClick={()=>{setStatus(k);setOffset(0);setPrevious([]);}}>{k?titleCase(k):'All'}</button>)}</nav>
      {!!notices.length && (
        <section className="quote-panel">
          <h2>Customer responses</h2>
          {notices.map((n) => (
            <button className="secondary" key={n.id} onClick={() => openNotice(n)}>
              {n.number} · {n.kind === 'approved' ? 'Approved' : 'Changes requested'}
            </button>
          ))}
        </section>
      )}
      <Alert>{error}</Alert>
      {loading ? (
        <p role="status">Loading quotes…</p>
      ) : (
        !error &&
        (!rows.length ? (
          <p className="quote-empty">{status ? 'No quotes with this status.' : 'No quotes yet. Create a quote for a customer to get started.'}</p>
        ) : (
          <>
            <div className="quote-table">
              <div className="quote-row headings">
                <span>Quote</span>
                <span>Customer</span>
                <span>Status</span>
                <span>Total</span><span>Valid until</span><span>Created</span>
              </div>
              {rows.slice(0, 25).map((q) => (
                <Link className="quote-row" key={q.id} href={'/quotes/' + q.id}>
                  <strong>{q.number}</strong>
                  <span>{q.clientName}</span>
                  <span>{titleCase(q.status)}</span>
                  <span>{money(q.totalMinor,q.currency)}</span><span>{q.expiresOn || '—'}</span><time dateTime={q.createdAt}>{new Date(q.createdAt).toLocaleDateString()}</time>
                </Link>
              ))}
            </div>
            {(previous.length > 0 || next !== null) && (
              <div className="quote-tools">
                <button className="secondary" disabled={!previous.length} onClick={() => {setOffset(previous.at(-1)!);setPrevious(previous.slice(0,-1));}}>
                  Previous
                </button>
                <button
                  className="secondary"
                  disabled={next===null}
                  onClick={() => {if(next!==null){setPrevious([...previous,offset]);setOffset(next);}}}
                >
                  Next
                </button>
              </div>
            )}
          </>
        ))
      )}
    </section>
  );
}
type Client = { id: string; displayName: string };
type Property = { id: string; label?: string; addressLine: string; city: string };
export function NewQuote({initialClientId,initialSearch=''}:{initialClientId?:string;initialSearch?:string}) {
  const {card}=useOffice();
  const [createdCustomer,setCreatedCustomer]=useState(initialClientId),[searching,setSearching]=useState(true);
  const router = useRouter(),
    [search, setSearch] = useState(initialSearch),
    [clients, setClients] = useState<Client[]>([]),
    [client, setClient] = useState<Client | null>(null),
    [property, setProperty] = useState(''),
    [properties, setProperties] = useState<Property[]>([]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  useEffect(() => {
    let live = true;
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        if(createdCustomer) {
          const result=await graph<{clientDetail:Client}>('query($id:ID!){clientDetail(clientId:$id){id displayName}}',{id:createdCustomer});
          if(live){setClients([result.clientDetail]);setClient(result.clientDetail);setSearch(result.clientDetail.displayName);}
        } else {
          const result=await graph<{clientDirectory:Client[]}>(
            'query($search:String){clientDirectory(search:$search,archived:false,limit:20){id displayName}}',{search});
          if(live)setClients(result.clientDirectory);
        }
        if(live)setError('');
      } catch(e){if(live){setClients([]);setClient(null);setError(message(e));}}
      finally{if(live)setSearching(false);}
    },createdCustomer?0:180);
    return () => {live=false;clearTimeout(timer);};
  }, [createdCustomer, createdCustomer ? '' : search]);
  useEffect(() => {
    setProperty('');
    setProperties([]);
    if (!client) return;
    let live = true;
    graph<{ clientDetail: { properties: Property[] } }>(
      'query($id:ID!){clientDetail(clientId:$id){properties{id label addressLine city}}}',
      { id: client.id }
    )
      .then((d) => {
        if (live) setProperties(d.clientDetail.properties);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [client]);
  useEffect(() => setRequestId(crypto.randomUUID()), [client, property]);
  return (
    <section className="quote-screen">
      <header className="quote-heading">
        <h1>New quote</h1>
      </header>
      <Alert>{error}</Alert>
      <form
        className="quote-panel compact"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!client || busy || searching || !clients.some(c=>c.id===client.id)) return;
          setBusy(true);
          setError('');
          try {
            const d = await graph<{ createQuote: { id: string } }>(
              'mutation($input:CreateQuoteInput!){createQuote(input:$input){id}}',
              { input: { clientId: client.id, propertyId: property || null, requestId } }
            );
            router.push('/quotes/' + d.createQuote.id);
          } catch (err) {
            setError(message(err));
            setBusy(false);
          }
        }}
      >
        <label>
          Find a customer
          <input
            type="search"
            value={search}
            onChange={(e) => {
              setCreatedCustomer(undefined);setSearch(e.target.value);setSearching(true);
              setClients([]);setClient(null);setProperty('');setProperties([]);setError('');
            }}
            placeholder="Search by name or email"
          />
        </label>
        <label>
          Customer
          <select
            aria-label="Customer"
            disabled={searching || !clients.length}
            value={client?.id ?? ''}
            required
            onChange={(e) => setClient(clients.find((c) => c.id === e.target.value) ?? null)}
          >
            <option value="">Select a customer</option>
            {clients.map((c) => (
              <option value={c.id} key={c.id}>
                {c.displayName}
              </option>
            ))}
          </select>
        </label>
        {!searching && !error && !clients.length && <div>
          <p role="status">No customers found.</p>
          {card?.actions.includes('clients') && <Link href={'/clients/new?from=quote&q='+encodeURIComponent(search)}>Create customer</Link>}
        </div>}
        {client && !properties.length && <AddProperty key={client.id} clientId={client.id} onSaved={p=>{setProperties([p]);setProperty(p.id);}}/>}
        <label>
          Service property
          <select
            aria-label="Service property"
            disabled={!client || searching}
            value={property}
            onChange={(e) => setProperty(e.target.value)}
          >
            <option value="">Select later</option>
            {properties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label || p.addressLine} · {p.city}
              </option>
            ))}
          </select>
        </label>
        <div className="quote-tools">
          <Link href="/quotes" className="secondary">
            Cancel
          </Link>
          <button className="primary" disabled={!client || busy || searching}>
            Create draft
          </button>
        </div>
      </form>
    </section>
  );
}
