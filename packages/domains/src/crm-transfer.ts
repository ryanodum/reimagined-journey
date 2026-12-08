import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { IdentityPrincipal } from './identity.ts';
import { CrmError, crmMutation, crmPermission, requireClientScope } from './crm.ts';

type Actor = Pick<IdentityPrincipal, 'memberId' | 'sessionId' | 'tenantId'>;

export interface ClientMergeInput {
  requestId: string;
  primaryClientId: string;
  secondaryClientId: string;
  expectedPrimaryRevision: number;
  expectedSecondaryRevision: number;
}
export interface PropertyMergeInput {
  requestId: string;
  clientId: string;
  primaryPropertyId: string;
  secondaryPropertyId: string;
  expectedPrimaryRevision: number;
  expectedSecondaryRevision: number;
}
export interface MergeResult {
  mergeId: string;
  primaryId: string;
  secondaryId: string;
  contactsCopied: number;
  propertiesCopied: number;
  disabledPaymentMethods: number;
  revokedBankAuthorizations: number;
  pausedAutopayInstructions: number;
}

function validatePair(primary: string, secondary: string, primaryVersion: number, secondaryVersion: number) {
  if (
    primary === secondary ||
    !Number.isSafeInteger(primaryVersion) ||
    !Number.isSafeInteger(secondaryVersion) ||
    primaryVersion < 1 ||
    secondaryVersion < 1
  )
    throw new CrmError('INVALID_INPUT', 'Select two distinct current records with their revisions.');
}
const conflict = (message: string) => new CrmError('CONFLICT', message);

async function copyFields(
  db: PoolClient,
  tenantId: string,
  kind: 'client' | 'property',
  source: string,
  destination: string,
) {
  // Keep existing destination values when both records have the same definition;
  // the conflicting source value remains on its immutable source identity.
  await db.query(
    `INSERT INTO custom_field_values(tenant_id,definition_id,entity_kind,entity_id,field_type,text_value,numeric_value,boolean_value,area_unit,date_value,source_value_id)
    SELECT tenant_id,definition_id,entity_kind,$4,field_type,text_value,numeric_value,boolean_value,area_unit,date_value,id
    FROM custom_field_values WHERE tenant_id=$1 AND entity_kind=$2 AND entity_id=$3
    ON CONFLICT(tenant_id,definition_id,entity_id) DO NOTHING`,
    [tenantId, kind, source, destination],
  );
}

export async function mergeProperties(
  db: PoolClient,
  actor: Actor,
  input: PropertyMergeInput,
): Promise<MergeResult> {
  const { tenantId } = actor;
  const { clientId, primaryPropertyId: primary, secondaryPropertyId: secondary } = input;
  validatePair(primary, secondary, input.expectedPrimaryRevision, input.expectedSecondaryRevision);
  const scope = await crmPermission(db, actor, 'properties', 'merge', true);
  await requireClientScope(db, actor, scope, clientId);
  return crmMutation(db, actor, 'property.merged', input, 'client', clientId, async () => {
    const { rows } = await db.query<{ id: string; revision: number; merged_into: string | null }>(
      `SELECT id,revision,merged_into FROM properties
      WHERE tenant_id=$1 AND client_id=$2 AND id=ANY($3::uuid[]) ORDER BY id FOR UPDATE`,
      [tenantId, clientId, [primary, secondary]],
    );
    if (rows.length !== 2)
      throw new CrmError('NOT_FOUND', 'Select two properties belonging to this customer.');
    if (
      rows.some(
        (p) =>
          p.merged_into ||
          p.revision !== (p.id === primary ? input.expectedPrimaryRevision : input.expectedSecondaryRevision),
      )
    )
      throw conflict('A property changed. Reload both properties before merging.');
    const taxes = await db.query<{ property_id: string; tax_profile_id: string }>(
      'SELECT property_id,tax_profile_id FROM property_tax_settings WHERE tenant_id=$1 AND property_id=ANY($2::uuid[])',
      [tenantId, [primary, secondary]],
    );
    if (new Set(taxes.rows.map((r) => r.tax_profile_id)).size > 1)
      throw conflict('Reconcile the different property tax profiles before merging.');
    await db.query(
      `INSERT INTO property_tax_settings(tenant_id,property_id,tax_profile_id)
      SELECT tenant_id,$2,tax_profile_id FROM property_tax_settings WHERE tenant_id=$1 AND property_id=$3
      ON CONFLICT(tenant_id,property_id) DO NOTHING`,
      [tenantId, primary, secondary],
    );
    const links = await db.query(
      `INSERT INTO property_contacts AS dest(tenant_id,client_id,property_id,contact_id,billing_contact)
      SELECT tenant_id,client_id,$3,contact_id,billing_contact FROM property_contacts WHERE tenant_id=$1 AND client_id=$2 AND property_id=$4
      ON CONFLICT(tenant_id,property_id,contact_id) DO UPDATE SET billing_contact=dest.billing_contact OR excluded.billing_contact`,
      [tenantId, clientId, primary, secondary],
    );
    await copyFields(db, tenantId, 'property', secondary, primary);
    await db.query('UPDATE properties SET merged_into=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2', [
      tenantId,
      secondary,
      primary,
    ]);
    await db.query('UPDATE properties SET revision=revision+1 WHERE tenant_id=$1 AND id=$2', [
      tenantId,
      primary,
    ]);
    const mergeId = randomUUID();
    await db.query(
      `INSERT INTO crm_merges(tenant_id,id,entity_kind,primary_client_id,secondary_client_id,
      primary_property_id,secondary_property_id,actor_id) VALUES($1,$2,'property',$3,$3,$4,$5,$6)`,
      [tenantId, mergeId, clientId, primary, secondary, actor.memberId],
    );
    return {
      mergeId,
      primaryId: primary,
      secondaryId: secondary,
      contactsCopied: links.rowCount ?? 0,
      propertiesCopied: 0,
      disabledPaymentMethods: 0,
      revokedBankAuthorizations: 0,
      pausedAutopayInstructions: 0,
    };
  });
}

export async function mergeClients(
  db: PoolClient,
  actor: Actor,
  input: ClientMergeInput,
): Promise<MergeResult> {
  const { tenantId } = actor;
  const { primaryClientId: primary, secondaryClientId: secondary } = input;
  validatePair(primary, secondary, input.expectedPrimaryRevision, input.expectedSecondaryRevision);
  const scope = await crmPermission(db, actor, 'clients', 'merge', true);
  await requireClientScope(db, actor, scope, primary, true);
  await requireClientScope(db, actor, scope, secondary, true);
  return crmMutation(db, actor, 'client.merged', input, 'client', primary, async () => {
    const { rows } = await db.query<{ id: string; merged_into: string | null; revision: string }>(
      `SELECT id,merged_into,revision FROM clients
      WHERE tenant_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
      [tenantId, [primary, secondary]],
    );
    if (
      rows.length !== 2 ||
      rows.some(
        (r) =>
          r.merged_into ||
          Number(r.revision) !==
            (r.id === primary ? input.expectedPrimaryRevision : input.expectedSecondaryRevision),
      )
    )
      throw conflict('A customer changed. Reload both records before merging.');
    const pending = await db.query(
      `SELECT id FROM payment_attempts WHERE tenant_id=$1 AND client_id=$2
      AND state IN ('created','requires_action','processing') LIMIT 1`,
      [tenantId, secondary],
    );
    if (pending.rowCount)
      throw conflict('Settle or cancel the secondary customer’s pending payment attempts before merging.');

    const contactMap: Record<string, string> = {},
      propertyMap: Record<string, string> = {};
    const contacts = await db.query<{ id: string }>(
      'SELECT id FROM contacts WHERE tenant_id=$1 AND client_id=$2 ORDER BY id',
      [tenantId, secondary],
    );
    for (const contact of contacts.rows) {
      const target = randomUUID();
      contactMap[contact.id] = target;
      await db.query(
        `INSERT INTO contacts(tenant_id,id,client_id,display_name,role_label,billing_contact,hub_access,communication_preferences)
        SELECT tenant_id,$3,$4,display_name,role_label,billing_contact,false,communication_preferences
        FROM contacts WHERE tenant_id=$1 AND id=$2`,
        [tenantId, contact.id, target, primary],
      );
      await db.query(
        `INSERT INTO contact_methods(tenant_id,contact_id,kind,label,normalized_value,is_primary,verified_at)
        SELECT tenant_id,$3,kind,label,normalized_value,is_primary,verified_at FROM contact_methods WHERE tenant_id=$1 AND contact_id=$2`,
        [tenantId, contact.id, target],
      );
    }
    const properties = await db.query<{ id: string }>(
      'SELECT id FROM properties WHERE tenant_id=$1 AND client_id=$2 AND merged_into IS NULL ORDER BY id',
      [tenantId, secondary],
    );
    for (const property of properties.rows) {
      const target = randomUUID();
      propertyMap[property.id] = target;
      await db.query(
        `INSERT INTO properties(tenant_id,id,client_id,label,address_line,city,region,postal_code,country_code,location,place_reference,pin_adjusted)
        SELECT tenant_id,$3,$4,label,address_line,city,region,postal_code,country_code,location,place_reference,pin_adjusted
        FROM properties WHERE tenant_id=$1 AND id=$2`,
        [tenantId, property.id, target, primary],
      );
      await db.query(
        `INSERT INTO property_tax_settings(tenant_id,property_id,tax_profile_id)
        SELECT tenant_id,$3,tax_profile_id FROM property_tax_settings WHERE tenant_id=$1 AND property_id=$2`,
        [tenantId, property.id, target],
      );
      await copyFields(db, tenantId, 'property', property.id, target);
    }
    await db.query(
      `INSERT INTO property_contacts(tenant_id,client_id,property_id,contact_id,billing_contact)
      SELECT tenant_id,$3,($4::jsonb->>property_id::text)::uuid,($5::jsonb->>contact_id::text)::uuid,billing_contact
      FROM property_contacts WHERE tenant_id=$1 AND client_id=$2 AND $4::jsonb ? property_id::text`,
      [tenantId, secondary, primary, JSON.stringify(propertyMap), JSON.stringify(contactMap)],
    );
    await copyFields(db, tenantId, 'client', secondary, primary);
    await db.query(
      `INSERT INTO client_tag_assignments(tenant_id,client_id,tag_id)
      SELECT tenant_id,$3,tag_id FROM client_tag_assignments WHERE tenant_id=$1 AND client_id=$2
      ON CONFLICT(tenant_id,client_id,tag_id) DO NOTHING`,
      [tenantId, secondary, primary],
    );
    // Work and messages keep their original customer key. The canonical family
    // view makes them available to the surviving customer's scoped history.
    const paused = await db.query(
      "UPDATE autopay_instructions SET state='paused' WHERE tenant_id=$1 AND client_id=$2 AND state IN ('active','requested')",
      [tenantId, secondary],
    );
    // The surviving client keeps its own wallet. Detach defaults on the
    // secondary wallet before disabling its methods under the normal wallet guard.
    await db.query('UPDATE wallet_customers SET default_method_id=NULL WHERE tenant_id=$1 AND client_id=$2 AND default_method_id IS NOT NULL',
      [tenantId, secondary]);
    const disabled = await db.query(
      'UPDATE payment_methods SET disabled_at=now() WHERE tenant_id=$1 AND client_id=$2 AND disabled_at IS NULL',
      [tenantId, secondary],
    );
    const revoked = await db.query(
      "UPDATE bank_authorizations SET verification_state='revoked' WHERE tenant_id=$1 AND client_id=$2 AND verification_state IN ('pending','verified')",
      [tenantId, secondary],
    );
    await db.query(
      'UPDATE contacts SET hub_access=false,revision=revision+1 WHERE tenant_id=$1 AND client_id=$2 AND hub_access',
      [tenantId, secondary],
    );
    await db.query(
      'UPDATE portal_sessions SET revoked_at=now() WHERE tenant_id=$1 AND client_id=$2 AND revoked_at IS NULL',
      [tenantId, secondary],
    );
    await db.query(
      'UPDATE portal_grants SET revoked_at=now() WHERE tenant_id=$1 AND client_id=$2 AND revoked_at IS NULL',
      [tenantId, secondary],
    );
    await db.query(
      'UPDATE clients SET merged_into=$3,archived_at=coalesce(archived_at,now()),revision=revision+1 WHERE tenant_id=$1 AND id=$2',
      [tenantId, secondary, primary],
    );
    const result = await db.query<{ revision: string }>(
      `UPDATE clients p SET revision=p.revision+1,
      converted_at=coalesce(p.converted_at,s.converted_at),lifecycle=CASE WHEN p.converted_at IS NOT NULL OR s.converted_at IS NOT NULL THEN 'client' ELSE 'lead' END,
      lead_source_id=coalesce(p.lead_source_id,s.lead_source_id),billing_address=coalesce(p.billing_address,s.billing_address)
      FROM clients s WHERE p.tenant_id=$1 AND p.id=$2 AND s.tenant_id=$1 AND s.id=$3 RETURNING p.revision`,
      [tenantId, primary, secondary],
    );
    const mergeId = randomUUID();
    await db.query(
      `INSERT INTO crm_merges(tenant_id,id,entity_kind,primary_client_id,secondary_client_id,actor_id,copy_map,external_cleanup)
      VALUES($1,$2,'client',$3,$4,$5,$6,$7)`,
      [
        tenantId,
        mergeId,
        primary,
        secondary,
        actor.memberId,
        JSON.stringify({ contacts: contactMap, properties: propertyMap }),
        JSON.stringify([
          'Reconcile any external customer mappings manually; secondary payment credentials remain retired.',
        ]),
      ],
    );
    await db.query(
      `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
      VALUES($1,'client.merged','client',$2,$3,$4,$5)`,
      [
        tenantId,
        primary,
        result.rows[0].revision,
        JSON.stringify({ sourceId: secondary, destinationId: primary, mergeId }),
        input.requestId,
      ],
    );
    return {
      mergeId,
      primaryId: primary,
      secondaryId: secondary,
      contactsCopied: contacts.rows.length,
      propertiesCopied: properties.rows.length,
      disabledPaymentMethods: disabled.rowCount ?? 0,
      revokedBankAuthorizations: revoked.rowCount ?? 0,
      pausedAutopayInstructions: paused.rowCount ?? 0,
    };
  });
}

export interface HistoryRow {
  id: string;
  kind: string;
  label: string;
  state: string;
  occurredAt: string | null;
  sourceClientId: string;
}
export interface HistoryInput {
  clientId: string;
  limit?: number | null;
  offset?: number | null;
}
export async function clientTimeline(
  db: PoolClient,
  actor: Actor,
  input: HistoryInput,
  communications = false,
  invoiceLinks = false,
): Promise<HistoryRow[]> {
  const scope = await crmPermission(db, actor, 'clients', 'read');
  await requireClientScope(db, actor, scope, input.clientId);
  const limit = input.limit ?? 50,
    offset = input.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0)
    throw new CrmError('INVALID_INPUT', 'Use a positive history page size up to 100.');
  // A client summary must never expand a narrower object-level grant into an
  // account-wide work/financial history. Assigned technicians can read their
  // actual assigned visits through their normal work and schedule surfaces.
  const kinds: string[] = [];
  if (communications) kinds.push('message');
  {
    const callKinds=[['call','voip'],['receptionist_call','voip']];
    for (const [kind, resource] of communications ? callKinds : [
      ...callKinds,
      ['request', 'requests'],
      ['quote', 'quotes'],
      ['job', 'jobs'],
      ['visit', 'visits'],
      ['invoice', 'invoices'],
      ['payment', 'payments'],
    ]) {
      try {
        if ((await crmPermission(db, actor, resource, 'read')) === 'all') kinds.push(kind);
      } catch (e) {
        if (!(e instanceof CrmError && e.code === 'FORBIDDEN')) throw e;
      }
    }
  }
  return (
    await db.query<HistoryRow>(
      `SELECT h.id,h.kind,h.label,h.state,h.occurred_at::text AS "occurredAt",h.client_id AS "sourceClientId",
      CASE h.kind WHEN 'visit' THEN (SELECT '/jobs/'||v.job_id||'/visits#'||h.id FROM visits v WHERE (v.tenant_id,v.id)=(h.tenant_id,h.id))
        WHEN 'message' THEN (SELECT '/messages?thread='||m.thread_id||'&message='||h.id FROM communication_messages m WHERE (m.tenant_id,m.id)=(h.tenant_id,h.id))
        WHEN 'payment' THEN (SELECT '/billing/payments/'||h.id||'?invoice='||a.invoice_id FROM payment_allocations a
          WHERE $6 AND (a.tenant_id,a.payment_id)=(h.tenant_id,h.id) ORDER BY a.invoice_id LIMIT 1)
        WHEN 'invoice' THEN '/billing?invoice='||h.id WHEN 'call' THEN '/communications/phone?call='||h.id
        WHEN 'receptionist_call' THEN '/receptionist/activity/'||h.id
        ELSE CASE WHEN h.kind IN ('request','quote','job') THEN '/'||h.kind||'s/'||h.id END END AS href
    FROM crm_history_rows h JOIN crm_client_families f ON (f.tenant_id,f.client_id)=(h.tenant_id,h.client_id)
    WHERE h.tenant_id=$1 AND f.canonical_id=$2 AND h.kind=ANY($3::text[])
    ORDER BY h.occurred_at DESC NULLS LAST,h.kind,h.id LIMIT $4 OFFSET $5`,
      [actor.tenantId, input.clientId, kinds, limit, offset, invoiceLinks],
    )
  ).rows;
}

/** Account-wide balances cannot be inferred from a narrower selection of visible work. */
export async function clientFinancialContext(db: PoolClient, actor: Actor, input: HistoryInput) {
  await requireClientScope(db, actor, await crmPermission(db, actor, 'clients', 'read'), input.clientId);
  async function seesAll(resource: string) {
    try { return (await crmPermission(db, actor, resource, 'read')) === 'all'; }
    catch (error) {
      if (error instanceof CrmError && error.code === 'FORBIDDEN') return false;
      throw error;
    }
  }
  const values = [actor.tenantId,input.clientId];
  const balances = await seesAll('invoices') && await seesAll('pricing') ? (await db.query(
    `SELECT e.currency,sum(l.debit_minor-l.credit_minor)::text AS "balanceMinor"
     FROM crm_client_families f JOIN journal_lines l ON (l.tenant_id,l.client_id)=(f.tenant_id,f.client_id)
     JOIN journal_entries e ON (e.tenant_id,e.id)=(l.tenant_id,l.entry_id)
     JOIN chart_accounts a ON (a.tenant_id,a.id)=(l.tenant_id,l.account_id)
     WHERE f.tenant_id=$1 AND f.canonical_id=$2 AND e.posted AND a.control_role IN ('accounts_receivable','client_credit_liability')
     GROUP BY e.currency ORDER BY e.currency`, values)).rows : null;
  const methods = await seesAll('payments') ? (await db.query(
    `SELECT m.type,m.brand,m.last_four AS "lastFour",coalesce(w.default_method_id=m.id,false) AS "isDefault"
     FROM payment_methods m LEFT JOIN wallet_customers w ON(w.tenant_id,w.client_id,w.gateway_id)=(m.tenant_id,m.client_id,m.gateway_id)
     WHERE m.tenant_id=$1 AND m.client_id=$2 AND m.disabled_at IS NULL ORDER BY "isDefault" DESC,m.id`,values)).rows : null;
  return { balances, methods };
}
