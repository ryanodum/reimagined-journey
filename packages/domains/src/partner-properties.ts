import type { PoolClient } from 'pg';
import type { WorkContext } from './workforce-access.ts';
import { id, bad, lost, conflict } from './workforce-access.ts';
import { installation, capability, credentials, type Installed } from './partner-installs.ts';
import {
  DeepLawnLive,
  DeepLawnSimulator,
  GoogleActionsCenter,
  AdsFeedsSimulator,
  type Merchant,
  googleEnrollment,
} from '../../connectors/src/property-advertising.ts';
import { str, type Wire } from '../../connectors/src/partner-rails.ts';
import { PartnerSimulator } from '../../connectors/src/partner-simulator.ts';
import { saveQuoteDraft } from './quotes.ts';
import type { QuoteContext } from './quotes-types.ts';
export async function fetchMeasurement(
  db: PoolClient,
  c: WorkContext,
  x: Installed,
  i: Wire,
  command: string,
) {
  const t = c.actor.tenantId,
    p = (
      await db.query(
        'SELECT id,revision,address_line AS "addressLine",city,region,postal_code AS "postalCode",country_code AS country,ST_X(location::geometry) longitude,ST_Y(location::geometry) latitude FROM properties WHERE tenant_id=$1 AND id=$2 AND merged_into IS NULL',
        [t, id(i.propertyId)],
      )
    ).rows[0];
  if (!p || !['US', 'CA'].includes(p.country)) return lost('Choose an eligible US or Canadian property.');
  if (Number(p.revision) !== Number(i.revision))
    return conflict('Property address changed. Request a new measurement.');
  const port =
    x.mode === 'simulator' ? new DeepLawnSimulator() : new DeepLawnLive(await credentials(db, t, x));
  const m = await port.measure(
    {
      addressLine: p.addressLine,
      city: p.city,
      region: p.region,
      postalCode: p.postalCode,
      country: p.country,
      latitude: p.latitude,
      longitude: p.longitude,
    },
    command,
  );
  const q = await db.query(
    `INSERT INTO provider_measurement_sets(tenant_id,connection_id,property_id,property_revision,source_ref,measured_at,lawn_sqft,building_sqft,driveway_sqft,walkway_sqft)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id,connection_id,property_id,property_revision,source_ref) DO NOTHING RETURNING id`,
    [t, x.id, p.id, p.revision, m.reference, m.asOf, m.lawn, m.building, m.driveway, m.walkway],
  );
  if (q.rowCount) {
    for (const k of ['lawn', 'building', 'driveway', 'walkway'] as const)
      await db.query(
        "INSERT INTO property_measurements(tenant_id,property_id,measured_by,custom_field_key,kind,quantity,unit,source,recorded_at) VALUES($1,$2,$3,$4,'area',$5,'sq_ft',$6,$7)",
        [t, p.id, c.actor.memberId, k, m[k], 'deep_lawn/' + m.reference, m.asOf],
      );
  }
  return {
    id:
      q.rows[0]?.id ??
      (
        await db.query(
          'SELECT id FROM provider_measurement_sets WHERE tenant_id=$1 AND connection_id=$2 AND property_id=$3 AND property_revision=$4 AND source_ref=$5',
          [t, x.id, p.id, p.revision, m.reference],
        )
      ).rows[0].id,
  };
}
export async function measurementToQuote(
  db: PoolClient,
  c: QuoteContext,
  i: { commandId: string; measurementId: string; quoteId: string; revision: number },
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'deep_lawn');
  capability(db, c, x, 'property:measure', { resource: 'clients', action: 'read', id: i.measurementId });
  const m = (
    await db.query(
      `SELECT m.id,m.lawn_sqft,m.building_sqft,m.driveway_sqft,m.walkway_sqft,m.source_ref,q.id AS quote,q.client_message FROM provider_measurement_sets m JOIN quotes q ON(q.tenant_id,q.property_id)=(m.tenant_id,m.property_id)
 JOIN properties p ON(p.tenant_id,p.id,p.revision)=(m.tenant_id,m.property_id,m.property_revision) WHERE m.tenant_id=$1 AND m.id=$2 AND m.connection_id=$3 AND q.id=$4 FOR UPDATE OF q`,
      [t, id(i.measurementId), x.id, id(i.quoteId)],
    )
  ).rows[0];
  if (!m) return lost('Choose a quote and current estimate for the same service property.');
  const prior = (
    await db.query(
      'SELECT revision FROM quote_measurement_links WHERE tenant_id=$1 AND quote_id=$2 AND measurement_id=$3',
      [t, i.quoteId, m.id],
    )
  ).rows[0];
  if (prior) return { quoteId: i.quoteId, revision: Number(prior.revision) };
  const note =
    'Property estimates from Deep Lawn (square feet)\nLawn ' +
    m.lawn_sqft +
    ' · Building ' +
    m.building_sqft +
    ' · Driveway ' +
    m.driveway_sqft +
    ' · Walkway ' +
    m.walkway_sqft;
  const result = await saveQuoteDraft(db, c, {
    requestId: id(i.commandId),
    quoteId: i.quoteId,
    expectedRevision: i.revision,
    clientMessage: (m.client_message ? m.client_message + '\n\n' : '') + note,
  });
  await db.query(
    'INSERT INTO quote_measurement_links(tenant_id,quote_id,measurement_id,revision,linked_by) VALUES($1,$2,$3,$4,$5)',
    [t, i.quoteId, m.id, result.revision, c.actor.memberId],
  );
  return { quoteId: i.quoteId, revision: result.revision };
}
export async function configureBookingMerchant(
  db: PoolClient,
  c: WorkContext,
  i: {
    formId: string;
    displayName: string;
    street: string;
    city: string;
    region: string;
    postalCode: string;
    latitude: number;
    longitude: number;
    phone?: string;
  },
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'google_local_services');
  capability(db, c, x, 'booking:publish', { resource: 'requests', action: 'read', id: i.formId });
  if (
    ![i.displayName, i.street, i.city, i.region, i.postalCode].every(
      (v) => typeof v === 'string' && v.trim() && v.length <= 230,
    ) ||
    !Number.isFinite(i.latitude) ||
    !Number.isFinite(i.longitude) ||
    Math.abs(i.latitude) > 90 ||
    Math.abs(i.longitude) > 180
  )
    return bad('Enter the physical business address and coordinates.');
  if (
    !(
      await db.query(
        "SELECT FROM booking_forms f JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id) WHERE f.tenant_id=$1 AND f.id=$2 AND f.status='published' AND f.booking_type IN('assessment','service')",
        [t, id(i.formId)],
      )
    ).rowCount
  )
    return lost('Publish an assessment or job booking form first.');
  await db.query(
    `INSERT INTO google_booking_merchants(tenant_id,connection_id,form_id,display_name,merchant_ref,street,city,region,postal_code,country,point,phone)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,ST_SetSRID(ST_MakePoint($11,$12),4326)::geography,$13)
 ON CONFLICT(tenant_id,connection_id) DO UPDATE SET form_id=EXCLUDED.form_id,display_name=EXCLUDED.display_name,street=EXCLUDED.street,city=EXCLUDED.city,region=EXCLUDED.region,postal_code=EXCLUDED.postal_code,point=EXCLUDED.point,phone=EXCLUDED.phone,updated_at=now()`,
    [
      t,
      x.id,
      i.formId,
      i.displayName,
      x.external_account,
      i.street,
      i.city,
      i.region,
      i.postalCode,
      c.policy.account.country,
      i.longitude,
      i.latitude,
      i.phone ?? null,
    ],
  );
  return { formId: i.formId, merchantId: x.external_account };
}
export async function publishBookingInventory(
  db: PoolClient,
  c: WorkContext,
  x: Installed,
  command: string,
  generation: number,
) {
  const t = c.actor.tenantId,
    sim = x.mode === 'simulator';
  if (!sim) await googleEnrollment(x.external_account);
  const selected = sim
    ? (
        await db.query(
          `SELECT b.merchant_ref AS id,b.display_name AS name,b.street AS line,b.city,b.region AS state,b.postal_code AS "postalCode",b.country,ST_Y(point::geometry) latitude,ST_X(point::geometry) longitude,b.phone,l.public_token AS token FROM google_booking_merchants b JOIN booking_forms f ON(f.tenant_id,f.id)=(b.tenant_id,b.form_id) AND f.status='published' JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id) WHERE b.tenant_id=$1 AND b.connection_id=$2`,
          [t, x.id],
        )
      ).rows
    : (await db.query('SELECT * FROM fsm.google_live_inventory()')).rows;
  if (!sim)
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('google-actions-center-publisher',0))");
  if (!selected.some((m) => m.id === x.external_account))
    return lost('Configure a published merchant booking link.');
  const origin = new URL(
    process.env.FSM_PUBLIC_SITES_ORIGIN ?? process.env.FSM_SITES_ORIGIN ?? 'http://127.0.0.1:3101',
  );
  if (!sim && origin.protocol !== 'https:')
    return bad('Google action links require an HTTPS public booking origin.');
  const merchants: Merchant[] = selected.map(
    (m) =>
      ({
        ...m,
        bookingUrl:
          origin.origin +
          '/book/' +
          encodeURIComponent(m.token) +
          '?utm_source=google&utm_medium=local_services_ads&utm_campaign=' +
          encodeURIComponent(m.id),
      }) as Merchant,
  );
  const sandbox = new PartnerSimulator(db, t, x.id),
    port = sim ? new AdsFeedsSimulator((name, data) => sandbox.write(name, data)) : new GoogleActionsCenter();
  const receipt = await port.publish(merchants, generation);
  return { ...receipt, bookingUrl: merchants.find((m) => m.id === x.external_account)!.bookingUrl };
}
