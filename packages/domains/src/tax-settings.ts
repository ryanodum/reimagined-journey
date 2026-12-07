import type { PoolClient } from 'pg';
import type { Target } from '../../policy/src/index.ts';
import { grantedScope } from '../../policy/src/facts.ts';
import { priceInvoice } from './financial-invoices.ts';
import { financialPermission, financialInvoiceTarget } from './financial-staff.ts';
import { clientPolicyTarget } from './crm.ts';
import { jobTarget, checkVersion, bump, permit, priceAccess, type JobContext } from './jobs-access.ts';
import { staffQuoteContext, requireFeature } from './quotes-access.ts';
import {
  access,
  bad,
  command,
  conflict,
  day,
  deny,
  id,
  lost,
  note,
  tenantTarget,
} from './workforce-access.ts';

const feature = 'GAP-006';
function canChange(c: JobContext, target: Target) {
  if (!grantedScope(c.policy.grants, 'pricing', 'read')) deny();
  access(c, feature, target, 'write', undefined, {
    transition: { current: target.id, expected: target.id, permitted: true },
  });
}
function canConfigure(c: JobContext) {
  if (
    !['owner', 'admin'].includes(c.policy.principal.role ?? '') ||
    !grantedScope(c.policy.grants, 'settings', 'configure')
  )
    deny();
  canChange(c, tenantTarget(c));
}
function text(value: string, max: number) {
  const v = note(value, max);
  if (!v) return bad('A name and jurisdiction are required.');
  return v;
}
export async function taxCatalog(db: PoolClient, c: JobContext) {
  if (!grantedScope(c.policy.grants, 'pricing', 'read')) deny();
  const t = c.actor.tenantId;
  const profiles = (
    await db.query(
      `SELECT p.id,p.name,p.region,p.is_default AS "isDefault",p.discount_order AS "discountOrder",
    fsm.tax_rates_on(p.tenant_id,p.id,(now() AT TIME ZONE t.timezone)::date) AS rates
    FROM tax_profiles p JOIN tenants t ON t.id=p.tenant_id WHERE p.tenant_id=$1 AND p.retired_at IS NULL ORDER BY p.name,p.id`,
      [t],
    )
  ).rows;
  const rates = (
    await db.query(
      `SELECT r.id,r.name,r.jurisdiction,(r.rate*100)::text AS percent,r.effective_on::text AS "effectiveOn",r.retired_on::text AS "retiredOn",r.superseded_by_rate_id AS "successorId",
      coalesce(r.retired_on <= (now() AT TIME ZONE t.timezone)::date,false) AS retired
    FROM tax_rates r JOIN tenants t ON t.id=r.tenant_id WHERE r.tenant_id=$1
    ORDER BY r.name,r.effective_on,r.id`,
      [t],
    )
  ).rows;
  return { profiles, rates: rates.filter(r=>!r.retired), rateHistory:rates };
}
interface Group {
  commandId: string;
  name: string;
  region: string;
  rateIds: string[];
  discountOrder: string;
}
async function insertGroup(db: PoolClient, t: string, i: Omit<Group, 'commandId'>) {
  const name = text(i.name, 120),
    region = text(i.region, 80),
    ids = i.rateIds.map(id);
  if (
    !ids.length ||
    ids.length > 50 ||
    new Set(ids).size !== ids.length ||
    !['exempt_first', 'proportional'].includes(i.discountOrder)
  )
    return bad('Choose distinct tax components and a supported discount order.');
  const known = await db.query(
     `SELECT r.id FROM tax_rates r JOIN tenants t ON t.id=r.tenant_id WHERE r.tenant_id=$1 AND r.id=ANY($2::uuid[])
    AND (r.retired_on IS NULL OR r.retired_on>(now() AT TIME ZONE t.timezone)::date)`,
    [t, ids],
  );
  if (known.rowCount !== ids.length) return lost('A tax component is unavailable.');
  const {
    rows: [profile],
  } = await db.query(
    `INSERT INTO tax_profiles(tenant_id,name,region,discount_order,is_default)
    VALUES($1,$2,$3,$4,NOT EXISTS(SELECT FROM tax_profiles WHERE tenant_id=$1 AND is_default AND retired_at IS NULL)) RETURNING id,name,is_default AS "isDefault"`,
    [t, name, region, i.discountOrder],
  );
  await db.query(
     `WITH RECURSIVE versions(id,successor) AS (
       SELECT id,superseded_by_rate_id FROM tax_rates WHERE tenant_id=$1 AND id=ANY($3::uuid[])
       UNION SELECT r.id,r.superseded_by_rate_id FROM versions v JOIN tax_rates r
         ON r.tenant_id=$1 AND (r.id=v.successor OR r.superseded_by_rate_id=v.id))
     INSERT INTO tax_components(tenant_id,tax_profile_id,tax_rate_id) SELECT $1,$2,id FROM versions`,
    [t, profile.id, ids],
  );
  return profile;
}
function validatePercent(percent: string) {
  if (!/^(?:0|[1-9][0-9]{0,2})(?:\.\d{1,5})?$/.test(percent) || Number(percent) > 100)
    return bad('Enter a tax percentage from 0 to 100 with up to five decimal places.');
}
export async function createTaxRate(
  db: PoolClient,
  c: JobContext,
  i: { commandId: string; name: string; jurisdiction: string; percent: string; effectiveOn: string },
) {
  canConfigure(c);
  validatePercent(i.percent);
  const name = text(i.name, 120),
    region = text(i.jurisdiction, 80);
  return command(db, c, 'tax.rate', i, async () => {
    const {
      rows: [rate],
    } = await db.query(
      'INSERT INTO tax_rates(tenant_id,name,jurisdiction,rate,effective_on) VALUES($1,$2,$3,$4::numeric/100,$5) RETURNING id',
      [c.actor.tenantId, name, region, i.percent, day(i.effectiveOn)],
    );
    const profile = await insertGroup(db, c.actor.tenantId, {
      name,
      region,
      rateIds: [rate.id],
      discountOrder: 'exempt_first',
    });
    return { rateId: rate.id, profileId: profile.id };
  });
}
type RateChange = {commandId:string; rateId:string; effectiveOn:string};
async function endRate(db:PoolClient,t:string,i:RateChange) {
  const row = (await db.query(
    'UPDATE tax_rates SET retired_on=$3 WHERE tenant_id=$1 AND id=$2 AND retired_on IS NULL AND effective_on<=$3 RETURNING name,jurisdiction',
    [t,id(i.rateId),day(i.effectiveOn)])).rows[0];
  if (!row) return conflict('Choose a current tax rate and an effective date on or after its start date.');
  return row;
}
export async function retireTaxRate(db:PoolClient,c:JobContext,i:RateChange) {
  canConfigure(c);
  return command(db,c,'tax.retire',i,async()=>{
    await endRate(db,c.actor.tenantId,i);
    return {rateId:i.rateId,retiredOn:i.effectiveOn};
  });
}
export async function replaceTaxRate(db:PoolClient,c:JobContext,i:RateChange & {percent:string;name?:string;jurisdiction?:string}) {
  canConfigure(c);
  validatePercent(i.percent);
  return command(db,c,'tax.replace',i,async()=>{
    const t = c.actor.tenantId, old = await endRate(db,t,i);
    const next = (await db.query(
      'INSERT INTO tax_rates(tenant_id,name,jurisdiction,rate,effective_on) VALUES($1,$2,$3,$4::numeric/100,$5) RETURNING id',
      [t,text(i.name ?? old.name,120),text(i.jurisdiction ?? old.jurisdiction,80),i.percent,i.effectiveOn])).rows[0];
    await db.query('UPDATE tax_rates SET superseded_by_rate_id=$3 WHERE tenant_id=$1 AND id=$2',[t,i.rateId,next.id]);
    await db.query(
      'INSERT INTO tax_components(tenant_id,tax_profile_id,tax_rate_id) SELECT tenant_id,tax_profile_id,$3 FROM tax_components WHERE tenant_id=$1 AND tax_rate_id=$2',
      [t,i.rateId,next.id]);
    return {rateId:next.id,previousRateId:i.rateId,effectiveOn:i.effectiveOn};
  });
}
export async function createTaxGroup(db: PoolClient, c: JobContext, i: Group) {
  canConfigure(c);
  return command(db, c, 'tax.group', i, () => insertGroup(db, c.actor.tenantId, i));
}
export async function setDefaultTax(
  db: PoolClient,
  c: JobContext,
  i: { commandId: string; profileId: string },
) {
  canConfigure(c);
  return command(db, c, 'tax.default', i, async () => {
    const t = c.actor.tenantId,
      p = id(i.profileId);
    if (
      !(
        await db.query('SELECT FROM tax_profiles WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL', [t, p])
      ).rowCount
    )
      return lost('Tax profile unavailable.');
    await db.query('UPDATE tax_profiles SET is_default=false WHERE tenant_id=$1 AND is_default AND id<>$2', [
      t,
      p,
    ]);
    await db.query('UPDATE tax_profiles SET is_default=true WHERE tenant_id=$1 AND id=$2', [t, p]);
    return { profileId: p };
  });
}
interface Choice {
  commandId: string;
  kind: 'property' | 'quote' | 'job' | 'invoice';
  recordId: string;
  profileId: string;
  expectedVersion?: number;
}
export async function setDocumentTaxes(db: PoolClient, c: JobContext, i: Choice) {
  const t = c.actor.tenantId,
    record = id(i.recordId),
    profile = id(i.profileId);
  return command(db, c, 'tax.document', i, async () => {
    const choice = (
      await db.query(
        `SELECT p.discount_order,fsm.tax_rates_on(p.tenant_id,p.id,(now() AT TIME ZONE t.timezone)::date) AS rates
      FROM tax_profiles p JOIN tenants t ON t.id=p.tenant_id WHERE p.tenant_id=$1 AND p.id=$2 AND p.retired_at IS NULL`,
        [t, profile],
      )
    ).rows[0];
    if (!choice) return lost('Tax profile unavailable.');
    if (i.kind === 'property') {
      const prop = (
        await db.query('SELECT client_id FROM properties WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
          t,
          record,
        ])
      ).rows[0];
      if (!prop) return lost('Property unavailable.');
      const target = { ...(await clientPolicyTarget(db, c.actor, prop.client_id)), tenantId: t, id: record };
      canChange(c, target);
      access(c, 'OPS008', target, 'read', 'editPropertyAddressLookup');
      await db.query(
        `INSERT INTO property_tax_settings(tenant_id,property_id,tax_profile_id) VALUES($1,$2,$3)
        ON CONFLICT(tenant_id,property_id) DO UPDATE SET tax_profile_id=EXCLUDED.tax_profile_id`,
        [t, record, profile],
      );
    } else if (i.kind === 'invoice') {
      const target = await financialInvoiceTarget(db, c, record);
      financialPermission(c, 'FIN-037', target, false);
      canChange(c, target);
      await repriceDraftInvoice(db, t, record, profile, i.expectedVersion ?? -1);
    } else {
      if (i.kind === 'quote') {
        const auth = await staffQuoteContext(db, c, record, true);
        requireFeature(auth, 'FIN-002');
        canChange(c, auth.target);
      } else if (i.kind === 'job') {
        const target = await jobTarget(db, t, record);
        permit(c, target, 'OPS060');
        canChange(c, target);
        if (!priceAccess(c, target).price) deny();
        await checkVersion(db, t, {
          jobId: record,
          expectedVersion: i.expectedVersion ?? -1,
          requestId: i.commandId,
        });
        await bump(db, t, record);
      } else return bad('Choose a property, quote or job.');
      await db.query(
        `UPDATE document_tax_overrides SET tax_profile_id=$3,effective_rates=$4,discount_order=$5,explicit_choice=true
        WHERE tenant_id=$1 AND ${i.kind === 'quote' ? 'quote_id' : 'job_id'}=$2`,
        [t, record, profile, JSON.stringify(choice.rates), choice.discount_order],
      );
      if (i.kind === 'quote') {
        const res = await db.query(
          "UPDATE quotes SET revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND revision=$3 AND status IN ('draft','changes_requested')",
          [t, record, i.expectedVersion],
        );
        if (!res.rowCount) return conflict('Only the current editable quote revision can change tax.');
      }
    }
    return { kind: i.kind, recordId: record, profileId: profile };
  });
}

export async function invoiceTaxDetail(db: PoolClient, c: JobContext, invoiceId: string) {
  const target = await financialInvoiceTarget(db, c, invoiceId);
  financialPermission(c, 'FIN-037', target, false);
  if (!grantedScope(c.policy.grants, 'pricing', 'read')) deny();
  const t = c.actor.tenantId;
  const invoice = (
    await db.query(
      `SELECT i.number,i.currency,i.state,i.revision,i.tax_minor::text AS "taxMinor",p.name AS profile
    FROM invoices i LEFT JOIN tax_profiles p ON(p.tenant_id,p.id)=(i.tenant_id,i.tax_profile_id)
    WHERE i.tenant_id=$1 AND i.id=$2`,
      [t, invoiceId],
    )
  ).rows[0];
  const lines = (
    await db.query(
      `SELECT l.description,x.label,(x.rate_snapshot*100)::text AS percent,
    x.tax_base_minor::text AS "baseMinor",x.tax_minor::text AS "taxMinor"
    FROM invoice_tax_lines x JOIN invoice_lines l ON(l.tenant_id,l.id)=(x.tenant_id,x.invoice_line_id)
    WHERE x.tenant_id=$1 AND x.invoice_id=$2 ORDER BY l.sequence,x.label,x.id`,
      [t, invoiceId],
    )
  ).rows;
  return { ...invoice, lines };
}

async function repriceDraftInvoice(
  db: PoolClient,
  t: string,
  invoiceId: string,
  profile: string,
  revision: number,
) {
  const invoice = (
    await db.query(
      `SELECT client_id,property_id,currency,issued_on::text,due_on::text,state,
    issue_entry_id,progress_stage_id,revision FROM invoices WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
      [t, invoiceId],
    )
  ).rows[0];
  if (
    !invoice ||
    invoice.revision !== revision ||
    invoice.state !== 'draft' ||
    invoice.issue_entry_id ||
    invoice.progress_stage_id
  )
    return conflict(
      'Only the current draft can change its tax profile. Posted invoices and progress stages retain their tax.',
    );
  const lines = (
    await db.query(
      `SELECT l.id,l.description,l.quantity::text,l.unit_price_minor::text AS "unitPriceMinor",l.taxable,l.fixed_tax_bps,
    coalesce(sum(d.applied_minor) FILTER(WHERE d.description='Line discount'),0)::text AS "discountMinor",
    max(d.basis_points) FILTER(WHERE d.description='Line discount') AS "lineBps",
    max(d.basis_points) FILTER(WHERE d.description='Invoice discount allocation') AS "globalBps",
    coalesce(sum(d.applied_minor) FILTER(WHERE d.description='Invoice discount allocation'),0)::text AS "globalDiscount"
    FROM invoice_lines l LEFT JOIN invoice_discounts d ON(d.tenant_id,d.invoice_line_id)=(l.tenant_id,l.id)
    WHERE l.tenant_id=$1 AND l.invoice_id=$2 GROUP BY l.tenant_id,l.id ORDER BY l.sequence`,
      [t, invoiceId],
    )
  ).rows;
  const globalBps: number | undefined = lines.find((line) => line.globalBps != null)?.globalBps;
  const priced = await priceInvoice(db, {
    tenantId: t,
    clientId: invoice.client_id,
    propertyId: invoice.property_id,
    sourceKey: invoiceId,
    issuedOn: invoice.issued_on,
    dueOn: invoice.due_on,
    currency: invoice.currency,
    taxProfileId: profile,
    discountBps: globalBps,
    discountMinor: globalBps === undefined ? lines.reduce((total, l) => total + BigInt(l.globalDiscount), 0n).toString() : undefined,
    lines: lines.map((l) => ({
      description: l.description,
      quantity: l.quantity,
      unitPriceMinor: l.unitPriceMinor,
      taxable: l.taxable,
      taxRateBps: l.fixed_tax_bps,
      discountBps: l.lineBps ?? undefined,
      discountMinor: l.lineBps == null ? l.discountMinor : undefined,
    })),
  });
  await db.query('DELETE FROM invoice_tax_lines WHERE tenant_id=$1 AND invoice_id=$2', [t, invoiceId]);
  await db.query(
    "DELETE FROM invoice_discounts WHERE tenant_id=$1 AND invoice_id=$2 AND description='Invoice discount allocation'",
    [t, invoiceId],
  );
  for (const [index, line] of priced.lines.entries()) {
    const key = lines[index].id,
      base = (line.base - line.global).toString();
    await db.query('UPDATE invoice_lines SET net_minor=$3 WHERE tenant_id=$1 AND id=$2', [t, key, base]);
    if (line.global > 0n)
      await db.query(
        `INSERT INTO invoice_discounts(tenant_id,invoice_id,invoice_line_id,description,fixed_minor,basis_points,applied_minor)
      VALUES($1,$2,$3,'Invoice discount allocation',$4,$5,$6)`,
        [t, invoiceId, key, globalBps === undefined ? line.global.toString() : null, globalBps ?? null, line.global.toString()],
      );
    for (const x of line.taxes)
      await db.query(
        `INSERT INTO invoice_tax_lines(tenant_id,invoice_id,invoice_line_id,rate_id,label,rate_snapshot,tax_base_minor,tax_minor)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [t, invoiceId, key, x.rate.id, x.rate.name, x.rate.rate, base, x.amount.toString()],
      );
  }
  await db.query('UPDATE invoice_sources SET tax_fingerprint=$3 WHERE tenant_id=$1 AND invoice_id=$2', [
    t,
    invoiceId,
    priced.fingerprint,
  ]);
  await db.query(
    'UPDATE invoices SET tax_profile_id=$3,tax_minor=$4,discount_order=$5,revision=revision+1 WHERE tenant_id=$1 AND id=$2',
    [t, invoiceId, profile, priced.tax.toString(), priced.order],
  );
}
