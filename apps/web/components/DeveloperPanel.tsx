'use client';
import { useCallback, useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { useWorkspace } from './WorkspaceContext';
import { DeveloperReview } from './DeveloperReview';
import { DeveloperHooks } from './DeveloperHooks';
import { Alert } from './ui';
const scopes = [
  'search_clients',
  'search_properties',
  'search_requests',
  'search_quotes',
  'search_jobs',
  'search_invoices',
  'upsert_client',
  'upsert_property',
  'create_request',
  'create_quote',
  'manage_clients','manage_jobs','manage_quotes','manage_invoices',
  'create_job','issue_invoice','read_inventory','read_memberships',
  'api:read',
  'sync:export',
  'hooks:manage',
];
type Listing = { id: string; name: string; slug: string; visibility: string; scopes: string[]; providerKey?:string;connectRoute?:string;featureId?:string;regions?:string[] };
type Grant = { id: string; name: string; scopes: string[]; issuedAt: string; revokedAt: string | null };
export function DeveloperPanel() {
  const role = useWorkspace().role,
    admin = ['owner', 'admin'].includes(role),
    [name, setName] = useState(''),
    [slug, setSlug] = useState(''),
    [url, setUrl] = useState(''),
    [confidential, secure] = useState(false),
    [permissions, choose] = useState(['search_clients']);
  const [data, setData] = useState<{ marketplaceListings: Listing[]; connectedApplications: Grant[] } | null>(
      null,
    ),
    [error, report] = useState(''),
    [secret, showSecret] = useState(''),
    [busy, lock] = useState(false);
  const load = useCallback(
    async () => setData(await graph('{marketplaceListings connectedApplications}')),
    [],
  );
  useEffect(() => {
    load().catch((e) => report(message(e)));
  }, [load]);
  async function act(f: () => Promise<void>) {
    lock(true);
    report('');
    try {
      await f();
      await load();
    } catch (e) {
      report(message(e));
    } finally {
      lock(false);
    }
  }
  return (
    <section className="ab">
      <h1>Developer applications</h1>
      {admin && (
        <p>
          <a href="/developers/graphiql">Open GraphiQL sandbox</a>
        </p>
      )}
      <Alert>{error}</Alert>
      <section className="ab-card">
        <h2>Registered applications</h2>
        {data?.marketplaceListings.map((v) => (
          <details key={v.id}>
            <summary>
              {v.name} · {v.visibility}
            </summary>
            <p>
              Client ID <code>{v.id}</code>
            </p>
            <p>{v.scopes.join(', ')}</p>{v.providerKey&&v.connectRoute&&<p><a href={v.connectRoute}>Configure {v.name}</a>{!!v.regions?.length&&<> · {v.regions.join(', ')}</>}</p>}
            {admin && v.visibility === 'private' && (
              <button
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await graph('mutation($id:ID!){submitMarketplaceListing(appId:$id)}', { id: v.id });
                  })
                }
              >
                Submit for marketplace review
              </button>
            )}
          </details>
        ))}
      </section>
      {admin && (
        <section className="ab-card">
          <h2>Register an application</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                const r = await graph<{ registerDeveloperApp: { clientSecret: string | null } }>(
                  'mutation($i:DeveloperAppInput!){registerDeveloperApp(input:$i)}',
                  { i: { name, slug, redirectUris: [url], scopes: permissions, confidential } },
                );
                showSecret(r.registerDeveloperApp.clientSecret ?? '');
                setName('');
                setSlug('');
                setUrl('');
              });
            }}
          >
            <label>
              Application name
              <input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              Slug
              <input
                required
                pattern="[-a-z0-9]{3,60}"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
              />
            </label>
            <label>
              Redirect URI
              <input required type="url" value={url} onChange={(e) => setUrl(e.target.value)} />
            </label>
            <fieldset>
              <legend>Allowed scopes</legend>
              {scopes.map((s) => (
                <label key={s}>
                  <span>
                    <input
                      type="checkbox"
                      checked={permissions.includes(s)}
                      onChange={(e) =>
                        choose((a) => (e.target.checked ? [...a, s] : a.filter((v) => v !== s)))
                      }
                    />{' '}
                    {s}
                  </span>
                </label>
              ))}
            </fieldset>
            <label>
              <span>
                <input type="checkbox" checked={confidential} onChange={(e) => secure(e.target.checked)} />{' '}
                Confidential client
              </span>
            </label>
            <button className="primary" disabled={busy || !permissions.length}>
              Register app
            </button>
          </form>
          {secret && (
            <label>
              Client secret · shown once
              <input readOnly value={secret} />
              <button onClick={() => showSecret('')}>Hide secret</button>
            </label>
          )}
        </section>
      )}
      {admin && (
        <DeveloperReview
          listings={(data?.marketplaceListings ?? []).filter((app) => app.visibility !== 'published')}
        />
      )}
      {admin && (
        <DeveloperHooks
          grants={(data?.connectedApplications ?? []).filter(
            (g) => !g.revokedAt && g.scopes.includes('hooks:manage'),
          )}
        />
      )}
      <section className="ab-card">
        <h2>Connections</h2>
        {data?.connectedApplications.map((g) => (
          <div className="ab-row" key={g.id}>
            <strong>{g.name}</strong>
            <span>{g.revokedAt ? 'Revoked' : 'Authorized'}</span>
            {admin && !g.revokedAt && (
              <button
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await graph('mutation($id:ID!){revokePartner(grantId:$id)}', { id: g.id });
                  })
                }
              >
                Disconnect
              </button>
            )}
          </div>
        ))}
      </section>
    </section>
  );
}
export function DeveloperConsent() {
  const [details, show] = useState<{ name: string; redirectUri: string; scopes: string[] } | null>(null),
    [request, keep] = useState<Record<string, unknown> | null>(null),
    [error, report] = useState(''),
    [busy, lock] = useState(false);
  useEffect(() => {
    const qs = new URLSearchParams(location.search);
    const i = {
      clientId: qs.get('client_id'),
      redirectUri: qs.get('redirect_uri'),
      scopes: (qs.get('scope') ?? '').split(' ').filter(Boolean),
      state: qs.get('state'),
      codeChallenge: qs.get('code_challenge'),
    };
    graph<{ authorizationDetails: { name: string; redirectUri: string; scopes: string[] } }>(
      'query($i:AppConsentInput!){authorizationDetails(input:$i)}',
      { i },
    )
      .then((r) => {
        keep(i);
        show(r.authorizationDetails);
      })
      .catch((e) => report(message(e)));
  }, []);
  return (
    <section className="ab">
      <h1>Authorize application</h1>
      <Alert>{error}</Alert>
      {details && (
        <div className="ab-card">
          <h2>{details.name}</h2>
          <p>This application requests the following workspace access.</p>
          <ul>
            {details.scopes.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
          <p>
            Return address <code>{details.redirectUri}</code>
          </p>
          <button
            className="primary"
            disabled={busy}
            onClick={async () => {
              lock(true);
              try {
                const r = await graph<{ authorizePartner: { location: string } }>(
                  'mutation($i:AppConsentInput!){authorizePartner(input:$i)}',
                  { i: request },
                );
                location.assign(r.authorizePartner.location);
              } catch (e) {
                report(message(e));
                lock(false);
              }
            }}
          >
            Authorize application
          </button>{' '}
          <a href="/developers">Cancel</a>
        </div>
      )}
    </section>
  );
}
