import { grantedScope } from '../../policy/src/facts.ts';
import type { Pool, PoolClient } from 'pg';
import { createHash, createHmac } from 'node:crypto';
import { withPublishedSite } from './websites.ts';
import { requireIntakeReceipt, type PublishedIntake } from './intake.ts';
import { retentionClock, retentionGuard } from './retention-core.ts';
import { fieldParent, fail, uuid, type FieldRecordContext } from './field-records-access.ts';
import type { PolicyDecision } from '../../policy/src/index.ts';
function digest(s: string) {
  return createHash('sha256').update(s).digest();
}
function key(s: string) {
  if (typeof s !== 'string' || !/^[-_A-Za-z0-9]{43}$/.test(s))
    fail('INVALID_INPUT', 'Invalid browser attribution token.');
  return s;
}
function sessionId(t: string, s: string) {
  const hex = digest('session/' + t + '/' + key(s)).toString('hex');
  return (
    hex.slice(0, 8) +
    '-' +
    hex.slice(8, 12) +
    '-4' +
    hex.slice(13, 16) +
    '-8' +
    hex.slice(17, 20) +
    '-' +
    hex.slice(20, 32)
  );
}
function visitToken(t: string, site: string, view: string, session: string) {
  return createHmac('sha256', Buffer.from(key(session), 'base64url'))
    .update(t + '/' + site + '/' + view)
    .digest('base64url');
}
export async function recordSiteVisit(
  pool: Pool,
  host: string,
  i: {
    slug: string;
    consent: boolean;
    visitorKey: string;
    sessionKey: string;
    viewId: string;
    source?: string;
  }
) {
  if (i.consent !== true) fail('INVALID_INPUT', 'Analytics consent is required.');
  const view = uuid(i.viewId),
    source = i.source?.trim()?.slice(0, 80) ?? null;
  if (source && !/^[\p{L}\p{N}\s_.-]+$/u.test(source)) fail('INVALID_INPUT', 'Invalid attribution source.');
  return withPublishedSite(pool, host, async (db, t, release) => {
    const page = release.pages.find((p) => p.slug === i.slug);
    if (!page) fail('NOT_FOUND', 'Published page unavailable.');
    const sess = sessionId(t, i.sessionKey),
      token = visitToken(t, release.siteId, view, i.sessionKey),
      visitor = digest('visitor/' + t + '/' + key(i.visitorKey));
    const params = [t, release.siteId, page.slug, visitor, sess, view, release.id, digest(token), source];
    await db.query(
      `INSERT INTO site_visits(tenant_id,site_id,page_slug,visitor_digest,session_key,occurred_at,source,view_id,release_id,visit_digest,consent_at) VALUES($1,$2,$3,$4,$5,${retentionClock},$9,$6,$7,$8,${retentionClock}) ON CONFLICT(tenant_id,site_id,view_id) WHERE view_id IS NOT NULL DO NOTHING`,
      params
    );
    const result = (
      await db.query(
        'SELECT id FROM site_visits WHERE tenant_id=$1 AND site_id=$2 AND view_id=$6 AND page_slug=$3 AND visitor_digest=$4 AND session_key=$5 AND release_id=$7 AND visit_digest=$8',
        params.slice(0, 8)
      )
    ).rows[0];
    if (!result) fail('CONFLICT', 'This page view belongs to another visit.');
    return { visitId: result.id, visitToken: token };
  });
}
export async function linkSiteReceipt(
  pool: Pool,
  host: string,
  visitId: string,
  i: { visitToken: string; sessionKey: string; formToken: string; requestId: string; receiptToken: string }
) {
  return withPublishedSite(pool, host, async (db, t, release) => {
    const row = (
      await db.query(
        `SELECT page_slug,request_id,release_id FROM site_visits WHERE tenant_id=$1 AND id=$2 AND site_id=$3 AND visit_digest=$4 AND session_key=$5 AND consent_at IS NOT NULL AND occurred_at>=${retentionClock}-interval '24 hours' FOR UPDATE`,
        [t, uuid(visitId), release.siteId, digest(key(i.visitToken)), sessionId(t, i.sessionKey)]
      )
    ).rows[0];
    if (!row) fail('NOT_FOUND', 'Visit unavailable.');
    if (row.request_id && row.request_id !== i.requestId)
      fail('CONFLICT', 'Another request has already been attributed.');
    const form = (
      await db.query(
        "SELECT f.id FROM intake_links l JOIN booking_forms f ON(f.tenant_id,f.id)=(l.tenant_id,l.form_id) WHERE l.tenant_id=$1 AND l.public_token=$2 AND f.status='published'",
        [t, i.formToken]
      )
    ).rows[0];
    if (
      !form ||
      !release.pages.some(
        (p) => p.slug === row.page_slug && p.sections.some((s) => s.kind === 'form' && s.formId === form.id)
      )
    )
      fail('NOT_FOUND', 'This form is unavailable on the published page.');
    await requireIntakeReceipt(
      db,
      { tenantId: t, id: form.id } as PublishedIntake,
      uuid(i.requestId),
      i.receiptToken
    );
    await db.query('UPDATE site_visits SET request_id=$3 WHERE tenant_id=$1 AND id=$2', [
      t,
      visitId,
      i.requestId
    ]);
  });
}
function sources(decisions: PolicyDecision[]) {
  const p = decisions.filter((d) => d.allowed);
  if (p.length !== decisions.length) fail('FORBIDDEN', 'A report source is unavailable.');
  return {
    requiredChecks: p.map((d) => ({ kind: 'source' as const, featureId: d.featureId, targetId: d.targetId })),
    nestedChecks: p.map((decision) => ({ kind: 'source' as const, decision }))
  };
}
export async function marketingPerformance(db: PoolClient, c: FieldRecordContext) {
  const t = c.actor.tenantId,
    tenant = { id: t, tenantId: t },
    profile = retentionGuard(c, 'AP-050', 'read', tenant);
  retentionGuard(c, 'AP-054', 'read', tenant, sources([profile]));
  const window = await db.query<{ start: string; end: string }>(
    `SELECT (${retentionClock}::date-89)::text start,${retentionClock}::date::text "end"`
  );
  let siteProof: PolicyDecision | null = null;
  try {
    siteProof = retentionGuard(c, 'AP-004', 'read', tenant);
  } catch (e) {
    if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
  }
  const consentVisits = siteProof
    ? (
        await db.query(
          `SELECT v.visitor_digest,v.request_id FROM site_visits v JOIN site_releases r ON(r.tenant_id,r.id)=(v.tenant_id,v.release_id) WHERE v.tenant_id=$1 AND v.consent_at IS NOT NULL AND v.occurred_at::date BETWEEN ${retentionClock}::date-89 AND ${retentionClock}::date`,
          [t]
        )
      ).rows
    : [];
  const sites = siteProof
    ? (
        await db.query(
          "SELECT count(*)::int n FROM business_sites s WHERE tenant_id=$1 AND EXISTS(SELECT FROM site_releases r WHERE(r.tenant_id,r.site_id)=(s.tenant_id,s.id) AND state='live')",
          [t]
        )
      ).rows[0].n
    : null;
  if (siteProof) retentionGuard(c, 'AP-055', 'read', tenant, sources([siteProof]));
  const requests = new Set<string>();
  for (const v of consentVisits.filter((v) => v.request_id)) {
    try {
      const rr = await fieldParent(db, c, { kind: 'request', id: v.request_id });
      retentionGuard(c, 'AP-055', 'read', rr.target, sources([rr.proof]));
      requests.add(v.request_id);
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  const list = (
    await db.query(
      `SELECT c.id,c.created_at::date>=${retentionClock}::date-29 recent,s.name,j.id job FROM clients c JOIN lead_sources s ON(s.tenant_id,s.id)=(c.tenant_id,c.lead_source_id) LEFT JOIN LATERAL(SELECT id FROM jobs WHERE tenant_id=c.tenant_id AND client_id=c.id ORDER BY created_at,id LIMIT 1)j ON true WHERE c.tenant_id=$1 AND c.created_at::date BETWEEN ${retentionClock}::date-89 AND ${retentionClock}::date AND c.merged_into IS NULL`,
      [t]
    )
  ).rows;
  const canPrice = Boolean(grantedScope(c.policy.grants, 'pricing', 'read'));
  const rows = new Map<string, { name: string; leads30: number; firstJobRevenue90: bigint }>();
  for (const l of list) {
    try {
      const client = await fieldParent(db, c, { kind: 'client', id: l.id });
      retentionGuard(c, 'AP-056', 'read', client.target, sources([client.proof]));
      let val = rows.get(l.name);
      if (!val) {
        val = { name: l.name, leads30: 0, firstJobRevenue90: 0n };
        rows.set(l.name, val);
      }
      if (l.recent) val.leads30++;
      if (l.job && canPrice) {
        const job = await fieldParent(db, c, { kind: 'job', id: l.job });
        const inv = (
          await db.query(
            `SELECT i.id,sum(l.net_minor)::text amount FROM invoice_lines l JOIN invoices i ON(i.tenant_id,i.id)=(l.tenant_id,l.invoice_id) WHERE l.tenant_id=$1 AND l.job_id=$2 AND i.state IN('issued','paid','written_off') AND i.issued_on BETWEEN ${retentionClock}::date-89 AND ${retentionClock}::date GROUP BY i.id`,
            [t, l.job]
          )
        ).rows;
        for (const d of inv) {
          try {
            const bill = await fieldParent(db, c, { kind: 'invoice', id: d.id });
            retentionGuard(c, 'AP-056', 'read', bill.target, sources([client.proof, job.proof, bill.proof]));
            val.firstJobRevenue90 += BigInt(d.amount);
          } catch (e) {
            if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
          }
        }
      }
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  const connected = (
    await db.query(
      "SELECT count(*)::int n FROM business_profiles p JOIN social_accounts s ON(s.tenant_id,s.id)=(p.tenant_id,p.social_account_id) WHERE p.tenant_id=$1 AND p.verification_state='verified' AND s.revoked_at IS NULL",
      [t]
    )
  ).rows[0].n;
  const actions = [];
  retentionGuard(c, 'AP-058', 'read', tenant, sources([profile]));
  if (!connected)
    actions.push({ label: 'Connect a Google Business Profile', tab: 'Google Business Profile' });
  if (siteProof && !sites) actions.push({ label: 'Publish your business website', tab: 'Website' });
  let campaignReceipts: null | number = null;
  try {
    const proof = retentionGuard(c, 'AP-019', 'read', tenant);
    retentionGuard(c, 'AP-054', 'read', tenant, sources([proof]));
    campaignReceipts = 0;
    const counts = (
      await db.query(
        `SELECT client_id,count(*)::int n FROM campaign_recipients WHERE tenant_id=$1 AND received_at::date BETWEEN ${retentionClock}::date-89 AND ${retentionClock}::date GROUP BY client_id`,
        [t]
      )
    ).rows;
    for (const r of counts) {
      try {
        const client = await fieldParent(db, c, { kind: 'client', id: r.client_id });
        retentionGuard(c, 'AP-054', 'read', client.target, sources([proof, client.proof]));
        campaignReceipts += Number(r.n);
      } catch (e) {
        if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
      }
    }
    if (!campaignReceipts) actions.push({ label: 'Review your next email campaign', tab: 'Campaigns' });
  } catch (e) {
    if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
  }
  return {
    start: window.rows[0].start,
    end: window.rows[0].end,
    visits90: siteProof ? consentVisits.length : null,
    visitors90: siteProof ? new Set(consentVisits.map((v) => v.visitor_digest.toString('hex'))).size : null,
    requests90: siteProof ? requests.size : null,
    connectedProfiles: connected,
    liveSites: sites,
    campaignReceipts,
    actions,
    bySource: [...rows.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((r) => ({ ...r, firstJobRevenue90: canPrice ? r.firstJobRevenue90.toString() : null }))
  };
}
