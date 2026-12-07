import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { domainMode, websiteDomainRail, type DomainOrder } from '../../connectors/src/website-domains.ts';
import { siteSuffix, siteCommand, siteDecision, rejectSite } from './websites.ts';
export function hostname(v: string) {
  const host = String(v).toLowerCase().trim().replace(/\.$/, '');
  if (
    host.length < 4 ||
    host.length > 253 ||
    !host.includes('.') ||
    !/(?:\.[a-z]{2,63}|\.xn--[a-z0-9-]+)$/.test(host) ||
    host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    host.endsWith('.' + siteSuffix()) ||
    host === siteSuffix() ||
    ['localhost', 'internal', 'local', 'home', 'lan', 'onion'].includes(host.split('.').at(-1) ?? '')
  )
    rejectSite('INVALID_INPUT', 'Enter a public domain you control.');
  return host;
}
async function published(db: PoolClient, t: string, site: string) {
  return !!(
    await db.query("SELECT id FROM site_releases WHERE tenant_id=$1 AND site_id=$2 AND state='live'", [
      t,
      site
    ])
  ).rowCount;
}
export async function connectDomain(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    commandId: string;
    siteId: string;
    hostname: string;
    method: DomainOrder['method'];
    approvePartnerBilling?: boolean;
  }
) {
  const t = p.account.id,
    host = hostname(i.hostname),
    live = await published(db, t, i.siteId);
  if (!['entri', 'manual', 'ionos'].includes(i.method))
    rejectSite('INVALID_INPUT', 'Choose a supported domain setup method.');
  siteDecision(p, t, i.method === 'ionos' ? 'AP-010' : 'AP-009', true, {
    publishedSite: live,
    providerApprovals: i.approvePartnerBilling === true ? ['registrar_checkout'] : []
  });
  return siteCommand(db, p, i.commandId, 'connect-domain', i, async () => {
    if (domainMode() === 'simulator')
      await db.query('INSERT INTO comms_simulator_keys(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [t]);
    await db.query('SELECT fsm.expire_site_claim($1)', [host]);
    const record = (
      await db.query(
        `INSERT INTO site_domains(tenant_id,site_id,hostname,setup_method,dns_challenge,state,authorized_by,order_consent_at)VALUES($1,$2,$3,$4,$5,'verifying',$6,CASE WHEN $4='ionos' THEN now() END) ON CONFLICT(hostname) DO NOTHING RETURNING id`,
        [t, i.siteId, host, i.method, 'fieldwork=' + randomBytes(24).toString('hex'), p.principal.id]
      )
    ).rows[0];
    if (!record) rejectSite('CONFLICT', 'This hostname is already claimed.');
    return { id: record.id, hostname: host, state: 'verifying' };
  });
}
async function info(db: PoolClient, t: string, id: string) {
  const row = (
    await db.query(
      'SELECT id AS "domainId",hostname,setup_method method,dns_challenge challenge,site_id AS site,state,registered_at,registrar_order_key AS "orderKey" FROM site_domains WHERE tenant_id=$1 AND id=$2',
      [t, id]
    )
  ).rows[0];
  if (!row || row.state === 'expired') rejectSite('NOT_FOUND', 'Domain unavailable.');
  return { ...row, tenant: t } as DomainOrder & {
    site: string;
    orderKey: string | null;
    state: string;
    registered_at: Date | null;
  };
}
export async function domainSession(db: PoolClient, p: TrustedPolicyContext, id: string) {
  const i = await info(db, p.account.id, id);
  siteDecision(p, p.account.id, 'AP-009', true, { publishedSite: await published(db, p.account.id, i.site) });
  return websiteDomainRail().session(db, i);
}
export async function checkDomain(db: PoolClient, p: TrustedPolicyContext, id: string) {
  const t = p.account.id,
    i = await info(db, t, id);
  siteDecision(p, t, 'AP-009', true, { publishedSite: await published(db, t, i.site) });
  const { dns, certificate } = await websiteDomainRail().inspect(db, i);
  const state =
    dns && certificate && (i.method !== 'ionos' || (i.orderKey && i.registered_at))
      ? 'active'
      : dns
        ? 'verified'
        : 'verifying';
  const changed = await db.query(
    `UPDATE site_domains SET state=$3,certificate_ref=$4,last_check=now(),
       verified_at=CASE WHEN $3 IN ('verified','active') THEN coalesce(verified_at,now()) ELSE verified_at END
     WHERE tenant_id=$1 AND id=$2 AND state<>'expired' RETURNING id`,
    [t, id, state, certificate]
  );
  if (!changed.rowCount) rejectSite('CONFLICT', 'This domain claim expired.');
  return { id, hostname: i.hostname, state };
}
export async function receiveDomainEvent(
  db: PoolClient,
  t: string,
  id: string,
  event: {
    id: string;
    domain: string;
    type: string;
    provider?: string;
    purchased_domains?: string[];
    renewal_date?: string;
  }
) {
  const i = await info(db, t, id);
  if (
    event.domain !== i.hostname ||
    typeof event.id !== 'string' ||
    event.id.length > 190 ||
    ![
      'domain.added',
      'domain.propagation.status',
      'domain.purchased',
      'domain.registered',
      'domain.registration_timeout',
      'domain.updated'
    ].includes(event.type)
  )
    return false;
  const applied = await db.query(
    'INSERT INTO site_domain_events(tenant_id,domain_id,provider_event,event_type)VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',
    [t, id, event.id, event.type]
  );
  if (!applied.rowCount) return false;
  if (event.type === 'domain.registration_timeout')
    await db.query(
      "UPDATE site_domains SET state='failed',certificate_ref=NULL WHERE tenant_id=$1 AND id=$2 AND state<>'expired' AND registered_at IS NULL",
      [t, id]
    );
  if (
    i.method === 'ionos' &&
    event.purchased_domains?.includes(i.hostname) &&
    ['ionos', 'ionos.com'].includes(event.provider?.toLowerCase() ?? '')
  ) {
    if (event.type === 'domain.registered')
      await db.query(
        'UPDATE site_domains SET registered_at=coalesce(registered_at,now()) WHERE tenant_id=$1 AND id=$2 AND order_consent_at IS NOT NULL',
        [t, id]
      );
    if (event.type !== 'domain.purchased') return true;
    const renewal =
      event.renewal_date && /^\d{4}-\d{2}-\d{2}$/.test(event.renewal_date) ? event.renewal_date : null;
    await db.query(
      'UPDATE site_domains SET registrar_order_key=coalesce(registrar_order_key,$3),renewal_at=coalesce(renewal_at,$4::date) WHERE tenant_id=$1 AND id=$2 AND order_consent_at IS NOT NULL',
      [t, id, event.id, renewal]
    );
  }
  return true;
}
export async function simulateDns(
  db: PoolClient,
  p: TrustedPolicyContext,
  id: string,
  dns: boolean,
  certificate: boolean
) {
  if (domainMode() !== 'simulator') rejectSite('NOT_FOUND', 'Local DNS tools unavailable.');
  const i = await info(db, p.account.id, id);
  siteDecision(p, p.account.id, 'AP-009', true, { publishedSite: await published(db, p.account.id, i.site) });
  await db.query(
    'INSERT INTO site_sim_dns(tenant_id,domain_id,record_verified,certificate_valid)VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,domain_id) DO UPDATE SET record_verified=EXCLUDED.record_verified,certificate_valid=EXCLUDED.certificate_valid',
    [p.account.id, id, dns, certificate]
  );
  return checkDomain(db, p, id);
}
