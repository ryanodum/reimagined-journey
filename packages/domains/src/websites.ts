import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import sharp from 'sharp';
import { authorize, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { assistantTextRail, type AssistantProvider } from '../../connectors/src/assistant-llm.ts';
export class SiteError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
export function rejectSite(code: string, message: string): never {
  throw new SiteError(code, message);
}
export function siteSuffix() {
  return process.env.FSM_SITE_SUFFIX ?? 'fieldwork.localhost';
}
export const plain = (v: unknown, max: number, required = true) => {
  if (
    typeof v !== 'string' ||
    (required && !v.trim()) ||
    v.length > max ||
    /[<>\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v)
  )
    rejectSite('INVALID_INPUT', 'Enter plain text within the displayed limit.');
  return v.trim();
};
const pageSlug = (v: string) => {
  if (
    !/^(?:home|[a-z0-9]+(?:-[a-z0-9]+)*)$/.test(v) ||
    v.length > 70 ||
    ['api', 'book', 'refer', 'site', '_next'].includes(v)
  )
    rejectSite('INVALID_INPUT', 'Choose a unique, lowercase page address.');
  return v;
};
const assetId = (s: unknown): s is string =>
  typeof s === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(s);
export function siteDecision(
  p: TrustedPolicyContext,
  id: string,
  feature: string,
  write: boolean,
  extra: TrustedPolicyContext['evidence'] = {}
) {
  const a = authorize(
    { ...p, evidence: { ...p.evidence, ...extra } },
    {
      featureId: feature,
      operation: write ? 'write' : 'read',
      surface: 'api',
      target: { id, tenantId: p.account.id }
    }
  );
  if (!a.allowed) rejectSite('FORBIDDEN', 'This website operation is unavailable.');
}
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, val]) => [k, canonical(val)])
    );
  return v;
}
async function siteCommandState(
  db: PoolClient,
  p: TrustedPolicyContext,
  commandId: string,
  operation: string,
  input: unknown
) {
  if (!assetId(commandId)) rejectSite('INVALID_INPUT', 'A valid command ID is required.');
  const hash = createHash('sha256')
      .update(JSON.stringify(canonical({ operation, input })))
      .digest(),
    t = p.account.id;
  const old = (
    await db.query(
      'SELECT member_id,input_hash,result FROM site_editor_commands WHERE tenant_id=$1 AND id=$2',
      [t, commandId]
    )
  ).rows[0];
  if (old && (old.member_id !== p.principal.id || !old.input_hash.equals(hash)))
    rejectSite('CONFLICT', 'The command ID belongs to a different edit.');
  return { hash, old };
}
export async function siteCommand<T>(
  db: PoolClient,
  p: TrustedPolicyContext,
  commandId: string,
  operation: string,
  input: unknown,
  fn: () => Promise<T>
): Promise<T> {
  const t = p.account.id;
  const { hash, old } = await siteCommandState(db, p, commandId, operation, input);
  if (old) return old.result;
  const result = await fn();
  await db.query(
    'INSERT INTO site_editor_commands(tenant_id,id,member_id,input_hash,result) VALUES($1,$2,$3,$4,$5)',
    [t, commandId, p.principal.id, hash, JSON.stringify(result)]
  );
  return result;
}
export interface Theme {
  accent: string;
  font: 'sans' | 'serif';
  logoId?: string;
  businessName: string;
}
export type SiteSection = {
  kind: string;
  heading?: string;
  body?: string;
  items?: { title: string; body: string }[];
  images?: { id: string; alt: string }[];
  button?: { label: string; page: string };
  formId?: string;
  autoReviews?:boolean;
  reviewIds?: string[];
};
export type SitePage = {
  id: string;
  slug: string;
  parentId: string | null;
  nav: string;
  title: string;
  description: string;
  position: number;
  sections: SiteSection[];
};
export type RevisionCommand = { commandId: string; releaseId: string; expectedVersion: number };
export type SiteRevision = {
  id: string;
  siteId: string;
  state: string;
  revision: number;
  version: number;
  theme: Theme;
  chatEnabled: boolean;
  reviewReason: string | null;
  story: string;
  subdomain: string;
  pages: SitePage[];
};
export async function readSiteRelease(db: PoolClient, t: string, id: string): Promise<SiteRevision> {
  const row = (
    await db.query<Omit<SiteRevision, 'pages'>>(
      `SELECT r.id,r.site_id AS "siteId",r.state,r.revision,r.edit_version AS version,r.published_theme AS theme,r.chat_enabled AS "chatEnabled",r.review_reason AS "reviewReason",s.story,s.subdomain FROM site_releases r JOIN business_sites s ON(s.tenant_id,s.id)=(r.tenant_id,r.site_id) WHERE r.tenant_id=$1 AND r.id=$2`,
      [t, id]
    )
  ).rows[0];
  if (!row) rejectSite('NOT_FOUND', 'Website revision unavailable.');
  const pages = (
    await db.query<SitePage>(
      `SELECT p.id,p.slug,p.parent_id AS "parentId",p.navigation_label nav,p.title,p.description,p.position,coalesce((SELECT jsonb_agg(s.content||jsonb_build_object('kind',s.section_type)||CASE WHEN s.form_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('formId',s.form_id) END ORDER BY s.position) FROM site_sections s WHERE s.tenant_id=p.tenant_id AND s.page_id=p.id),'[]'::jsonb) sections FROM site_pages p WHERE p.tenant_id=$1 AND p.release_id=$2 ORDER BY p.position,p.id`,
      [t, id]
    )
  ).rows;
  return { ...row, pages };
}
export async function siteWorkspace(db: PoolClient, p: TrustedPolicyContext) {
  siteDecision(p, p.account.id, 'AP-004', false);
  return (
    await db.query(
      `SELECT r.id,r.site_id AS "siteId",r.state,r.revision,r.edit_version AS version,s.subdomain FROM site_releases r JOIN business_sites s ON(s.tenant_id,s.id)=(r.tenant_id,r.site_id) WHERE r.tenant_id=$1 ORDER BY s.subdomain,r.revision DESC`,
      [p.account.id]
    )
  ).rows;
}
async function draft(db: PoolClient, t: string, i: RevisionCommand) {
  const r = await readSiteRelease(db, t, i.releaseId);
  if (r.state !== 'draft' || r.version !== i.expectedVersion)
    rejectSite('CONFLICT', 'Reload the current draft before editing.');
  return r;
}
async function bump(db: PoolClient, t: string, id: string) {
  await db.query('UPDATE site_releases SET edit_version=edit_version+1 WHERE tenant_id=$1 AND id=$2', [
    t,
    id
  ]);
  return readSiteRelease(db, t, id);
}
export type SiteGeneration = {
  commandId: string;
  subdomain: string;
  story: string;
  serviceNames?: string[] | null;
};
type SiteTransaction = <T>(work: (db: PoolClient, p: TrustedPolicyContext) => Promise<T>) => Promise<T>;

export async function generateSite(transact: SiteTransaction, i: SiteGeneration) {
  const snapshot = await transact(async (db, p) => {
    const t = p.account.id;
    siteDecision(p, t, 'AP-001', true);
    const { old } = await siteCommandState(db, p, i.commandId, 'generate', i);
    if (old) return { existing: old.result as SiteRevision };
    if ((await db.query('SELECT fsm.reserved_site_subdomain($1) reserved', [pageSlug(i.subdomain)])).rows[0].reserved)
      rejectSite('INVALID_INPUT', 'That website address is reserved.');
    const brand = (
      await db.query<{ display_name: string }>('SELECT display_name FROM tenants WHERE id=$1', [t])
    ).rows[0].display_name;
    return { t, brand };
  });
  if (snapshot.existing !== undefined) return snapshot.existing;
  const { t, brand } = snapshot;
  const name = pageSlug(i.subdomain),
    story = plain(i.story, 1000);
  if (
    name.length > 55 ||
    (i.serviceNames != null && (!Array.isArray(i.serviceNames) || i.serviceNames.length > 25))
  )
    rejectSite('INVALID_INPUT', 'Use up to 25 service pages.');
  const overrides = Array.from(new Set((i.serviceNames ?? []).map((s) => plain(s, 72))));
  const provider = (process.env.FSM_SITE_TEXT_PROVIDER ??
      (process.env.NODE_ENV === 'production' ? 'openai' : 'simulator')) as AssistantProvider,
    rail = assistantTextRail(provider);
  let services = overrides;
  if (!services.length) {
    let candidates: unknown;
    if (provider === 'simulator') {
      // Extract explicit lists from the business's own prose. Keep ambiguous descriptions on the home page.
      candidates = [
        ...story.matchAll(
          /\b(?:we (?:also )?(?:offer|provide|perform|speciali[sz]e in|handle)|(?:our )?services? (?:include|includes|are)|services\s*:|including)\s+([^.!?;]+)/gi
        )
      ]
        .flatMap((match) => match[1].split(/,\s*(?:and\s+)?|\s+and\s+/i))
        .map((name) =>
          name
            .replace(
              /\s+(?:for (?:our |local )?(?:homeowners|businesses|customers)|throughout|across)\b.*$/i,
              ''
            )
            .trim()
        )
        .filter((name) => name.length > 0 && name.length <= 72);
    } else {
      const list = await rail.complete({
        tenantId: t,
        requestId: i.commandId,
        purpose: 'marketing',
        prompt: 'Identify the services explicitly offered in this business description.',
        instructions:
          'Return only a JSON array of up to 25 service names. Copy each name verbatim from the description. Use an empty array if no services are specified.',
        evidence: [{ label: 'Business description', value: story }]
      });
      try {
        candidates = JSON.parse(list.text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
      } catch {
        rejectSite(
          'PROVIDER_ERROR',
          'The service list could not be generated. Try again or specify the service names.'
        );
      }
    }
    if (!Array.isArray(candidates))
      rejectSite('PROVIDER_ERROR', 'The generator returned an invalid service list.');
    const distinct = new Map<string, string>();
    for (const item of candidates) {
      if (
        typeof item !== 'string' ||
        !item.trim() ||
        item.length > 72 ||
        !story.toLowerCase().includes(item.trim().toLowerCase())
      )
        continue;
      const name = plain(item, 72);
      distinct.set(name.toLowerCase(), name.charAt(0).toUpperCase() + name.slice(1));
      if (distinct.size === 25) break;
    }
    services = [...distinct.values()];
  }
  const pages: { slug: string; pos: number; service: string | undefined; headline: string; body: string }[] =
    [];
  const used = new Set(['home']);
  for (let pos = 0; pos < services.length + 1; pos++) {
    const service = services[pos - 1],
      headline = service ?? brand;
    let slug = 'home',
      body = story;
    if (service) {
      slug =
        service
          .toLowerCase()
          .normalize('NFKD')
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 60) || 'service';
      const base = slug;
      let suffix = pos;
      while (used.has(slug) || ['api', 'site', 'book', 'refer'].includes(slug)) slug = base + '-' + suffix++;
      used.add(slug);
    }
    const copy = await rail.complete({
      tenantId: t,
      requestId: i.commandId,
      purpose: 'marketing',
      instructions:
        'Write one short paragraph of plain website copy about the named service or the business. Use only supplied facts. Do not invent credentials or guarantees.',
      prompt: service ? 'Describe ' + service : 'Write the homepage introduction.',
      evidence: [{ label: brand, value: story }, ...(service ? [{ label: 'Service', value: service }] : [])]
    });
    body = plain(copy.text.slice(0, 1400), 1400);
    pages.push({ slug, pos, service, headline, body });
  }
  return transact(async (db, p) => {
    siteDecision(p, t, 'AP-001', true);
    return siteCommand(db, p, i.commandId, 'generate', i, async () => {
      const current = (await db.query('SELECT display_name FROM tenants WHERE id=$1', [t])).rows[0]
        .display_name;
      if (brand !== current) rejectSite('CONFLICT', 'The business name changed. Generate the draft again.');
      const theme = { businessName: brand, accent: '#225349', font: 'sans' };
      const inserted = await db.query(
        'INSERT INTO business_sites(tenant_id,subdomain,story,theme)VALUES($1,$2,$3,$4) ON CONFLICT(subdomain) DO NOTHING RETURNING id',
        [t, name, story, theme]
      );
      if (!inserted.rowCount) rejectSite('CONFLICT', 'That website address is already in use.');
      const site = inserted.rows[0].id,
        id = (
          await db.query(
            "INSERT INTO site_releases(tenant_id,site_id,state,revision,published_theme)VALUES($1,$2,'draft',1,$3) RETURNING id",
            [t, site, theme]
          )
        ).rows[0].id;
      for (const { slug, pos, service, headline, body } of pages) {
        const pg = (
          await db.query(
            'INSERT INTO site_pages(tenant_id,release_id,slug,position,navigation_label,title,description)VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
            [t, id, pageSlug(slug), pos, service ?? 'Home', headline, body.slice(0, 220)]
          )
        ).rows[0].id;
        await db.query(
          "INSERT INTO site_sections(tenant_id,page_id,section_type,position,content)VALUES($1,$2,'hero',0,$3)",
          [t, pg, { heading: headline, body }]
        );
      }
      return readSiteRelease(db, t, id);
    });
  });
}
export async function forkSite(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; releaseId: string }
) {
  const t = p.account.id;
  siteDecision(p, t, 'AP-003', true);
  return siteCommand(db, p, i.commandId, 'fork', i, async () => {
    const before = await readSiteRelease(db, t, i.releaseId);
    if (before.state === 'draft') return before;
    const existing = (
      await db.query("SELECT id FROM site_releases WHERE tenant_id=$1 AND site_id=$2 AND state='draft'", [
        t,
        before.siteId
      ])
    ).rows[0];
    if (existing) return readSiteRelease(db, t, existing.id);
    const id = (
        await db.query(
          `INSERT INTO site_releases(tenant_id,site_id,state,revision,published_theme,chat_enabled)SELECT $1,$2,'draft',max(revision)+1,$3,$4 FROM site_releases WHERE tenant_id=$1 AND site_id=$2 RETURNING id`,
          [t, before.siteId, before.theme, before.chatEnabled]
        )
      ).rows[0].id,
      ids = new Map<string, string>();
    for (const page of before.pages) {
      const newId = randomUUID();
      ids.set(page.id, newId);
      await db.query(
        'INSERT INTO site_pages(tenant_id,id,release_id,slug,position,navigation_label,title,description)VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [t, newId, id, page.slug, page.position, page.nav, page.title, page.description]
      );
      await db.query(
        'INSERT INTO site_sections(tenant_id,page_id,section_type,position,content,form_id) SELECT tenant_id,$3,section_type,position,content,form_id FROM site_sections WHERE tenant_id=$1 AND page_id=$2',
        [t, page.id, newId]
      );
    }
    for (const page of before.pages)
      if (page.parentId)
        await db.query('UPDATE site_pages SET parent_id=$3 WHERE tenant_id=$1 AND id=$2', [
          t,
          ids.get(page.id),
          ids.get(page.parentId)
        ]);
    return readSiteRelease(db, t, id);
  });
}
export async function siteNavigation(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: RevisionCommand & { pages: { id?: string; parentId?: string; nav: string; slug: string }[] }
) {
  const t = p.account.id;
  siteDecision(p, t, 'AP-002', true);
  return siteCommand(db, p, i.commandId, 'navigation', i, async () => {
    const r = await draft(db, t, i);
    if (!Array.isArray(i.pages) || i.pages.length < 1 || i.pages.length > 100)
      rejectSite('INVALID_INPUT', 'Choose between one and 100 pages.');
    const old = new Set(r.pages.map((p) => p.id)),
      entries = i.pages.map((v) => ({
        id: v.id ?? randomUUID(),
        parent: v.parentId ?? null,
        slug: pageSlug(v.slug),
        nav: plain(v.nav, 80)
      }));
    const parents = new Map(entries.map((v) => [v.id, v.parent]));
    if (
      parents.size !== entries.length ||
      new Set(entries.map((v) => v.slug)).size !== entries.length ||
      !entries.some((v) => v.slug === 'home' && !v.parent) ||
      i.pages.some((v) => v.id && !old.has(v.id))
    )
      rejectSite('INVALID_INPUT', 'Use unique pages and a top-level home page.');
    for (const v of entries) {
      const seen = new Set([v.id]);
      let parent = v.parent;
      while (parent) {
        if (seen.has(parent) || !parents.has(parent))
          rejectSite('INVALID_INPUT', 'Navigation must be a tree within this revision.');
        seen.add(parent);
        parent = parents.get(parent) ?? null;
      }
    }
    await db.query(
      'UPDATE site_pages SET parent_id=NULL,slug=id::text WHERE tenant_id=$1 AND release_id=$2',
      [t, i.releaseId]
    );
    for (const id of old)
      if (!parents.has(id)) {
        await db.query('DELETE FROM site_sections WHERE tenant_id=$1 AND page_id=$2', [t, id]);
        await db.query('DELETE FROM site_pages WHERE tenant_id=$1 AND release_id=$2 AND id=$3', [
          t,
          i.releaseId,
          id
        ]);
      }
    for (const [pos, v] of entries.entries()) {
      if (old.has(v.id))
        await db.query(
          'UPDATE site_pages SET position=$3,slug=$4,navigation_label=$5 WHERE tenant_id=$1 AND id=$2',
          [t, v.id, pos, v.slug, v.nav]
        );
      else
        await db.query(
          "INSERT INTO site_pages(tenant_id,id,release_id,position,slug,navigation_label,title,description)VALUES($1,$2,$3,$4,$5,$6,$6,'')",
          [t, v.id, i.releaseId, pos, v.slug, v.nav]
        );
    }
    for (const v of entries)
      if (v.parent)
        await db.query('UPDATE site_pages SET parent_id=$3 WHERE tenant_id=$1 AND id=$2', [
          t,
          v.id,
          v.parent
        ]);
    return bump(db, t, i.releaseId);
  });
}
const reviewSelection = `SELECT g.id,g.author_display AS author,g.rating,g.body FROM google_reviews g JOIN business_profiles bp ON(bp.tenant_id,bp.id)=(g.tenant_id,g.profile_id) JOIN social_accounts a ON(a.tenant_id,a.id)=(bp.tenant_id,bp.social_account_id) WHERE g.tenant_id=$1 AND bp.verification_state='verified' AND a.verified_at IS NOT NULL AND a.revoked_at IS NULL AND a.channel='google_business'`;
const publishedForms = `SELECT f.id,f.name,l.public_token token FROM booking_forms f JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id) WHERE f.tenant_id=$1 AND f.status='published'`;
export async function siteEmbeds(db: PoolClient, p: TrustedPolicyContext) {
  siteDecision(p, p.account.id, 'AP-004', false);
  return {
    forms: (await db.query(publishedForms + ' ORDER BY f.name', [p.account.id])).rows,
    reviews: (await db.query(reviewSelection + ' ORDER BY g.reviewed_at DESC LIMIT 100', [p.account.id])).rows
  };
}
async function assertImage(db: PoolClient, t: string, site: string, id: string) {
  if (
    !assetId(id) ||
    !(
      await db.query('SELECT FROM site_image_assets WHERE tenant_id=$1 AND site_id=$2 AND id=$3', [
        t,
        site,
        id
      ])
    ).rowCount
  )
    rejectSite('INVALID_INPUT', 'Choose an image uploaded to this site.');
}
async function validateSection(
  db: PoolClient,
  t: string,
  r: Awaited<ReturnType<typeof readSiteRelease>>,
  s: SiteSection
) {
  if (
    !s ||
    typeof s !== 'object' ||
    ![
      'hero',
      'cards',
      'text',
      'gallery',
      'faq',
      'banner',
      'testimonials',
      'form',
      'reviews',
      'showcase',
    ].includes(s.kind) ||
    Object.keys(s).some(
      (k) =>
        ![
          'kind',
          'heading',
          'body',
          'items',
          'images',
          'button',
          'formId',
          'reviewIds',
          'autoReviews',
        ].includes(k),
    )
  )
    rejectSite('INVALID_INPUT', 'Choose a supported website section.');
  const content: Omit<SiteSection, 'kind'> = {};
  if (s.heading) content.heading = plain(s.heading, 160);
  if (s.body) content.body = plain(s.body, 9000);
  if (s.items) {
    if (!Array.isArray(s.items) || s.items.length > 50)
      rejectSite('INVALID_INPUT', 'Use up to 50 entries per section.');
    content.items = s.items.map((x) => ({ title: plain(x.title, 120), body: plain(x.body, 1600) }));
  }
  if (s.button) {
    if (!r.pages.some((p) => p.slug === s.button?.page))
      rejectSite('INVALID_INPUT', 'Select a page on this website for the button.');
    content.button = { label: plain(s.button.label, 70), page: s.button.page };
  }
  if (s.images) {
    if (!Array.isArray(s.images) || s.images.length > 30)
      rejectSite('INVALID_INPUT', 'Use up to 30 images per section.');
    content.images = [];
    for (const image of s.images) {
      await assertImage(db, t, r.siteId, image.id);
      content.images.push({ id: image.id, alt: plain(image.alt, 200) });
    }
  }
  if (s.kind === 'form') {
    if (!assetId(s.formId) || !(await db.query(publishedForms + ' AND f.id=$2', [t, s.formId])).rowCount)
      rejectSite('INVALID_INPUT', 'Select a published intake form.');
  } else if (s.formId) rejectSite('INVALID_INPUT', 'Forms belong in form sections.');
  if (s.autoReviews !== undefined && (s.kind !== 'reviews' || typeof s.autoReviews !== 'boolean'))
    rejectSite('INVALID_INPUT', 'Invalid automatic reviews option.');
  if (s.kind === 'reviews' && s.autoReviews) {
    content.autoReviews = true;
    return content;
  }
  if (s.kind === 'reviews') {
    if (
      !Array.isArray(s.reviewIds) ||
      s.reviewIds.length < 1 ||
      s.reviewIds.length > 20 ||
      s.reviewIds.some((id) => !assetId(id))
    )
      rejectSite('INVALID_INPUT', 'Select one to twenty verified reviews.');
    const ids = Array.from(new Set(s.reviewIds));
    if ((await db.query(reviewSelection + ' AND g.id=ANY($2::uuid[])', [t, ids])).rowCount !== ids.length)
      rejectSite('FORBIDDEN', 'A selected review is unavailable.');
    content.reviewIds = ids;
  } else if (s.reviewIds) rejectSite('INVALID_INPUT', 'Review references belong in a reviews section.');
  return content;
}
export async function editSections(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: RevisionCommand & { pageId: string; sections: SiteSection[] }
) {
  const t = p.account.id;
  siteDecision(p, t, 'AP-003', true);
  if (!Array.isArray(i.sections) || i.sections.length > 60)
    rejectSite('INVALID_INPUT', 'Use up to 60 sections per page.');
  if (i.sections.some((s) => s?.kind === 'form' || s?.kind === 'reviews')) siteDecision(p, t, 'AP-005', true);
  return siteCommand(db, p, i.commandId, 'sections', i, async () => {
    const r = await draft(db, t, i);
    if (!r.pages.some((v) => v.id === i.pageId)) rejectSite('NOT_FOUND', 'Page unavailable.');
    await db.query('DELETE FROM site_sections WHERE tenant_id=$1 AND page_id=$2', [t, i.pageId]);
    for (const [pos, s] of i.sections.entries()) {
      const content = await validateSection(db, t, r, s);
      await db.query(
        'INSERT INTO site_sections(tenant_id,page_id,section_type,position,content,form_id)VALUES($1,$2,$3,$4,$5,$6)',
        [t, i.pageId, s.kind, pos, content, s.formId ?? null]
      );
    }
    return bump(db, t, i.releaseId);
  });
}
export async function editMetadata(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: RevisionCommand & { pageId: string; title: string; description: string }
) {
  const t = p.account.id;
  siteDecision(p, t, 'AP-007', true);
  return siteCommand(db, p, i.commandId, 'metadata', i, async () => {
    await draft(db, t, i);
    const result = await db.query(
      'UPDATE site_pages SET title=$4,description=$5 WHERE tenant_id=$1 AND release_id=$2 AND id=$3',
      [t, i.releaseId, i.pageId, plain(i.title, 160), plain(i.description, 400)]
    );
    if (!result.rowCount) rejectSite('NOT_FOUND', 'Page unavailable.');
    return bump(db, t, i.releaseId);
  });
}
export async function editTheme(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: RevisionCommand & { theme: Theme; chatEnabled: boolean }
) {
  const t = p.account.id;
  siteDecision(p, t, 'AP-003', true);
  return siteCommand(db, p, i.commandId, 'theme', i, async () => {
    const r = await draft(db, t, i);
    if (!/^#[0-9a-fA-F]{6}$/.test(i.theme.accent) || !['serif', 'sans'].includes(i.theme.font))
      rejectSite('INVALID_INPUT', 'Choose an available font and accent color.');
    if (i.theme.logoId) await assertImage(db, t, r.siteId, i.theme.logoId);
    const theme = {
      accent: i.theme.accent,
      font: i.theme.font,
      businessName: plain(i.theme.businessName, 160),
      logoId: i.theme.logoId ?? null
    };
    await db.query(
      'UPDATE site_releases SET published_theme=$3,chat_enabled=$4 WHERE tenant_id=$1 AND id=$2',
      [t, i.releaseId, theme, i.chatEnabled]
    );
    return bump(db, t, i.releaseId);
  });
}
export async function prepareSiteImage(base64: string) {
  if (
    typeof base64 !== 'string' ||
    base64.length > 2800000 ||
    !base64.length ||
    base64.length % 4 !== 0 ||
    /[^A-Za-z0-9+/=]/.test(base64)
  )
    rejectSite('INVALID_INPUT', 'Use an image smaller than 2 MB.');
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.toString('base64') !== base64) rejectSite('INVALID_INPUT', 'Invalid image encoding.');
  let image: Buffer;
  try {
    const input = sharp(bytes, { limitInputPixels: 28e6, failOn: 'error' });
    const m = await input.metadata();
    if (!['png', 'jpeg', 'webp'].includes(m.format) || (m.pages && m.pages > 1)) throw Error();
    image = await input
      .autoOrient()
      .resize({ width: 2200, height: 2200, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 83 })
      .toBuffer();
  } catch {
    rejectSite('INVALID_INPUT', 'Choose a decodable JPEG, PNG or WebP image.');
  }
  return { image, hash: createHash('sha256').update(bytes).digest('hex') };
}
export async function uploadSiteImage(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; releaseId: string; alt: string; base64: string },
  prepared: Awaited<ReturnType<typeof prepareSiteImage>>
) {
  const t = p.account.id;
  siteDecision(p, t, 'AP-003', true);
  return siteCommand(db, p, i.commandId, 'image', { ...i, base64: prepared.hash }, async () => {
    const r = await readSiteRelease(db, t, i.releaseId);
    if (r.state !== 'draft') rejectSite('CONFLICT', 'Select an editable draft.');
    const result = await db.query(
      'INSERT INTO site_image_assets(tenant_id,site_id,created_by,alt_text,webp)VALUES($1,$2,$3,$4,$5) RETURNING id',
      [t, r.siteId, p.principal.id, plain(i.alt, 200), prepared.image]
    );
    return result.rows[0].id as string;
  });
}
export async function submitPublication(db: PoolClient, p: TrustedPolicyContext, i: RevisionCommand) {
  const t = p.account.id;
  siteDecision(p, t, 'AP-006', true);
  if (p.account.subscription?.status !== 'paid')
    rejectSite('FORBIDDEN', 'A paid subscription is required to publish.');
  return siteCommand(db, p, i.commandId, 'publish', i, async () => {
    const r = await draft(db, t, i);
    if (
      (
        await db.query("SELECT FROM site_releases WHERE tenant_id=$1 AND site_id=$2 AND state='review'", [
          t,
          r.siteId
        ])
      ).rowCount
    )
      rejectSite('CONFLICT', 'Finish the current publication review first.');
    await db.query(
      "UPDATE site_releases SET state='review',submitted_at=now(),submitted_by=$3 WHERE tenant_id=$1 AND id=$2",
      [t, r.id, p.principal.id]
    );
    return bump(db, t, r.id);
  });
}
export async function withPublishedSite<T>(
  pool: Pool,
  host: string,
  work: (db: PoolClient, t: string, r: Awaited<ReturnType<typeof readSiteRelease>>) => Promise<T>
) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    if (typeof host !== 'string' || host.length > 253 || !/^[a-z0-9.-]+$/.test(host))
      rejectSite('NOT_FOUND', 'Website unavailable.');
    const record = (await db.query('SELECT * FROM fsm.website_locator($1,$2)', [host, siteSuffix()])).rows[0];
    if (!record) rejectSite('NOT_FOUND', 'Website unavailable.');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [record.tenant_id]);
    const release = await readSiteRelease(db, record.tenant_id, record.release_id);
    if (release.state !== 'live') rejectSite('NOT_FOUND', 'Website unavailable.');
    const result = await work(db, record.tenant_id, release);
    await db.query('COMMIT');
    return result;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export async function renderSitePage(
  db: PoolClient,
  t: string,
  r: Awaited<ReturnType<typeof readSiteRelease>>,
  slug: string
) {
  const page = r.pages.find((x) => x.slug === slug);
  if (!page) rejectSite('NOT_FOUND', 'Page unavailable.');
  const sections = [];
  for (const section of page.sections) {
    const { formId, reviewIds, ...publicContent } = section;
    const form = formId ? (await db.query(publishedForms + ' AND f.id=$2', [t, formId])).rows[0] : null,
      reviews = section.autoReviews
        ? (await db.query(reviewSelection + ' ORDER BY g.reviewed_at DESC,g.id LIMIT 6', [t])).rows
        : reviewIds
          ? (
              await db.query(
                reviewSelection + ' AND g.id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],g.id)',
                [t, reviewIds],
              )
            ).rows
          : [];
    sections.push({ ...publicContent, form: form ? { name: form.name, token: form.token } : null, reviews });
  }
  return {
    revision: r.revision,
    theme: r.theme,
    slug,
    pageTitle: page.title,
    pageDescription: page.description,
    chatEnabled: r.chatEnabled,
    navigation: r.pages.map((p) => ({
      slug: p.slug,
      label: p.nav,
      parentSlug: r.pages.find((other) => other.id === p.parentId)?.slug ?? null
    })),
    sections
  };
}
export async function releaseImage(
  db: PoolClient,
  t: string,
  r: Awaited<ReturnType<typeof readSiteRelease>>,
  id: string
) {
  if (
    !assetId(id) ||
    !(
      r.theme.logoId === id ||
      r.pages.some((pg) => pg.sections.some((s) => s.images?.some((im) => im.id === id)))
    )
  )
    rejectSite('NOT_FOUND', 'Image unavailable.');
  const img = (
    await db.query('SELECT webp FROM site_image_assets WHERE tenant_id=$1 AND site_id=$2 AND id=$3', [
      t,
      r.siteId,
      id
    ])
  ).rows[0];
  if (!img) rejectSite('NOT_FOUND', 'Image unavailable.');
  return img.webp as Buffer;
}
