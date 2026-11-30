import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { arrivalSenderAvailable } from '../../connectors/src/vehicle-sms.ts';
import { uuid } from './dispatch-read.ts';
import type { IdentityPrincipal } from './identity.ts';

export class VehicleError extends Error {
  readonly code: 'INVALID_INPUT' | 'FORBIDDEN' | 'UNAUTHENTICATED' | 'NOT_FOUND' | 'CONFLICT';
  constructor(code: VehicleError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
function reject(): never {
  throw new VehicleError('FORBIDDEN', 'This vehicle action is unavailable.');
}
function expired(): never {
  throw new VehicleError(
    'UNAUTHENTICATED',
    'Open the signed-in field app to refresh this vehicle connection.'
  );
}
type Binding = {
  id: string;
  deviceId: string;
  memberId: string;
  sessionId: string;
  tenantId: string;
  identityId: string;
  roleKey: IdentityPrincipal['roleKey'];
  expiresAt: Date;
  locale: string;
  tokenHash: Buffer;
  timezone: string;
  business: string;
};
export function parseVehicleCredential(token: unknown) {
  if (typeof token !== 'string') expired();
  const match = /^vc1\.([a-f0-9-]{36})\.([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) expired();
  return {
    tenantId: uuid(match[1]),
    id: uuid(match[2]),
    hash: createHash('sha256').update(match[3]).digest()
  };
}
export async function verifiedVehicle(
  db: PoolClient,
  t: string,
  id: string,
  hash?: Buffer
): Promise<Binding> {
  const row = (
    await db.query<Binding>(
      `SELECT e.id,e.tenant_id AS "tenantId",e.device_id AS "deviceId",e.member_id AS "memberId",e.session_id AS "sessionId",
 e.token_hash AS "tokenHash",e.expires_at AS "expiresAt",d.locale,m.identity_id AS "identityId",m.role_key AS "roleKey",t.timezone,t.display_name AS business
 FROM vehicle_enrollments e JOIN tenants t ON t.id=e.tenant_id JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.member_id)
 JOIN field_devices d ON(d.tenant_id,d.id,d.member_id)=(e.tenant_id,e.device_id,e.member_id)
 JOIN access_sessions a ON(a.tenant_id,a.id,a.member_id)=(e.tenant_id,e.session_id,e.member_id)
 WHERE e.tenant_id=$1 AND e.id=$2 AND e.revoked_at IS NULL AND e.expires_at>clock_timestamp() AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp()
 AND m.state='active' AND t.access_state='open' AND d.revoked_at IS NULL AND d.platform IN ('ios','android')`,
      [t, id]
    )
  ).rows[0];
  if (!row || (hash && !timingSafeEqual(hash, row.tokenHash))) expired();
  return row;
}
export async function revokeVehicle(db: PoolClient, actor: IdentityPrincipal, device: string) {
  await db.query(
    `UPDATE vehicle_enrollments SET revoked_at=coalesce(revoked_at,clock_timestamp()) WHERE tenant_id=$1 AND device_id=$2 AND member_id=$3 AND revoked_at IS NULL`,
    [actor.tenantId, uuid(device), actor.memberId]
  );
  return { enabled: false };
}
export async function enrollVehicle(
  db: PoolClient,
  actor: IdentityPrincipal,
  p: TrustedPolicyContext,
  deviceId: string,
  consent: boolean
) {
  if (consent !== true) reject();
  const id = uuid(deviceId),
    t = actor.tenantId;
  const device = await db.query<{ expires: Date }>(
    `SELECT LEAST(a.expires_at,((clock_timestamp() AT TIME ZONE t.timezone)::date+1)::timestamp AT TIME ZONE t.timezone) AS expires
 FROM field_devices d JOIN tenants t ON t.id=d.tenant_id JOIN access_sessions a ON a.tenant_id=t.id AND a.id=$4 AND a.member_id=d.member_id
 WHERE d.tenant_id=$1 AND d.id=$2 AND d.member_id=$3 AND d.revoked_at IS NULL AND d.platform IN ('ios','android') AND a.revoked_at IS NULL`,
    [t, id, actor.memberId, actor.sessionId]
  );
  if (!device.rowCount) reject();
  await revokeVehicle(db, actor, id);
  const secret = randomBytes(32).toString('base64url'),
    session = randomUUID();
  await db.query(
    'INSERT INTO vehicle_enrollments(tenant_id,id,device_id,member_id,session_id,token_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [
      t,
      session,
      id,
      actor.memberId,
      actor.sessionId,
      createHash('sha256').update(secret).digest(),
      device.rows[0].expires
    ]
  );
  const binding = await verifiedVehicle(db, t, session);
  const itinerary = await vehicleItinerary(db, binding, p);
  return { credential: ['vc1', t, session, secret].join('.'), itinerary };
}
type VisitRow = {
  id: string;
  title: string;
  address: string;
  latitude: number | null;
  longitude: number | null;
  startsAt: Date | null;
  serviceDay: string;
  methodId: string | null;
  phone: string | null;
  sms: boolean;
};
function allowed(p: TrustedPolicyContext, b: Binding, feature: 'EXT-007' | 'EXT-008', visit?: string) {
  const target = visit
    ? { tenantId: b.tenantId, id: visit, ownerId: b.memberId, memberIds: [b.memberId] }
    : { tenantId: b.tenantId, id: b.memberId, ownerId: b.memberId };
  const policy = {
    ...p,
    evidence: {
      ...p.evidence,
      device: { online: true, mobile: true, inCar: true },
      transition: { expected: target.id, current: target.id, permitted: true }
    }
  };
  return authorize(policy, {
    featureId: feature,
    surface: 'api',
    operation: feature === 'EXT-007' ? 'read' : 'write',
    target
  }).allowed;
}
async function assignedVisits(db: PoolClient, b: Binding, visitId: string | null) {
  return (
    await db.query<VisitRow>(
      `SELECT v.id,s.title,concat_ws(', ',p.address_line,p.city,p.region,p.postal_code) address,
 ST_Y(p.location::geometry) latitude,ST_X(p.location::geometry) longitude,s.starts_at AS "startsAt",s.local_day::text AS "serviceDay",
 phone.id AS "methodId",phone.number AS phone,coalesce(phone.sms,false) sms
 FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
 JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id)
 LEFT JOIN dispatch_routes r ON r.tenant_id=v.tenant_id AND r.member_id=$2 AND r.route_day=s.local_day
 LEFT JOIN dispatch_stops stop ON(stop.tenant_id,stop.route_id,stop.visit_id)=(r.tenant_id,r.id,v.id)
 LEFT JOIN LATERAL(SELECT cm.id,cm.normalized_value AS number,
    coalesce((ct.communication_preferences->>'smsAllowed')::boolean,false) AND NOT EXISTS(SELECT FROM channel_suppressions cs
      WHERE cs.tenant_id=v.tenant_id AND cs.address=cm.normalized_value AND cs.channel='sms' AND cs.scope='all' AND cs.resumed_at IS NULL) AS sms
   FROM contacts ct JOIN contact_methods cm ON(cm.tenant_id,cm.contact_id)=(ct.tenant_id,ct.id) LEFT JOIN property_contacts pc
    ON(pc.tenant_id,pc.property_id,pc.contact_id)=(ct.tenant_id,p.id,ct.id)
   WHERE ct.tenant_id=v.tenant_id AND ct.client_id=j.client_id AND cm.kind='phone' AND cm.normalized_value ~ '^[+][1-9][0-9]{7,14}$'
    AND (pc.id IS NOT NULL OR NOT EXISTS(SELECT FROM property_contacts cpc WHERE cpc.tenant_id=v.tenant_id AND cpc.property_id=p.id))
   ORDER BY (pc.id IS NOT NULL) DESC,cm.is_primary DESC,ct.billing_contact DESC,ct.id,cm.id LIMIT 1) phone ON true
 WHERE v.tenant_id=$1 AND ($3::uuid IS NULL OR v.id=$3) AND s.local_day=(clock_timestamp() AT TIME ZONE s.tzid)::date AND s.state='open'
 AND EXISTS(SELECT FROM schedule_assignments a WHERE a.tenant_id=v.tenant_id AND a.schedule_item_id=s.id AND a.member_id=$2)
 ORDER BY stop.position NULLS LAST,s.starts_at NULLS LAST,s.title,v.id`,
      [b.tenantId, b.memberId, visitId]
    )
  ).rows;
}
export async function vehicleItinerary(db: PoolClient, b: Binding, p: TrustedPolicyContext) {
  if (!allowed(p, b, 'EXT-007')) reject();
  const day = (
    await db.query<{ day: string }>('SELECT (clock_timestamp() AT TIME ZONE $1)::date::text AS day', [
      b.timezone
    ])
  ).rows[0].day;
  const visits = (await assignedVisits(db, b, null))
    .filter((row) => allowed(p, b, 'EXT-007', row.id))
    .map((row) => {
      const act = allowed(p, b, 'EXT-008', row.id);
      return {
        id: row.id,
        title: row.title,
        address: row.address,
        latitude: row.latitude,
        longitude: row.longitude,
        startsAt: row.startsAt?.toISOString() ?? null,
        canCall: !!row.phone && act,
        canNotify: row.sms && act && arrivalSenderAvailable(b.tenantId)
      };
    });
  return { localDay: day, timezone: b.timezone, expiresAt: b.expiresAt.toISOString(), visits };
}
export async function vehicleAction(
  db: PoolClient,
  b: Binding,
  p: TrustedPolicyContext,
  i: { commandId: string; visitId: string; action: 'call' | 'notify'; etaMinutes?: number }
) {
  const visit = uuid(i.visitId),
    command = uuid(i.commandId),
    row = (await assignedVisits(db, b, visit))[0];
  if (!row) throw new VehicleError('NOT_FOUND', 'This appointment is no longer assigned for today.');
  if (!allowed(p, b, 'EXT-007', visit) || !allowed(p, b, 'EXT-008', visit) || !row.methodId || !row.phone)
    reject();
  if (i.action === 'call') return { dial: row.phone };
  if (i.action !== 'notify' || !Number.isInteger(i.etaMinutes) || i.etaMinutes! < 1 || i.etaMinutes! > 120)
    throw new VehicleError('INVALID_INPUT', 'Select an ETA between 1 and 120 minutes.');
  if (!row.sms || !arrivalSenderAvailable(b.tenantId)) reject();
  const body = b.locale.startsWith('es')
    ? b.business + ': vamos de camino. Llegaremos en unos ' + i.etaMinutes + ' minutos.'
    : b.business + ': we are on our way. We expect to arrive in about ' + i.etaMinutes + ' minutes.';
  const inserted = await db.query(
    `INSERT INTO vehicle_arrival_messages(tenant_id,id,enrollment_id,visit_id,service_day,recipient_method_id,recipient,body,eta_minutes)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id,state`,
    [b.tenantId, command, b.id, visit, row.serviceDay, row.methodId, row.phone, body, i.etaMinutes]
  );
  if (inserted.rowCount) return inserted.rows[0];
  const prior = (
    await db.query<{ id: string; visit_id: string; state: string; eta_minutes: number }>(
      'SELECT id,visit_id,state,eta_minutes FROM vehicle_arrival_messages WHERE tenant_id=$1 AND (id=$2 OR (visit_id=$3 AND service_day=$4)) ORDER BY (id=$2) DESC LIMIT 1',
      [b.tenantId, command, visit, row.serviceDay]
    )
  ).rows[0];
  if (!prior || prior.visit_id !== visit || prior.eta_minutes !== i.etaMinutes)
    throw new VehicleError('CONFLICT', 'An arrival message already exists for this appointment or command.');
  return { id: prior.id, state: prior.state };
}
export async function reauthorizeArrival(
  db: PoolClient,
  b: Binding,
  p: TrustedPolicyContext,
  visitId: string,
  methodId: string,
  phone: string
) {
  const row = (await assignedVisits(db, b, visitId))[0];
  return (
    !!row &&
    row.sms &&
    row.methodId === methodId &&
    row.phone === phone &&
    allowed(p, b, 'EXT-007', visitId) &&
    allowed(p, b, 'EXT-008', visitId)
  );
}
