import { LocalBookingRoutes } from '../../../packages/domains/src/booking-routing.ts';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import type { Pool } from 'pg';
import type { buildServer } from '../../../services/api/src/server.ts';

export async function verifyAssignedArrival({
  fixture,
  api,
  call,
  tenant,
  client,
  tech,
  name,
  visitId,
  jobId,
  itemId,
  longitude,
}: {
  fixture: Pool;
  api: Awaited<ReturnType<typeof buildServer>>;
  tenant: string;
  client: string;
  tech: string;
  name: string;
  visitId: string;
  jobId: string;
  itemId: string;
  longitude: number;
  call: (name: string, type: string, input: object, fields?: string) => Promise<any>;
}) {
  const query = (sql: string, args: unknown[] = []) => fixture.query(sql, [tenant, ...args]);
  const asset = uuid(),
    contact = uuid(),
    pic = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaGgAAAGEAQFWjyAjAAAAAElFTkSuQmCC',
      'base64',
    );
  await query(
    "INSERT INTO media_assets(tenant_id,id,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,'private/storage-key',$3,'image/png','Private upload',digest($4::bytea,'sha256'),'ready')",
    [asset, pic.length, pic],
  );
  await query(
    "INSERT INTO quote_asset_content(tenant_id,id,preview_mime,preview) VALUES($1,$2,'image/png',$3)",
    [asset, pic],
  );
  await call('updateTechnicianProfile', 'TechnicianProfileInput', {
    requestId: uuid(),
    memberId: tech,
    technicianBio: 'Certified irrigation technician.',
    avatarAssetId: asset,
  });
  const pending = await call(
    'beginProviderConsent',
    'ProviderConsentInput',
    { provider: 'force', mode: 'simulator' },
    '',
  );
  await call(
    'completeProviderConsent',
    'ProviderInstallInput',
    { provider: 'force', state: pending.state },
    '',
  );
  await call(
    'linkProviderMember',
    'ProviderMemberInput',
    { provider: 'force', memberId: tech, externalKey: 'truck-A' },
    '',
  );
  await query(
    "INSERT INTO fleet_positions(tenant_id,connection_id,vehicle_key,observed_at,point,motion_state) SELECT tenant_id,id,'truck-A',now(),ST_SetSRID(ST_MakePoint(-73.22,44.49),4326),'moving' FROM connector_connections WHERE tenant_id=$1 AND provider_key='force'",
  );
  await query(
    "INSERT INTO contacts(tenant_id,id,client_id,display_name,communication_preferences) VALUES($1,$2,$3,'Private contact','{\"smsAllowed\":true}')",
    [contact, client],
  );
  await query(
    "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone','+12065550207',true)",
    [contact],
  );
  await query('UPDATE jobs SET arrival_window_minutes=30 WHERE tenant_id=$1 AND id=$2', [jobId]);
  const revision = (
    await query('SELECT version::int FROM schedule_items WHERE tenant_id=$1 AND id=$2', [itemId])
  ).rows[0].version;
  await call('sendOnMyWay', 'NoticeInput', {
    commandId: uuid(),
    scheduleId: visitId,
    trackingMemberId: tech,
    contactId: contact,
    channel: 'sms',
    expectedRevision: revision,
    etaMinutes: 15,
  });
  const body = (
    await query(
      "SELECT body_override FROM appointment_notices WHERE tenant_id=$1 AND body_override LIKE '%/arrival/%'",
    )
  ).rows[0].body_override;
  const path = '/public/arrival/' + /\/arrival\/([A-Za-z0-9_-]{43})/.exec(body)![1],
    r = await api.inject({ method: 'GET', url: path });
  assert.equal(r.statusCode, 200, r.body);
  const a = r.json();
  assert.equal(a.technician.displayName, name);
  assert.equal(a.technician.bio, 'Certified irrigation technician.');
  assert.equal(a.technician.photoRef, asset);
  assert.match(a.technician.avatarUrl, /^data:image\/jpeg;base64,/);
  assert.equal(a.latitude, 44.49);
  assert.equal(a.destination.longitude, longitude);
  const drivingMinutes = Math.ceil(
    (await new LocalBookingRoutes().seconds({ latitude: 44.49, longitude: -73.22 }, a.destination)) / 60,
  );
  assert.equal(a.etaMinutes, drivingMinutes);
  assert(Math.abs(Date.parse(a.estimatedArrivalAt) - Date.now() - drivingMinutes * 60000) < 60000);
  assert.equal(a.arrivalWindowMinutes, 30);
  assert.doesNotMatch(r.body, /private|storage_key|@example|12065550207|hourly|wage|instructions/i);
  await query('UPDATE schedule_items SET version=version+1 WHERE tenant_id=$1 AND id=$2', [itemId]);
  assert.equal((await api.inject({ method: 'GET', url: path })).statusCode, 404);
}
