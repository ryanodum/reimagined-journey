import { createHmac, timingSafeEqual } from 'node:crypto';
import { resolve4, resolveCname, resolveTxt } from 'node:dns/promises';
import { isIP } from 'node:net';
import tls from 'node:tls';
import type { PoolClient } from 'pg';
export interface DomainOrder {
  tenant: string;
  domainId: string;
  hostname: string;
  method: 'entri' | 'manual' | 'ionos';
  challenge: string;
}
export type DomainRecord = { type: 'TXT' | 'A' | 'CNAME'; host: string; value: string; ttl: number };
export type DomainSession = {
  mode: 'production' | 'simulator';
  records: DomainRecord[];
  applicationId?: string;
  token?: string;
  userId: string;
  domain: string;
  action: 'manual' | 'connectDomain' | 'purchaseDomain';
};
export interface DomainRail {
  session(db: PoolClient, input: DomainOrder): Promise<DomainSession>;
  inspect(db: PoolClient, input: DomainOrder): Promise<{ dns: boolean; certificate: string | null }>;
}
export function domainMode() {
  return process.env.FSM_DOMAIN_MODE === 'production' || process.env.NODE_ENV === 'production'
    ? 'production'
    : 'simulator';
}
function records(i: DomainOrder) {
  const target =
    process.env.FSM_SITE_DNS_TARGET ?? (domainMode() === 'simulator' ? 'sites.fieldwork.test' : '');
  if (!target) throw Error('Configure FSM_SITE_DNS_TARGET.');
  const options: DomainRecord[] = [
    { type: 'TXT', host: '_fieldwork', value: i.challenge, ttl: 300 },
    { type: isIP(target) === 4 ? 'A' : 'CNAME', host: '@', value: target, ttl: 300 }
  ];
  return options;
}
export function domainWebhookSignature(secret: string | Buffer, raw: string, timestamp: string) {
  return (
    'sha256=' +
    createHmac('sha256', secret)
      .update(timestamp + '.' + raw)
      .digest('hex')
  );
}
export function validDomainSignature(
  secret: string | Buffer,
  raw: string,
  timestamp: string | undefined,
  sig: string | undefined
) {
  if (
    !timestamp ||
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    !sig ||
    !/^sha256=[0-9a-f]{64}$/.test(sig)
  )
    return false;
  return timingSafeEqual(Buffer.from(domainWebhookSignature(secret, raw, timestamp)), Buffer.from(sig));
}
const base = (i: DomainOrder): DomainSession => ({
  mode: domainMode(),
  records: records(i),
  userId: i.domainId,
  domain: i.hostname,
  action: i.method === 'manual' ? 'manual' : i.method === 'ionos' ? 'purchaseDomain' : 'connectDomain'
});
export function websiteDomainRail(): DomainRail {
  if (domainMode() === 'simulator')
    return {
      async session(db, i) {
        await db.query('INSERT INTO site_sim_dns(tenant_id,domain_id)VALUES($1,$2) ON CONFLICT DO NOTHING', [
          i.tenant,
          i.domainId
        ]);
        return base(i);
      },
      async inspect(db, i) {
        const r = (
          await db.query(
            'SELECT record_verified,certificate_valid FROM site_sim_dns WHERE tenant_id=$1 AND domain_id=$2',
            [i.tenant, i.domainId]
          )
        ).rows[0];
        return { dns: !!r?.record_verified, certificate: r?.certificate_valid ? 'sim:' + i.hostname : null };
      }
    };
  return {
    async session(_db, i) {
      const r = base(i);
      if (r.action === 'manual') return r;
      const applicationId = process.env.FSM_ENTRI_APPLICATION_ID,
        secret = process.env.FSM_ENTRI_CLIENT_SECRET;
      if (!applicationId || !secret) throw Error('Configure an Entri Application ID and client secret.');
      const res = await fetch('https://api.goentri.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ applicationId, secret })
      });
      if (!res.ok) throw Error('Entri authentication unavailable.');
      const result = await res.json();
      const token = result.auth_token ?? result.token;
      if (typeof token !== 'string' || token.length < 20)
        throw Error('Entri did not return a usable client token.');
      return { ...r, applicationId, token };
    },
    async inspect(_db, i) {
      const [, target] = records(i);
      const [txt, route] = await Promise.all([
        resolveTxt('_fieldwork.' + i.hostname).catch(() => []),
        target.type === 'A' ? resolve4(i.hostname).catch(() => []) : resolveCname(i.hostname).catch(() => [])
      ]);
      const dns =
        txt.some((parts) => parts.join('') === i.challenge) &&
        route.some(
          (v) => v.toLowerCase().replace(/\.$/, '') === target.value.toLowerCase().replace(/\.$/, '')
        );
      if (!dns) return { dns: false, certificate: null };
      const ingress = process.env.FSM_SITE_TLS_INGRESS;
      if (!ingress) throw Error('Configure the trusted public TLS ingress.');
      const certificate = await new Promise<string | null>((done) => {
        const s = tls.connect(
          { host: ingress, port: 443, servername: i.hostname, rejectUnauthorized: true },
          () => {
            const c = s.getPeerCertificate();
            done(s.authorized && c.fingerprint256 ? c.fingerprint256 : null);
            s.destroy();
          }
        );
        s.setTimeout(7000, () => {
          s.destroy();
          done(null);
        });
        s.on('error', () => done(null));
      });
      return { dns, certificate };
    }
  };
}
