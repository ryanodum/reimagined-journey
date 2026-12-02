import { mailingLines } from './postal-address.ts';
import type { PoolClient } from 'pg';
import { authorize, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { saveBrandLogo } from './brand-logo.ts';
import { HubError } from './client-hub.ts';
import type { QuoteBrand } from './quotes-types.ts';
export type QuoteBrandSnapshot = QuoteBrand;
export async function quoteBrandSnapshot(db: PoolClient, t: string): Promise<QuoteBrand> {
  const row = (
    await db.query<QuoteBrand>(
      `SELECT coalesce(s.business_name,p.public_business_name,t.display_name) AS "businessName",
   coalesce(s.public_contact,p.public_contact) AS "publicContact",CASE WHEN coalesce(s.use_portal_logo,true) THEN p.logo_asset_id ELSE s.logo_asset_id END AS "logoAssetId",
   coalesce(s.header_color,'#184c41') AS "headerColor",CASE WHEN s.envelope_layout THEN 'envelope' ELSE 'standard' END AS layout,
   s.footer_text AS footer,s.default_terms AS "standardTerms",coalesce(s.quote_term,'Quote') AS terminology FROM tenants t
   LEFT JOIN portal_settings p ON p.tenant_id=t.id LEFT JOIN document_styles s ON s.tenant_id=t.id WHERE t.id=$1`,
      [t]
    )
  ).rows[0];
  if (!row) throw new HubError('NOT_FOUND', 'Workspace unavailable.');
  return row;
}
function requireRead(ctx: TrustedPolicyContext) {
  const result = authorize(ctx, {
    surface: 'api',
    featureId: 'OPS124',
    operation: 'read',
    target: { tenantId: ctx.account.id, id: ctx.account.id }
  });
  if (!result.allowed) throw new HubError('FORBIDDEN', 'Document settings require administrator permission.');
}
export async function documentBranding(db: PoolClient, ctx: TrustedPolicyContext) {
  requireRead(ctx);
  const row = (
    await db.query<{ revision: number; usePortalLogo: boolean }>(
      `SELECT revision,use_portal_logo AS "usePortalLogo" FROM document_styles WHERE tenant_id=$1`,
      [ctx.account.id]
    )
  ).rows[0];
  return {
    ...(await quoteBrandSnapshot(db, ctx.account.id)),
    revision: row?.revision ?? 0,
    usePortalLogo: row?.usePortalLogo ?? true
  };
}
type Edit = Omit<QuoteBrand, 'logoAssetId'> & {
  usePortalLogo: boolean;
  removeLogo?: boolean;
  logoBase64?: string;
  expectedRevision: number;
};
function textField(value: string | null, max: number) {
  if (value !== null && (typeof value !== 'string' || value.length > max))
    throw new HubError('INVALID_INPUT', 'Check the document branding fields.');
  return value?.trim() || null;
}
export async function updateDocumentBranding(db: PoolClient, ctx: TrustedPolicyContext, input: Edit) {
  const current = await documentBranding(db, ctx),
    t = ctx.account.id;
  if (input.expectedRevision !== current.revision)
    throw new HubError('CONFLICT', 'Document branding has changed.');
  if (!ctx.principal.memberId) throw new HubError('FORBIDDEN', 'Administrator access required.');
  for (const featureId of ['FIN-004', 'FIN-006'] as const) {
    if (
      !authorize(ctx, { featureId, operation: 'write', surface: 'api', target: { id: t, tenantId: t } })
        .allowed
    )
      throw new HubError('FORBIDDEN', 'Administrator access required.');
  }
  if (
    !['Quote', 'Estimate'].includes(input.terminology) ||
    !['standard', 'envelope'].includes(input.layout) ||
    !/^#[a-fA-F0-9]{6}$/.test(input.headerColor) ||
    typeof input.usePortalLogo !== 'boolean' ||
    (input.logoBase64 && (input.usePortalLogo || input.removeLogo))
  )
    throw new HubError('INVALID_INPUT', 'Invalid document style.');
  const business = textField(input.businessName, 160);
  if (!business) throw new HubError('INVALID_INPUT', 'Business name is required.');
  const logo = input.removeLogo
    ? null
    : input.logoBase64
      ? await saveBrandLogo(db, t, ctx.principal.memberId, input.logoBase64)
      : current.logoAssetId;
  await db.query(
    `INSERT INTO document_styles(tenant_id,quote_term,logo_asset_id,header_color,footer_text,envelope_layout,default_terms,business_name,public_contact,use_portal_logo)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id) DO UPDATE SET quote_term=excluded.quote_term,logo_asset_id=excluded.logo_asset_id,
   header_color=excluded.header_color,footer_text=excluded.footer_text,envelope_layout=excluded.envelope_layout,default_terms=excluded.default_terms,
   business_name=excluded.business_name,public_contact=excluded.public_contact,use_portal_logo=excluded.use_portal_logo,revision=document_styles.revision+1`,
    [
      t,
      input.terminology,
      logo,
      input.headerColor,
      textField(input.footer, 2000),
      input.layout === 'envelope',
      textField(input.standardTerms, 20000),
      business,
      textField(input.publicContact, 500),
      input.usePortalLogo
    ]
  );
  await db.query(
    "INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,$2,'member','documents.branding.changed','tenant',$1,$3,gen_random_uuid())",
    [t, ctx.principal.memberId, { revision: current.revision + 1 }]
  );
  return documentBranding(db, ctx);
}

/** Use the client’s mailing address, falling back to the property bound to this quote. */
export async function quotePostalRecipient(db: PoolClient, tenant: string, id: string) {
  const row = (
    await db.query<{ name:string; billing:Record<string,string|null>|null; property:Record<string,string|null> }>(
      `SELECT c.display_name AS name,c.billing_address AS billing,
        jsonb_build_object('addressLine',p.address_line,'city',p.city,'region',p.region,'postalCode',p.postal_code,'countryCode',p.country_code) AS property
   FROM quotes q JOIN clients c ON (c.tenant_id,c.id)=(q.tenant_id,q.client_id)
   LEFT JOIN properties p ON(p.tenant_id,p.id,p.client_id)=(q.tenant_id,q.property_id,q.client_id)
   WHERE q.tenant_id=$1 AND q.id=$2`,
      [tenant, id]
    )
  ).rows[0];
  return row ? { name:row.name, lines:mailingLines(row.billing,row.property) } : undefined;
}
