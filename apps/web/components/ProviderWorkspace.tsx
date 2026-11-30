'use client';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import {CameraWorkspace} from './CameraWorkspace';
import {ZapierWorkspace} from './ZapierWorkspace';
import {CommunicationsPartner} from './CommunicationsPartners';
import {CustomerPartnerPanel} from './CustomerPartnerPanel';
import {PartnerMarketingPanel} from './PartnerMarketingPanel';
import {PropertyBidsPanel} from './PropertyBids';
import {MaterialWorkspace} from './MaterialWorkspace';
import { graph, message } from '../lib/staff';
type Choice = { id: string; name: string; kind?: string; revision?: number; propertyId?: string };
type Job = { id: string; operation: string; status: string; attempts: number; error?: string };
type View = {
  provider: string;
  name: string;
  scopes: string[];
  callbackUrl: string | null;
  connection: null | {
    id: string;
    mode: string;
    account: string;
    authorizedBy: string;
    configuration: { businessPro?: boolean };
  };
  jobs: Job[];
  arrivalChoices:{visit:string;revision:number;member:string;contact:string;title:string;customer:string}[];
  measurements: {
    id: string;
    propertyId: string;
    address: string;
    lawn: string;
    building: string;
    driveway: string;
    walkway: string;
    current: boolean;
    sourceReference: string;
  }[];
  choices: { properties: Choice[]; forms: Choice[]; work: Choice[]; members: Choice[]; periods: Choice[] };
  envelopes: { id: string; kind: string; state: string; revision: number; hasSignedFile: boolean }[];
  rules: { id: string; topic: string; kind: string }[];
  positions: {
    vehicle: string;
    latitude: number;
    longitude: number;
    motion: string;
    observedAt: string;
    memberId: string | null;
  }[];
  links: { memberId: string; externalKey: string; externalJob?: string }[];
  leads: { id: string; name: string; requestId: string | null; candidates: string[] }[];
};
type Data = Record<string, unknown>;
const tips: Record<string, string> = {
  companycam:'Sync dated inspection photos and annotations with the active work at each service property.',zapier:'Subscribe to work changes and create follow-up records from your Zaps.',
  hatch:'Keep contacts synchronized and add Hatch communication history to client notes.',loyalas:'Turn LoyalAs referrals and verified notifications into linked service requests.',broadly:'Request reviews from clients after qualifying completed visits.',
  sendjim:'Sync eligible US contacts and trigger physical mail using your connected SendJim Zap.',nicejob:'Enroll a closed job’s contact in the chosen NiceJob review campaign.',nicejob_sites:'Send inquiries from your NiceJob website form to Requests.',
  mailchimp:'Sync consenting contacts and tags into a Mailchimp audience.',quo:'Match calls to service requests and keep signed call summaries and transcripts with the customer.',
  eagleview:'Order roof measurements against a service address.',responsibid:'Bring quoted packages, contacts and CrewCal appointments into jobs.',
  home_depot:'Look up store pricing and product specifications for US quotes.',ply:'Reserve warehouse and truck materials and receive stock against purchase orders.',
  deep_lawn: 'Measure service properties and add the estimated square footage to a draft quote.',
  google_local_services: 'Publish merchant booking links for eligible Google Local Services Ads.',
  docusign:
    'Prepare agreements from customer and work records, then track signatures against the exact revision.',
  gusto: 'Export approved time and reimbursements to an unprocessed US payroll.',
  fleetsharp:'View fleet locations and member assignments.',force:'Track assigned vehicles and share an arrival status for scheduled visits.',azuga: 'Map fleet vehicles to team members and review their latest reported position.',
  yelp: 'Receive Request a Quote inquiries for a claimed business and match the customer.',
  callrail: 'Capture completed calls with their source, campaign, recording and call summary.',
  angi: 'Match Angi referrals to customers and turn their projects into requests.',
  thumbtack: 'Receive direct leads, match existing customers and track each service request.',
};
const operations: Record<string, string> = {
  sendForceArrivalLink:'FleetArrivalInput',
  configureGoogleBookingMerchant: 'GoogleBookingMerchantInput',
  applyQuoteMeasurement: 'QuoteMeasurementInput',
  beginProviderConsent: 'ProviderConsentInput',
  completeProviderConsent: 'ProviderInstallInput',
  configureAgreementRule: 'ProviderRuleInput',
  linkProviderMember: 'ProviderMemberInput',
  queueProviderWork: 'ProviderWorkInput',
  simulatePartnerEvent: 'PartnerSimInput',
};
function Select({ name, title, choices }: { name: string; title: string; choices: Choice[] }) {
  return (
    <label>
      {title}
      <select required name={name} defaultValue="">
        <option value="">Choose {title.toLowerCase()}</option>
        {choices.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}
function Text({
  name,
  title,
  required = true,
  type = 'text',
}: {
  name: string;
  title: string;
  required?: boolean;
  type?: string;
}) {
  return (
    <label>
      {title}
      <input name={name} type={type} required={required} autoComplete="off" />
    </label>
  );
}
function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="panel">
      <h2>{title}</h2>
      {children}
    </section>
  );
}
export function ProviderWorkspace({ provider }: { provider: string }) {
  const [v, setV] = useState<View | null>(null),
    [error, setError] = useState(''),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false),
    [consent, setConsent] = useState<{ mode: string; state: string; code?: string } | null>(null),
    [mode, setMode] = useState('simulator');
  async function reload() {
    setV(
      (
        await graph<{ providerWorkspace: View }>('query($p:String!){providerWorkspace(provider:$p)}', {
          p: provider,
        })
      ).providerWorkspace,
    );
  }
  useEffect(() => {
    let cancelled = false;
    const u = new URL(window.location.href),
      code = u.searchParams.get('code'),
      state = u.searchParams.get('state');
    if (state && code) {
      setConsent({ state, code, mode: 'production' });
      history.replaceState(null, '', u.pathname);
    }
    graph<{ providerWorkspace: View }>('query($p:String!){providerWorkspace(provider:$p)}', { p: provider })
      .then((d) => {
        if (!cancelled) setV(d.providerWorkspace);
      })
      .catch((e) => {
        if (!cancelled) setError(message(e));
      });
    return () => {
      cancelled = true;
    };
  }, [provider]);
  async function task(fn: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await fn();
      await reload();
      setStatus(success);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const mutate = async <T,>(op: string, input: Data) =>
    (
      await graph<Record<string, T>>('mutation($i:' + operations[op] + '!){' + op + '(input:$i)}', {
        i: input,
      })
    )[op];
  async function begin() {
    await task(async () => {
      const out = await mutate<{ url: string | null; state: string }>('beginProviderConsent', {
        provider,
        mode,
      });
      if (out.url) {
        location.assign(out.url);
        return;
      }
      setConsent({ mode, state: out.state });
    }, 'Review scopes and authorize the connection.');
  }
  const data = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    return Object.fromEntries(new FormData(e.currentTarget).entries()) as Record<string, string>;
  };
  const finish = (e: FormEvent<HTMLFormElement>) => {
    const f = data(e);
    void task(async () => {
      await mutate('completeProviderConsent', {
        provider,
        state: consent?.state,
        code: consent?.code,
        account: f.account || undefined,
        secret: f.secret || undefined,
        userName: f.userName || undefined,
        password: f.password || undefined,
        businessPro: f.pro === 'on',
      });
      setConsent(null);
    }, 'Provider connected.');
  };
  const enqueue = (operation: string, inputs: Data) =>
    task(
      () => mutate('queueProviderWork', { provider, operation, inputs, commandId: crypto.randomUUID() }),
      'Command queued. Refresh to check its result.',
    );
  const sim = (inputs: Data) =>
    task(() => mutate('simulatePartnerEvent', { provider, inputs }), 'Simulator event recorded.');
  const map = (e: FormEvent<HTMLFormElement>) => {
    const f = data(e);
    void task(() => mutate('linkProviderMember', { provider, ...f }), 'Team member linked.');
  };
  const form = (children: ReactNode, submit: (e: FormEvent<HTMLFormElement>) => void, cta: string) => (
    <form className="form" onSubmit={submit}>
      {children}
      <button className="button primary" disabled={busy}>
        {cta}
      </button>
    </form>
  );
  if (!v)
    return (
      <main className="page">
        <h1>Integration</h1>
        <p role={error ? 'alert' : 'status'}>{error || 'Loading provider…'}</p>
      </main>
    );
  const local = v.connection?.mode === 'simulator',
    pro = v.connection?.configuration?.businessPro;
  const TemplateFields = (
    <>
      <Text name="templateId" title="DocuSign template ID" />
      <Text name="signerRole" title="Template signer role" />
      <label>
        Agreement type
        <select name="documentKind">
          <option value="agreement">Agreement</option>
          <option value="service_contract">Service contract</option>
          <option value="change_order">Change order</option>
        </select>
      </label>
      {pro && (
        <label>
          <input type="checkbox" name="details" /> Include property and work details
        </label>
      )}
    </>
  );
  return (
    <main className="page">
      <header className="page-head">
        <div>
          <Link href="/marketplace">Marketplace</Link>
          <h1>{v.name}</h1>
          <p>{tips[provider]}</p>
        </div>
        <button className="button" disabled={busy} onClick={() => task(reload, 'Connection refreshed.')}>
          Refresh
        </button>
      </header>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {status && <p role="status">{status}</p>}
      {!v.connection ? (
        <Panel title="Connect account">
          {!consent ? (
            <>
              <label>
                Connection service
                <select value={mode} onChange={(e) => setMode(e.target.value)}>
                  <option value="simulator">Local simulator</option>
                  <option value="production">Live provider</option>
                </select>
              </label>
              <p>Requested permissions · {v.scopes.join(', ')}</p>
              <button className="button primary" disabled={busy} onClick={begin}>
                Review connection
              </button>
            </>
          ) : (
            form(
              <>
                <p>
                  Grant {v.scopes.join(', ')} to this installation. Deactivating the authorizing member
                  disconnects the account.
                </p>
                {consent.mode === 'simulator' && provider === 'docusign' && (
                  <label>
                    <input type="checkbox" name="pro" /> Simulate a Business Pro account
                  </label>
                )}
                {consent.mode==='production'&&provider==='eagleview'&&<label>EagleView billing currency<select required name="account" defaultValue=""><option value="">Confirm currency with EagleView</option><option>USD</option><option>CAD</option></select></label>}
                {consent.mode==='production'&&provider==='responsibid'&&<><Text name="account" title="Company account label"/><Text type="password" name="secret" title="ResponsiBid API token"/></>}
                {consent.mode === 'production' && provider === 'docusign' && (
                  <Text name="secret" title="DocuSign Connect HMAC key" type="password" />
                )}
                {consent.mode === 'production' && ['thumbtack', 'callrail', 'angi'].includes(provider) && (
                  <>
                    <Text name="account" title={v.name + ' business or company ID'} />
                    <Text
                      name="secret"
                      title={
                        provider === 'angi'
                          ? 'Partner API key'
                          : provider === 'callrail'
                            ? 'Company webhook signing key'
                            : 'Webhook Authorization header'
                      }
                      type="password"
                    />
                  </>
                )}
                {consent.mode === 'production' && provider === 'yelp' && (
                  <Text name="account" title="Claimed Yelp business ID" />
                )}
                {consent.mode === 'production' && provider === 'deep_lawn' && (
                  <>
                    <Text name="account" title="Licensed Deep Lawn account" />
                    <Text name="secret" type="password" title="Deep Lawn API key" />
                  </>
                )}
                {consent.mode === 'production' && provider === 'google_local_services' && (
                  <Text name="account" title="Google-approved merchant identifier" />
                )}
                {consent.mode==='production'&&provider==='companycam'&&<><Text name="account" title="CompanyCam organization ID"/><Text name="password" title="CompanyCam access token" type="password"/><Text name="secret" title="CompanyCam webhook signing token" type="password"/></>}
                {consent.mode==='production'&&provider==='quo'&&<><Text name="account" title="Quo phone number ID"/><Text name="password" title="Quo API key" type="password"/><Text name="secret" title="Webhook signing secret" type="password"/></>}
                {consent.mode==='production'&&['hatch','broadly','loyalas'].includes(provider)&&<><Text name='account' title='Licensed partner account label'/>{provider!=='loyalas'&&<Text name='secret' title='Zapier catch-hook URL' type='password'/>}</>}
                {consent.mode==='production'&&provider==='sendjim'&&<><p>Connect a Zapier catch hook to the SendJim Create Contact, Send Mailing and Send Neighbor Mailing actions. Route by event and deduplicate event_id before dispatch.</p><Text name='account' title='SendJim account label'/><Text name='secret' title='Zapier catch-hook URL' type='password'/></>}
                {consent.mode==='production'&&['home_depot','ply'].includes(provider)&&<><Text name="account" title="Licensed vendor account"/><Text name="secret" title="Vendor API credential" type="password"/></>}
                {consent.mode==='production'&&['fleetsharp','force'].includes(provider)&&<><Text name="account" title="Fleet provider account"/><Text name="secret" title="Fleet API credential" type="password"/></>}
{consent.mode === 'production' && provider === 'azuga' && (
                  <>
                    <Text name="userName" title="Azuga username" />
                    <Text name="password" title="Azuga password" type="password" />
                  </>
                )}
              </>,
              finish,
              'Authorize connection',
            )
          )}
        </Panel>
      ) : (
        <>
          <Panel title="Connection">
            <p>
              {local ? 'Local simulator' : 'Live provider'} · Authorized by {v.connection.authorizedBy}
            </p>
            <p>{v.connection.account}</p>
            {!local && v.callbackUrl && ['docusign', 'thumbtack', 'callrail', 'angi','quo','companycam'].includes(provider) && (
              <label>
                Callback URL
                <input readOnly value={v.callbackUrl} />
              </label>
            )}
            <button
              disabled={busy}
              className="button"
              onClick={() =>
                task(
                  () => graph('mutation($p:String!){disconnectProvider(provider:$p)}', { p: provider }),
                  'Connection revoked.',
                )
              }
            >
              Disconnect
            </button>
          </Panel>
          {provider==='companycam'&&<CameraWorkspace simulator={local}/>}
          {provider==='zapier'&&<ZapierWorkspace/>}
          {(provider==='mailchimp'||provider==='quo')&&<CommunicationsPartner provider={provider} simulator={local}/>}
          {['hatch','loyalas','broadly'].includes(provider)&&<CustomerPartnerPanel provider={provider} local={local}/>}
          {['sendjim','nicejob','nicejob_sites'].includes(provider)&&<PartnerMarketingPanel provider={provider}/>}
          {['eagleview','responsibid'].includes(provider)&&<PropertyBidsPanel provider={provider} properties={v.choices.properties} local={local}/>}
          {(provider==='home_depot'||provider==='ply')&&<MaterialWorkspace provider={provider}/>}
          {provider === 'docusign' && (
            <>
              <Panel title="Draft agreement">
                {form(
                  <>
                    <Select name="source" title="Source record" choices={v.choices.work} />
                    {TemplateFields}
                  </>,
                  (e) => {
                    const f = data(e),
                      r = v.choices.work.find((x) => x.id === f.source);
                    if (r)
                      void enqueue('agreement.draft', {
                        sourceKind: r.kind,
                        sourceId: r.id,
                        revision: r.revision,
                        templateId: f.templateId,
                        signerRole: f.signerRole,
                        documentKind: f.documentKind,
                        includeWorkDetails: f.details === 'on',
                      });
                  },
                  'Prepare draft',
                )}
              </Panel>
              <Panel title="Milestone rules">
                {v.rules.map((r) => (
                  <p key={r.id}>
                    {r.topic} · {r.kind}
                  </p>
                ))}
                {form(
                  <>
                    <label>
                      Trigger
                      <select name="topic">
                        <option value="quote.approved">Quote approved</option>
                        <option value="job.created">Job created</option>
                        <option value="job.updated">Job scope revised</option>
                      </select>
                    </label>
                    {TemplateFields}
                    <label>
                      <input type="checkbox" defaultChecked name="active" /> Enabled
                    </label>
                  </>,
                  (e) => {
                    const f = data(e);
                    void task(
                      () =>
                        mutate('configureAgreementRule', {
                          topic: f.topic,
                          templateId: f.templateId,
                          role: f.signerRole,
                          kind: f.documentKind,
                          details: f.details === 'on',
                          active: f.active === 'on',
                        }),
                      'Milestone rule saved.',
                    );
                  },
                  'Save rule',
                )}
              </Panel>
              <Panel title="Agreements">
                {v.envelopes.length === 0 && <p>Prepared agreements will appear here.</p>}
                {v.envelopes.map((x) => (
                  <div key={x.id} className="row">
                    <strong>{x.kind.replace('_', ' ')}</strong>
                    <span>
                      Revision {x.revision} · {x.state}
                    </span>
                    {x.state === 'draft' && (
                      <button disabled={busy} onClick={() => enqueue('agreement.send', { envelopeId: x.id })}>
                        Send for signature
                      </button>
                    )}
                    {local && x.state === 'sent' && (
                      <button disabled={busy} onClick={() => sim({ envelopeId: x.id, outcome: 'signed' })}>
                        Simulate signature
                      </button>
                    )}
                    {x.hasSignedFile && <a href={'/api/agreements/' + x.id}>Download signed PDF</a>}
                  </div>
                ))}
              </Panel>
            </>
          )}
          {provider === 'deep_lawn' && (
            <>
              <Panel title="Measure property">
                {form(
                  <Select name="property" title="Service property" choices={v.choices.properties} />,
                  (e) => {
                    const f = data(e),
                      property = v.choices.properties.find((x) => x.id === f.property);
                    if (property)
                      void enqueue('property.measure', {
                        propertyId: property.id,
                        revision: property.revision,
                      });
                  },
                  'Request measurements',
                )}
              </Panel>
              <Panel title="Property estimates">
                {v.measurements.map((m) => (
                  <div key={m.id}>
                    <h3>{m.address}</h3>
                    <p>
                      Square feet · Lawn {m.lawn} · Building {m.building} · Driveway {m.driveway} · Walkway{' '}
                      {m.walkway}
                    </p>
                    <small>{m.sourceReference}</small>
                    {m.current &&
                      form(
                        <Select
                          name="quote"
                          title="Draft quote"
                          choices={v.choices.work.filter(
                            (q) => q.kind === 'quote' && q.propertyId === m.propertyId,
                          )}
                        />,
                        (e) => {
                          const f = data(e),
                            q = v.choices.work.find((x) => x.id === f.quote);
                          if (q)
                            void task(
                              () =>
                                mutate('applyQuoteMeasurement', {
                                  measurementId: m.id,
                                  quoteId: q.id,
                                  revision: q.revision,
                                  commandId: crypto.randomUUID(),
                                }),
                              'Property estimates added to the quote.',
                            );
                        },
                        'Add estimates to quote',
                      )}
                  </div>
                ))}
              </Panel>
            </>
          )}
          {provider === 'google_local_services' && (
            <Panel title="Merchant booking inventory">
              {form(
                <>
                  <Select name="formId" title="Published booking form" choices={v.choices.forms} />
                  <Text name="displayName" title="Merchant name on Google Maps" />
                  <Text name="street" title="Street address" />
                  <Text name="city" title="City" />
                  <Text name="region" title="State or region" />
                  <Text name="postalCode" title="Postal code" />
                  <Text name="latitude" title="Latitude" />
                  <Text name="longitude" title="Longitude" />
                  <Text name="phone" title="Business phone" required={false} />
                </>,
                (e) => {
                  const f = data(e);
                  void task(
                    () =>
                      mutate('configureGoogleBookingMerchant', {
                        ...f,
                        latitude: Number(f.latitude),
                        longitude: Number(f.longitude),
                      }),
                    'Merchant booking inventory saved.',
                  );
                },
                'Save merchant',
              )}
              <button disabled={busy} onClick={() => enqueue('booking.publish', {})}>
                Publish booking feed
              </button>
            </Panel>
          )}
          {['gusto', 'azuga','force','fleetsharp'].includes(provider) && (
            <Panel title="Team mappings">
              {v.links.map((l) => (
                <p key={l.memberId}>
                  {v.choices.members.find((m) => m.id === l.memberId)?.name ?? l.memberId} · {l.externalKey}
                </p>
              ))}
              {form(
                <>
                  <Select name="memberId" title="Team member" choices={v.choices.members} />
                  <Text
                    name="externalKey"
                    title={provider === 'gusto' ? 'Gusto employee UUID' : 'Fleet vehicle ID'}
                  />
                  {provider === 'gusto' && <Text name="externalJob" title="Gusto job UUID" />}
                </>,
                map,
                'Save mapping',
              )}
            </Panel>
          )}
          {provider === 'gusto' && (
            <Panel title="Approved payroll export">
              {form(
                <>
                  <Select name="periodId" title="Approved pay period" choices={v.choices.periods} />
                  <Text name="payrollId" title="Unprocessed Gusto payroll UUID" />
                </>,
                (e) => void enqueue('payroll.sync', data(e)),
                'Queue payroll export',
              )}
            </Panel>
          )}
          {provider==='force'&&<Panel title="Customer arrival link">{form(<><Select name="choice" title="Assigned visit and customer" choices={v.arrivalChoices.map((a,i)=>({id:String(i),name:a.title+' · '+a.customer}))}/><label>Estimated minutes<input type="number" name="eta" defaultValue={15} min={5} max={60} required/></label></>,e=>{const f=data(e),a=v.arrivalChoices[Number(f.choice)];if(a)void task(()=>mutate('sendForceArrivalLink',{commandId:crypto.randomUUID(),visitId:a.visit,contactId:a.contact,memberId:a.member,revision:a.revision,etaMinutes:Number(f.eta)}),'Arrival message queued.')},'Send arrival link')}</Panel>}
          {['azuga','force','fleetsharp'].includes(provider) && (
            <>
              <Panel title="Fleet positions">
                <button disabled={busy} onClick={() => enqueue('fleet.refresh', {})}>
                  Fetch latest positions
                </button>
                {v.positions.map((p) => (
                  <p key={p.vehicle}>
                    <strong>{p.vehicle}</strong> · {p.motion} · {p.latitude.toFixed(4)},{' '}
                    {p.longitude.toFixed(4)} · {new Date(p.observedAt).toLocaleString()}
                  </p>
                ))}
              </Panel>
              {local && (
                <Panel title="Simulator vehicle">
                  {form(
                    <>
                      <Text name="vehicle" title="Vehicle ID" />
                      <Text name="latitude" title="Latitude" />
                      <Text name="longitude" title="Longitude" />
                      <label>
                        Movement
                        <select name="motion">
                          <option>moving</option>
                          <option>stopped</option>
                          <option>idling</option>
                        </select>
                      </label>
                    </>,
                    (e) => {
                      const f = data(e);
                      void sim({ ...f, latitude: Number(f.latitude), longitude: Number(f.longitude) });
                    },
                    'Update vehicle',
                  )}
                </Panel>
              )}
            </>
          )}
          {provider === 'yelp' && (
            <Panel title="Lead subscription">
              <button disabled={busy} onClick={() => enqueue('lead.subscribe', {})}>
                Subscribe to Yelp leads
              </button>
            </Panel>
          )}
          {['thumbtack', 'callrail', 'angi', 'yelp'].includes(provider) && (
            <>
              <Panel title="Incoming leads">
                {!v.leads.length && <p>Direct leads appear here after callback delivery.</p>}
                {v.leads.map((l) => (
                  <div key={l.id}>
                    <strong>{l.name}</strong>
                    {l.requestId ? (
                      <Link href={'/requests/' + l.requestId}>Open request</Link>
                    ) : (
                      <form
                        onSubmit={(e) => {
                          const f = data(e);
                          void task(
                            () =>
                              graph(
                                'mutation($p:String!,$r:ID!,$c:ID!){matchPartnerLead(provider:$p,reviewId:$r,clientId:$c)}',
                                { p: provider, r: l.id, c: f.clientId },
                              ),
                            'Lead matched.',
                          );
                        }}
                      >
                        <Select
                          name="clientId"
                          title="Matched customer"
                          choices={l.candidates.map((id) => ({ id, name: id }))}
                        />
                        <button>Attach request</button>
                      </form>
                    )}
                  </div>
                ))}
              </Panel>
              {local && (
                <Panel title="Simulator lead">
                  {form(
                    <>
                      <Text name="name" title="Customer name" />
                      <Text name="phone" title="Phone number" type="tel" />
                      <Text name="description" title="Project description" />
                      <Text name="city" title="City" required={false} />
                    </>,
                    (e) => void sim(data(e)),
                    'Deliver lead',
                  )}
                </Panel>
              )}
            </>
          )}
          {v.jobs.length > 0 && (
            <Panel title="Provider activity">
              {v.jobs.map((j) => (
                <p key={j.id}>
                  <strong>{j.operation}</strong> · {j.status}
                  {j.attempts > 0 ? ' · Attempt ' + j.attempts : ''}
                  {j.error ? ' · ' + j.error : ''}
                </p>
              ))}
            </Panel>
          )}
        </>
      )}
    </main>
  );
}
