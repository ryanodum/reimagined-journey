import type { PoolClient } from 'pg';
import { authorize, grantedScope } from '../../policy/src/index.ts';
import { setCustomFieldValue, recordCustomFields } from './custom-fields.ts';
import {
  fieldParent,
  fieldDecision,
  tenantDecision,
  fieldCommand,
  uuid,
  label,
  fail,
  type FieldRecordContext
} from './field-records-access.ts';

type Product = {
  id?: string;
  name: string;
  registrationNumber: string;
  ingredient: string;
  concentration: string;
  unit: string;
};
type License = {
  id?: string;
  memberId?: string;
  holder: string;
  number: string;
  jurisdiction: string;
  expiresOn: string;
};
type Mixture = {
  id?: string;
  name: string;
  volume: string;
  unit: string;
  ingredients: { productId: string; quantity: string; unit: string }[];
};
function amount(value: string, scale = 4, positive = true) {
  if (
    typeof value !== 'string' ||
    !new RegExp('^\\d{1,10}(?:\\.\\d{1,' + scale + '})?$').test(value) ||
    (positive && Number(value) <= 0)
  )
    fail('INVALID_INPUT', 'Enter a valid measured quantity.');
  return value;
}
function date(value: string) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    fail('INVALID_INPUT', 'Choose a valid calendar date.');
  return value;
}
export async function chemicalCatalog(db: PoolClient, ctx: FieldRecordContext) {
  tenantDecision(ctx, 'OPS078', 'read', 'chemicalCatalog');
  return catalog(db, ctx.actor.tenantId);
}
async function catalog(db: PoolClient, t: string) {
  const products = (
    await db.query(
      'SELECT id,name,registration_number AS "registrationNumber",active_ingredient ingredient,concentration::text,concentration_unit unit FROM chemical_products WHERE tenant_id=$1 ORDER BY name,id',
      [t]
    )
  ).rows;
  const licenses = (
    await db.query(
      'SELECT id,member_id AS "memberId",holder_name holder,license_no AS number,jurisdiction,expires_on::text AS "expiresOn" FROM applicator_licenses WHERE tenant_id=$1 ORDER BY holder,id',
      [t]
    )
  ).rows;
  const mixtures = (
    await db.query(
      `SELECT m.id,m.name,m.total_volume::text volume,m.volume_unit unit,coalesce(jsonb_agg(jsonb_build_object('productId',p.id,'name',p.name,'registrationNumber',p.registration_number,'ingredient',p.active_ingredient,'concentration',p.concentration::text,'concentrationUnit',p.concentration_unit,'quantity',i.quantity::text,'unit',i.unit) ORDER BY p.name,p.id) FILTER(WHERE p.id IS NOT NULL),'[]') ingredients
 FROM chemical_mixtures m LEFT JOIN mixture_ingredients i ON(i.tenant_id,i.mixture_id)=(m.tenant_id,m.id) LEFT JOIN chemical_products p ON(p.tenant_id,p.id)=(i.tenant_id,i.product_id) WHERE m.tenant_id=$1 GROUP BY m.tenant_id,m.id ORDER BY m.name,m.id`,
      [t]
    )
  ).rows;
  return { products, licenses, mixtures };
}
export async function saveChemicalProduct(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: Product & { commandId: string }
) {
  tenantDecision(ctx, 'OPS078', 'write');
  return fieldCommand(db, ctx, input.commandId, 'chemical.product', input, async () => {
    const v = [
      ctx.actor.tenantId,
      label(input.name),
      label(input.registrationNumber),
      label(input.ingredient),
      amount(input.concentration, 5),
      label(input.unit, 80)
    ];
    const r = input.id
      ? await db.query(
          'UPDATE chemical_products SET name=$2,registration_number=$3,active_ingredient=$4,concentration=$5,concentration_unit=$6 WHERE tenant_id=$1 AND id=$7 RETURNING id',
          [...v, uuid(input.id)]
        )
      : await db.query(
          'INSERT INTO chemical_products(tenant_id,name,registration_number,active_ingredient,concentration,concentration_unit) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
          v
        );
    if (!r.rowCount) fail('NOT_FOUND', 'Product unavailable.');
    return r.rows[0] as { id: string };
  });
}
export async function saveApplicatorLicense(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: License & { commandId: string }
) {
  tenantDecision(ctx, 'OPS078', 'write');
  return fieldCommand(db, ctx, input.commandId, 'chemical.license', input, async () => {
    const v = [
      ctx.actor.tenantId,
      input.memberId ? uuid(input.memberId) : null,
      label(input.holder),
      label(input.number),
      label(input.jurisdiction),
      date(input.expiresOn)
    ];
    const r = input.id
      ? await db.query(
          'UPDATE applicator_licenses SET member_id=$2,holder_name=$3,license_no=$4,jurisdiction=$5,expires_on=$6 WHERE tenant_id=$1 AND id=$7 RETURNING id',
          [...v, uuid(input.id)]
        )
      : await db.query(
          'INSERT INTO applicator_licenses(tenant_id,member_id,holder_name,license_no,jurisdiction,expires_on) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
          v
        );
    if (!r.rowCount) fail('NOT_FOUND', 'License unavailable.');
    return r.rows[0] as { id: string };
  });
}
export async function saveChemicalMixture(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: Mixture & { commandId: string }
) {
  tenantDecision(ctx, 'OPS078', 'write');
  if (
    !Array.isArray(input.ingredients) ||
    !input.ingredients.length ||
    input.ingredients.length > 200 ||
    new Set(input.ingredients.map((i) => uuid(i.productId))).size !== input.ingredients.length
  )
    fail('INVALID_INPUT', 'Choose distinct registered products for the mixture.');
  return fieldCommand(db, ctx, input.commandId, 'chemical.mixture', input, async () => {
    const t = ctx.actor.tenantId,
      v = [t, label(input.name), amount(input.volume), label(input.unit, 80)];
    const r = input.id
      ? await db.query(
          'UPDATE chemical_mixtures SET name=$2,total_volume=$3,volume_unit=$4 WHERE tenant_id=$1 AND id=$5 RETURNING id',
          [...v, uuid(input.id)]
        )
      : await db.query(
          'INSERT INTO chemical_mixtures(tenant_id,name,total_volume,volume_unit) VALUES($1,$2,$3,$4) RETURNING id',
          v
        );
    if (!r.rowCount) fail('NOT_FOUND', 'Mixture unavailable.');
    const { id } = r.rows[0] as { id: string };
    await db.query('DELETE FROM mixture_ingredients WHERE tenant_id=$1 AND mixture_id=$2', [t, id]);
    for (const ing of input.ingredients)
      await db.query(
        'INSERT INTO mixture_ingredients(tenant_id,mixture_id,product_id,quantity,unit) VALUES($1,$2,$3,$4,$5)',
        [t, id, uuid(ing.productId), amount(ing.quantity), label(ing.unit, 80)]
      );
    return { id };
  });
}
export async function treatmentChoices(db: PoolClient, ctx: FieldRecordContext, jobId: string) {
  const b = await fieldParent(db, ctx, { kind: 'job', id: jobId });
  fieldDecision(b, 'OPS079', 'read', 'treatmentChoices');
  const c = await catalog(db, ctx.actor.tenantId);
  const members = (
    await db.query(
      `SELECT id,display_name name FROM members WHERE tenant_id=$1 AND state='active' AND (id=$2 OR $3 OR id=ANY($4::uuid[])) ORDER BY name,id`,
      [
        ctx.actor.tenantId,
        ctx.actor.memberId,
        ['owner', 'admin', 'manager'].includes(ctx.policy.principal.role ?? ''),
        b.target.memberIds ?? []
      ]
    )
  ).rows;
  return {
    mixtures: c.mixtures.map((m) => ({ id: m.id, name: m.name })),
    licenses: c.licenses.filter((l) => !l.memberId || members.some((m) => m.id === l.memberId)),
    members
  };
}
export async function logChemicalApplication(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: {
    commandId: string;
    jobId: string;
    applicatorId: string;
    licenseId: string;
    mixtureId: string;
    appliedAt: string;
    quantity: string;
    unit: string;
    weather: string;
    method: string;
    details: string;
  }
) {
  const b = await fieldParent(db, ctx, { kind: 'job', id: input.jobId });
  fieldDecision(b, 'OPS079');
  if (
    typeof input.appliedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(input.appliedAt) ||
    !Number.isFinite(Date.parse(input.appliedAt))
  )
    fail('INVALID_INPUT', 'Use a treatment time with a timezone.');
  if (
    input.applicatorId !== ctx.actor.memberId &&
    !['owner', 'admin', 'manager'].includes(ctx.policy.principal.role ?? '') &&
    !b.target.memberIds?.includes(input.applicatorId)
  )
    fail('FORBIDDEN', 'Choose an assigned applicator.');
  return fieldCommand(db, ctx, input.commandId, 'chemical.apply', input, async () => {
    const t = ctx.actor.tenantId,
      c = await catalog(db, t),
      mix = c.mixtures.find((m) => m.id === uuid(input.mixtureId)),
      license = c.licenses.find((l) => l.id === uuid(input.licenseId));
    const row = (
      await db.query(
        `SELECT member.display_name applicator,concat_ws(', ',p.address_line,p.city,p.region,p.postal_code,p.country_code) address,($4::timestamptz AT TIME ZONE t.timezone)::date::text AS local_day FROM members member JOIN tenants t ON t.id=member.tenant_id JOIN properties p ON p.tenant_id=t.id AND p.id=$3 WHERE member.tenant_id=$1 AND member.id=$2 AND member.state='active'`,
        [t, uuid(input.applicatorId), b.propertyId, input.appliedAt]
      )
    ).rows[0];
    if (
      !row ||
      !mix ||
      !license ||
      (license.memberId && license.memberId !== input.applicatorId) ||
      license.expiresOn < row.local_day
    )
      fail('INVALID_INPUT', 'Choose an active applicator, valid license and mixture.');
    return (
      await db.query(
        `INSERT INTO chemical_applications(tenant_id,job_id,property_id,applicator_id,license_id,mixture_id,applied_at,address_snapshot,treatment_snapshot,product_snapshot,quantity,unit,weather,method)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [
          t,
          input.jobId,
          b.propertyId,
          input.applicatorId,
          license.id,
          mix.id,
          input.appliedAt,
          row.address,
          { applicator: row.applicator, license, details: label(input.details, 8000) },
          mix,
          amount(input.quantity),
          label(input.unit, 80),
          label(input.weather),
          label(input.method)
        ]
      )
    ).rows[0] as { id: string };
  });
}
export async function chemicalReport(
  db: PoolClient,
  ctx: FieldRecordContext,
  filter: {
    from?: string;
    through?: string;
    jobId?: string;
    id?: string;
    sort?: 'newest' | 'oldest' | 'address';
    limit?: number;
    offset?: number;
  }
) {
  const tenant = ctx.actor.tenantId,
    report = authorize(ctx.policy, {
      featureId: 'OPS080',
      surface: 'api',
      operation: 'read',
      target: { id: tenant, tenantId: tenant, collection: true }
    });
  if (!report.allowed) fail('FORBIDDEN', 'Chemical reporting unavailable.');
  const jobScope = grantedScope(ctx.policy.grants, 'jobs', 'read');
  if (!jobScope) fail('FORBIDDEN', 'Job records are unavailable.');
  const visible = (param: number) =>
    `(${'$' + param}='all' OR auth.owner_id=$8 OR (${'$' + param} IN('assigned','crew') AND $8=ANY(auth.member_ids)) OR (${'$' + param}='crew' AND auth.crew_ids && ARRAY(SELECT cc.crew_id FROM fsm.current_crew_memberships cc WHERE cc.tenant_id=$1 AND cc.member_id=$8)))`;

  const order = {
    oldest: 'a.applied_at ASC',
    newest: 'a.applied_at DESC',
    address: 'a.address_snapshot ASC,a.applied_at DESC'
  }[filter.sort ?? 'newest'];
  if (!order) fail('INVALID_INPUT', 'Choose a valid sort order.');
  const limit = filter.limit ?? 100,
    offset = filter.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 || !Number.isSafeInteger(offset) || offset < 0)
    fail('INVALID_INPUT', 'Invalid report page.');
  const rows = (
    await db.query(
      `SELECT a.id,a.job_id AS "jobId",j.job_number::text AS "jobNumber",j.client_id AS "clientId",to_char(a.applied_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "appliedAt",a.address_snapshot address,a.treatment_snapshot treatment,a.product_snapshot mixture,a.quantity::text,a.unit,a.weather,a.method FROM chemical_applications a JOIN jobs j ON(j.tenant_id,j.id)=(a.tenant_id,a.job_id) JOIN tenants t ON t.id=a.tenant_id JOIN fsm.job_access auth ON(auth.tenant_id,auth.id)=(j.tenant_id,j.id) WHERE a.tenant_id=$1 AND ${visible(9)} AND ${visible(10)} AND ($2::date IS NULL OR a.applied_at >= ($2::date::timestamp AT TIME ZONE t.timezone)) AND ($3::date IS NULL OR a.applied_at<(($3::date+1)::timestamp AT TIME ZONE t.timezone)) AND ($4::uuid IS NULL OR a.job_id=$4) AND ($5::uuid IS NULL OR a.id=$5) ORDER BY ${order},a.id LIMIT $6 OFFSET $7`,
      [
        ctx.actor.tenantId,
        filter.from ? date(filter.from) : null,
        filter.through ? date(filter.through) : null,
        filter.jobId ? uuid(filter.jobId) : null,
        filter.id ? uuid(filter.id) : null,
        limit,
        offset,
        ctx.actor.memberId,
        jobScope,
        report.scope
      ]
    )
  ).rows;
  const visibleRows = [];
  for (const r of rows) {
    try {
      const b = await fieldParent(db, ctx, { kind: 'job', id: r.jobId });
      fieldDecision(b, 'OPS080', 'read');
      visibleRows.push(r);
    } catch (e) {
      if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
    }
  }
  return visibleRows;
}
export async function propertyMeasurementFields(db: PoolClient, ctx: FieldRecordContext, propertyId: string) {
  const key = { entityKind: 'property' as const, entityId: uuid(propertyId) };
  const fields = (await recordCustomFields(db, ctx, key)).filter(
    (d) => !d.inherited && ['numeric', 'area'].includes(d.fieldType)
  );
  const p = (
    await db.query(
      "SELECT concat_ws(', ',address_line,city,region,country_code) address FROM properties WHERE tenant_id=$1 AND id=$2",
      [ctx.actor.tenantId, key.entityId]
    )
  ).rows[0];
  return {
    mapUrl: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(p.address),
    fields
  };
}
export async function recordMapMeasurement(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: {
    commandId: string;
    propertyId: string;
    definitionId: string;
    expectedRevision: number;
    kind: 'area' | 'distance';
    quantity: string;
    unit: string;
  }
) {
  const prop = (
    await db.query<{ client_id: string }>('SELECT client_id FROM properties WHERE tenant_id=$1 AND id=$2', [
      ctx.actor.tenantId,
      uuid(input.propertyId)
    ])
  ).rows[0];
  if (!prop) fail('NOT_FOUND', 'Property unavailable.');
  const b = await fieldParent(db, ctx, { kind: 'client', id: prop.client_id });
  fieldDecision({ ...b, target: { ...b.target, id: input.propertyId } }, 'OPS081');
  const d = (await propertyMeasurementFields(db, ctx, input.propertyId)).fields.find(
    (d) => d.definitionId === uuid(input.definitionId)
  );
  if (
    !['area', 'distance'].includes(input.kind) ||
    !d ||
    d.fieldType !== (input.kind === 'area' ? 'area' : 'numeric')
  )
    fail('INVALID_INPUT', 'Select a matching property field.');
  const v = amount(input.quantity, 4, false),
    unit = label(input.unit, 80);
  return fieldCommand(db, ctx, input.commandId, 'property.measurement', input, async () => {
    const cell = await setCustomFieldValue(db, ctx, {
      requestId: input.commandId,
      entityKind: 'property',
      entityId: input.propertyId,
      definitionId: d.definitionId,
      expectedRevision: input.expectedRevision,
      decimal: v,
      unit: input.kind === 'area' ? unit : null
    });
    const r = await db.query(
      'INSERT INTO property_measurements(tenant_id,property_id,measured_by,custom_field_key,kind,quantity,unit,field_value_id,recorded_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()) RETURNING id',
      [ctx.actor.tenantId, input.propertyId, ctx.actor.memberId, d.definitionId, input.kind, v, unit, cell.id]
    );
    return { id: r.rows[0].id, revision: cell.revision };
  });
}
