import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  access,
  bad,
  command,
  day,
  deny,
  id,
  instant,
  lost,
  memberTarget,
  tenantTarget,
  workJob,
  WorkError,
  type WorkContext,
} from './workforce-access.ts';
import { geofenceTimer } from './workforce.ts';

type Mode = 'off' | 'remind' | 'automatic';
type Consent = 'none' | 'foreground' | 'background';
type EventKind =
  | 'geofence_enter'
  | 'geofence_exit'
  | 'visit_start'
  | 'visit_complete'
  | 'clock_in'
  | 'clock_out';
interface EventInput {
  commandId: string;
  deviceId: string;
  visitId: string;
  kind: EventKind;
  observedAt: string;
  latitude: number;
  longitude: number;
  accuracyM: number;
  sourceId?: string;
}
type LocationResult = {
  outcome: 'ignored' | 'reminder' | 'started' | 'stopped' | 'recorded';
  timerId?: string;
  message?: string;
};
const ignored = (message: string): LocationResult => ({ outcome: 'ignored', message });
async function device(db: PoolClient, c: WorkContext, key: string) {
  const { tenantId, memberId } = c.actor;
  const d = (
    await db.query(
      'SELECT id,location_consent consent FROM field_devices WHERE tenant_id=$1 AND id=$2 AND member_id=$3 AND revoked_at IS NULL FOR SHARE',
      [tenantId, id(key), memberId]
    )
  ).rows[0];
  return d ?? lost('Field device unavailable.');
}
async function mode(db: PoolClient, t: string) {
  const r = (
    await db.query<{ mode: Mode; radiusM: number; changed: Date }>(
      'SELECT location_timer_mode mode,geofence_radius_m AS "radiusM",location_mode_changed_at changed FROM field_settings WHERE tenant_id=$1',
      [t]
    )
  ).rows[0];
  return r ?? { mode: 'off' as const, radiusM: 100, changed: new Date(0) };
}
const assigned = `(EXISTS(SELECT FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id,a.member_id)=(v.tenant_id,v.schedule_item_id,$2) AND a.source_crew_id IS NULL)
 OR EXISTS(SELECT FROM schedule_crews sc JOIN fsm.current_crew_memberships cm USING(tenant_id,crew_id) WHERE(sc.tenant_id,sc.schedule_item_id,cm.member_id)=(v.tenant_id,v.schedule_item_id,$2)))`;
const regions =
  `SELECT v.id AS "visitId",v.job_id,s.title,ST_Y(p.location::geometry) latitude,ST_X(p.location::geometry) longitude FROM visits v
 JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
 JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id) JOIN tenants t ON t.id=j.tenant_id
 WHERE v.tenant_id=$1 AND p.location IS NOT NULL AND s.local_day=(now() AT TIME ZONE t.timezone)::date AND s.state='open' AND j.status<>'archived' AND ` +
  assigned;
export async function locationSettings(db: PoolClient, c: WorkContext, key: string) {
  const d = await device(db, c, key),
    settings = await mode(db, c.actor.tenantId),
    m = await memberTarget(db, c, c.actor.memberId);
  access(m.ctx, 'OPS082', m.target, 'read', 'workforceTime');
  let geo = true;
  try {
    access(m.ctx, 'OPS089', m.target, 'write', undefined, {
      transition: { expected: 'available', current: 'available', permitted: true },
      device: { online: true, mobile: true, locationAllowed: d.consent === 'background' },
    });
  } catch (e) {
    if (!(e instanceof WorkError)) throw e;
    geo = false;
  }
  const activeMode = geo ? settings.mode : 'off';
  const visible = [];
  if (activeMode !== 'off' && d.consent === 'background') {
    for (const r of (await db.query(regions, [c.actor.tenantId, c.actor.memberId])).rows) {
      try {
        await workJob(db, c, r.job_id);
        visible.push({
          visitId: r.visitId,
          title: r.title,
          latitude: r.latitude,
          longitude: r.longitude,
          radiusM: settings.radiusM,
        });
      } catch (e) {
        if (!(e instanceof WorkError)) throw e;
      }
    }
  }
  return { mode: activeMode, radiusM: settings.radiusM, consent: d.consent, regions: visible };
}
export async function locationPermission(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; deviceId: string; consent: Consent }
) {
  await device(db, c, i.deviceId);
  if (!['none', 'foreground', 'background'].includes(i.consent))
    return bad('Unknown device location permission.');
  if (i.consent !== 'none') {
    const m = await memberTarget(db, c, c.actor.memberId);
    access(m.ctx, 'OPS091', m.target, 'read', undefined, {
      device: { online: true, mobile: true, locationAllowed: true },
    });
  }
  return command(db, c, 'location.permission', i, async () => {
    await db.query('UPDATE field_devices SET location_consent=$3 WHERE tenant_id=$1 AND id=$2', [
      c.actor.tenantId,
      i.deviceId,
      i.consent,
    ]);
    return { consent: i.consent };
  });
}
export async function configureLocation(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; mode: Mode; radiusM: number }
) {
  access(c, 'OPS090', tenantTarget(c), 'write', undefined, { device: { online: true, mobile: false } });
  if (
    !['off', 'remind', 'automatic'].includes(i.mode) ||
    !Number.isInteger(i.radiusM) ||
    i.radiusM < 10 ||
    i.radiusM > 2000
  )
    return bad('Choose a supported mode and radius from 10 to 2,000 metres.');
  return command(db, c, 'location.configure', i, async () => {
    await db.query(
      `INSERT INTO field_settings(tenant_id,location_timer_mode,geofence_radius_m) VALUES($1,$2,$3)
 ON CONFLICT(tenant_id) DO UPDATE SET location_timer_mode=excluded.location_timer_mode,geofence_radius_m=excluded.geofence_radius_m,
 location_mode_changed_at=statement_timestamp() WHERE (field_settings.location_timer_mode,field_settings.geofence_radius_m) IS DISTINCT FROM(excluded.location_timer_mode,excluded.geofence_radius_m)`,
      [c.actor.tenantId, i.mode, i.radiusM]
    );
    return { mode: i.mode, radiusM: i.radiusM };
  });
}
export async function recordLocation(db: PoolClient, c: WorkContext, i: EventInput): Promise<LocationResult> {
  const t = c.actor.tenantId,
    m = c.actor.memberId,
    at = instant(i.observedAt),
    isFence = ['geofence_enter', 'geofence_exit'].includes(i.kind);
  if (!isFence && !['visit_start', 'visit_complete', 'clock_in', 'clock_out'].includes(i.kind))
    return bad('Choose a supported field action.');
  if (
    !(
      Number.isFinite(i.latitude) &&
      Math.abs(i.latitude) <= 90 &&
      Number.isFinite(i.longitude) &&
      Math.abs(i.longitude) <= 180 &&
      Number.isFinite(i.accuracyM) &&
      i.accuracyM >= 0 &&
      i.accuracyM <= 999999
    )
  )
    return bad('Invalid observed coordinates or accuracy.');
  const source = isFence ? null : id(i.sourceId),
    d = await device(db, c, i.deviceId);
  if (d.consent === 'none' || (isFence && d.consent !== 'background')) return deny();
  const mTarget = await memberTarget(db, c, m);
  access(mTarget.ctx, isFence ? 'OPS089' : 'OPS091', mTarget.target, isFence ? 'write' : 'read', undefined, {
    device: { online: true, mobile: true, locationAllowed: d.consent !== 'none' },
  });
  const v = (
    await db.query(
      `SELECT v.job_id,v.schedule_item_id,v.completed_at,v.completed_by,s.title,s.state,s.local_day=(statement_timestamp() AT TIME ZONE t.timezone)::date today,
 ST_Distance(p.location,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography) distance,statement_timestamp() server_now FROM visits v
 JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
 JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id) JOIN tenants t ON t.id=j.tenant_id
 WHERE v.tenant_id=$1 AND v.id=$3 AND ` + assigned,
      [t, m, id(i.visitId), i.longitude, i.latitude]
    )
  ).rows[0];
  if (!v) return deny();
  await workJob(db, c, v.job_id);
  return command(db, c, 'location.event', i, async (): Promise<LocationResult> => {
    const delta = v.server_now.getTime() - Date.parse(at);
    if (delta < -30000 || delta > 300000) return ignored('A fresh online location is required.');
    async function waypoint() {
      const r = await db.query(
        `INSERT INTO field_waypoints(tenant_id,member_id,device_id,schedule_item_id,operation_id,kind,observed_at,point,accuracy_m,source_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,ST_SetSRID(ST_MakePoint($8,$9),4326),$10,$11) ON CONFLICT DO NOTHING RETURNING id`,
        [t, m, d.id, v.schedule_item_id, i.commandId, i.kind, at, i.longitude, i.latitude, i.accuracyM, source]
      );
      return !!r.rowCount;
    }
    if (!isFence) {
      let proof: Date | null;
      if (i.kind === 'visit_complete')
        proof = v.completed_by === m && i.visitId === source ? v.completed_at : null;
      else {
        const e = (
          await db.query(
            "SELECT started_at,ended_at FROM time_entries WHERE tenant_id=$1 AND id=$2 AND member_id=$3 AND schedule_item_id=$4 AND source<>'manual'",
            [t, source, m, v.schedule_item_id]
          )
        ).rows[0];
        proof = i.kind === 'clock_out' ? e?.ended_at : e?.started_at;
      }
      if (!proof || Math.abs(proof.getTime() - Date.parse(at)) > 300000)
        return bad('Location requires the matching recent field action.');
      return (await waypoint()) ? { outcome: 'recorded' } : ignored('This action already has a waypoint.');
    }
    const cfg = await mode(db, t);
    if (cfg.mode === 'off' || Date.parse(at) + 999 < cfg.changed.getTime() || !v.today || v.distance == null)
      return ignored('Location timers are inactive for this visit.');
    const enter = i.kind === 'geofence_enter',
      open = (
        await db.query('SELECT id FROM time_entries WHERE tenant_id=$1 AND member_id=$2 AND ended_at IS NULL', [
          t,
          m,
        ])
      ).rows[0];
    if (
      (enter && v.state !== 'open') ||
      (enter && v.distance + i.accuracyM > cfg.radiusM) ||
      (!enter && v.distance - i.accuracyM < cfg.radiusM)
    )
      return ignored('The observed location does not establish a boundary crossing.');
    const prior = (
      await db.query(
        'SELECT inside,last_observed_at FROM work_geofence_states WHERE tenant_id=$1 AND member_id=$2 AND visit_id=$3 FOR UPDATE',
        [t, m, i.visitId]
      )
    ).rows[0];
    if (
      (prior && prior.last_observed_at.getTime() >= Date.parse(at)) ||
      (prior && prior.inside === enter) ||
      (!prior && !enter)
    )
      return ignored('Boundary state is unchanged.');
    await db.query(
      `INSERT INTO work_geofence_states(tenant_id,member_id,visit_id,inside,last_observed_at) VALUES($1,$2,$3,$4,$5)
 ON CONFLICT(tenant_id,member_id,visit_id) DO UPDATE SET inside=excluded.inside,last_observed_at=excluded.last_observed_at`,
      [t, m, i.visitId, enter, at]
    );
    await waypoint();
    const nearby =
      enter &&
      !!(
        await db.query(
          'SELECT FROM (' +
            regions +
            `) r WHERE r."visitId"<>$3 AND ST_DWithin(ST_SetSRID(ST_MakePoint(r.longitude,r.latitude),4326)::geography,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,$6) LIMIT 1`,
          [t, m, i.visitId, i.longitude, i.latitude, cfg.radiusM + i.accuracyM]
        )
      ).rowCount;
    if (cfg.mode === 'remind' || nearby || (enter && open))
      return {
        outcome: 'reminder',
        message: enter ? 'Start time for ' + v.title + '?' : 'Stop your visit timer?',
      };
    const existing = !enter
      ? (
          await db.query(
            "SELECT id FROM time_entries WHERE tenant_id=$1 AND member_id=$2 AND schedule_item_id=$3 AND source='geofence' AND ended_at IS NULL",
            [t, m, v.schedule_item_id]
          )
        ).rows[0]
      : null;
    if (!enter && !existing) return ignored('This visit has no automatic timer running.');
    const key = existing?.id ?? randomUUID();
    await geofenceTimer(db, c, {
      commandId: randomUUID(),
      memberId: m,
      visitId: i.visitId,
      timerId: key,
      instant: at,
      action: enter ? 'start' : 'stop',
    });
    return { outcome: enter ? 'started' : 'stopped', timerId: key };
  });
}
export async function locationWaypoints(
  db: PoolClient,
  c: WorkContext,
  memberId: string,
  start: string,
  end: string
) {
  const m = await memberTarget(db, c, id(memberId));
  access(m.ctx, 'OPS082', m.target, 'read', 'workforceTime');
  const points = (
    await db.query(
      `SELECT w.id,v.job_id AS "jobId",v.id AS "visitId",s.title,w.kind,w.observed_at AS "observedAt",ST_X(w.point) longitude,ST_Y(w.point) latitude,w.accuracy_m AS "accuracyM"
 FROM field_waypoints w JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(w.tenant_id,w.schedule_item_id)
 JOIN schedule_items s ON(s.tenant_id,s.id)=(w.tenant_id,w.schedule_item_id) JOIN tenants t ON t.id=w.tenant_id WHERE w.tenant_id=$1 AND w.member_id=$2
 AND (w.observed_at AT TIME ZONE t.timezone)::date BETWEEN $3 AND $4 ORDER BY w.observed_at DESC,w.id`,
      [c.actor.tenantId, memberId, day(start), day(end)]
    )
  ).rows;
  const result = [];
  for (const p of points) {
    try {
      await workJob(db, c, p.jobId);
      result.push(p);
    } catch (e) {
      if (!(e instanceof WorkError)) throw e;
    }
  }
  return result;
}
