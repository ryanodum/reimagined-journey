import {createHmac} from 'node:crypto';
import type {PoolClient} from 'pg';
import {authorize} from '../../policy/src/index.ts';
import {grantedScope} from '../../policy/src/facts.ts';
import {partners,hash,str,type Partner} from '../../connectors/src/partner-rails.ts';
import {bad,conflict,id,lost,type WorkContext} from './workforce-access.ts';
import {installation,capability,checkOffer} from './partner-installs.ts';
import {appointment,queueAppointment} from './service-notices.ts';
export async function fleetMarkers(db:PoolClient,c:WorkContext){
 const t=c.actor.tenantId,p={...c.policy,transaction:db};const source=authorize(p,{featureId:'OPS037',surface:'api',operation:'read',target:{id:t,tenantId:t,collection:true}});if(!source.allowed)return [];
 const found=(await db.query(`SELECT DISTINCT c.id,c.provider_key FROM connector_connections c JOIN oauth_grants g ON(g.tenant_id,g.id)=(c.tenant_id,c.grant_id) AND g.revoked_at IS NULL JOIN members m ON(m.tenant_id,m.id)=(c.tenant_id,c.member_id) AND m.state='active' WHERE c.tenant_id=$1 AND c.status='connected' AND c.provider_key IN('fleetsharp','azuga','force') AND 'fleet:read'=ANY(c.authorization_scopes)`,[t])).rows;
 const markers: {id:string;provider:string;vehicle:string;assignedName:string|null;latitude:number;longitude:number;motion:string;observedAt:string}[]=[];
 for (const item of found) {
   const key = item.provider_key as Partner;
   try {
     checkOffer(db, c, key);
   } catch {
     continue;
   }
   const policy = {
     ...p,
     account: {
       ...p.account,
       connections: [{ provider: key, state: 'authorized' as const, authorizerActive: true }],
     },
     evidence: {
       ...p.evidence,
       transition: { expected: item.id, current: item.id, permitted: true },
       nestedChecks: [{ kind: 'connector' as const, decision: source }],
       requiredChecks: [
         { kind: 'connector' as const, featureId: source.featureId, targetId: source.targetId! },
       ],
     },
   };
   const decision = authorize(policy, {
     featureId: partners[key].feature,
     surface: 'api',
     operation: key === 'force' ? 'write' : 'read',
     target: { id: item.id, tenantId: t },
   });
   if (!decision.allowed) continue;
   const scope = grantedScope(p.grants, 'schedule', 'read');
   const data = await db.query(
     `SELECT DISTINCT ON(f.vehicle_key) f.vehicle_key vehicle,m.display_name AS "assignedName",ST_X(f.point::geometry) longitude,ST_Y(f.point::geometry) latitude,f.motion_state motion,f.observed_at AS "observedAt" FROM fleet_positions f LEFT JOIN provider_member_links l ON(l.tenant_id,l.connection_id,l.external_key)=(f.tenant_id,f.connection_id,f.vehicle_key) LEFT JOIN members m ON(m.tenant_id,m.id)=(l.tenant_id,l.member_id) AND m.state='active' WHERE f.tenant_id=$1 AND f.connection_id=$2 AND ($3='all' OR m.id=$4 OR ($3='crew' AND EXISTS(SELECT FROM fsm.current_crew_memberships a JOIN fsm.current_crew_memberships b ON(b.tenant_id,b.crew_id)=(a.tenant_id,a.crew_id) WHERE a.tenant_id=f.tenant_id AND a.member_id=$4 AND b.member_id=m.id))) ORDER BY f.vehicle_key,f.observed_at DESC LIMIT 250`,
     [t, item.id, scope, c.actor.memberId],
   );
   for (const v of data.rows)
     markers.push({
       ...v,
       id: item.id + '/' + v.vehicle,
       provider: partners[key].name,
       observedAt: v.observedAt.toISOString(),
     } as (typeof markers)[number]);
 }
 const scope = grantedScope(p.grants, 'schedule', 'read');
 const phones = await db.query(
   `WITH locations AS (
   SELECT member_id,member_id::text id,latitude,longitude,'Phone GPS' provider,'Live position' motion,observed_at FROM member_live_locations
   WHERE tenant_id=$1 AND observed_at>now()-interval '15 minutes'
   UNION ALL SELECT member_id,id::text,ST_Y(point),ST_X(point),'GPS waypoint',kind,observed_at FROM field_waypoints
   WHERE tenant_id=$1 AND observed_at BETWEEN now()-interval '1 day' AND now()
 ) SELECT l.*,m.display_name AS "assignedName" FROM locations l JOIN members m ON m.tenant_id=$1 AND m.id=l.member_id AND m.state='active'
 WHERE $3='all' OR m.id=$2 OR ($3='crew' AND EXISTS(SELECT FROM fsm.current_crew_memberships a
 JOIN fsm.current_crew_memberships b USING(tenant_id,crew_id) WHERE a.tenant_id=$1 AND a.member_id=$2 AND b.member_id=m.id))
 ORDER BY observed_at DESC LIMIT 1000`,
   [t, c.actor.memberId, scope],
 );
 for (const row of phones.rows)
   markers.push({
     id: row.provider + '/' + row.id,
     vehicle: row.assignedName,
     assignedName: row.assignedName,
     provider: row.provider,
     latitude: row.latitude,
     longitude: row.longitude,
     motion: row.motion,
     observedAt: row.observed_at.toISOString(),
   });
 return markers;
}
export const arrivalGraceMinutes = 15;
export async function shareArrival(db:PoolClient,c:WorkContext,i:{commandId:string;visitId:string;contactId:string;memberId:string;revision:number;etaMinutes:number}){
 const t=c.actor.tenantId,x=await installation(db,t,'force');capability(db,c,x,'arrival:share',{resource:'schedule',action:'read',id:i.visitId});const slot=await appointment(db,t,id(i.visitId));
 if(slot.kind!=='visit'||!slot.visit||slot.revision!==i.revision||slot.state!=='open')return conflict('The visit was completed or changed.');
 if(!Number.isInteger(i.etaMinutes)||i.etaMinutes<5||i.etaMinutes>60)return bad('Select an ETA between five and sixty minutes.');
 const link=(await db.query(`SELECT l.external_key,s.share_key FROM provider_member_links l JOIN provider_settings s USING(tenant_id,connection_id) JOIN members m ON(m.tenant_id,m.id)=(l.tenant_id,l.member_id) AND m.state='active' JOIN schedule_assignments a ON(a.tenant_id,a.member_id)=(l.tenant_id,l.member_id) AND a.schedule_item_id=$4 WHERE l.tenant_id=$1 AND l.connection_id=$2 AND l.member_id=$3 AND EXISTS(SELECT FROM fleet_positions f WHERE(f.tenant_id,f.connection_id,f.vehicle_key)=(l.tenant_id,l.connection_id,l.external_key) AND f.observed_at BETWEEN now()-interval '15 minutes' AND now()+interval '30 seconds')`,[t,x.id,id(i.memberId),slot.item])).rows[0];if(!link)return lost('Choose an assigned technician with a recent vehicle position.');
 const command=id(i.commandId),token=createHmac('sha256',link.share_key).update([command,slot.visit,slot.revision,i.memberId,id(i.contactId)].join('/')).digest('base64url');
 const sites=new URL(process.env.FSM_PUBLIC_SITES_ORIGIN??process.env.FSM_SITES_ORIGIN??'http://127.0.0.1:3101');if(x.mode==='production'&&sites.protocol!=='https:')return bad('Publish the arrival page on HTTPS.');
 const url=sites.origin+'/arrival/'+token;await db.query(`INSERT INTO provider_arrival_shares(tenant_id,id,connection_id,visit_id,schedule_revision,contact_id,member_id,vehicle_key,token_digest,eta_minutes,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+interval '1 minute'*($10::integer+$11::integer)) ON CONFLICT(tenant_id,id) DO NOTHING`,[t,command,x.id,slot.visit,slot.revision,i.contactId,i.memberId,link.external_key,hash(token),i.etaMinutes,arrivalGraceMinutes]);
 return queueAppointment(
   db,
   c.policy,
   {
     commandId: command,
     scheduleId: slot.item,
     contactId: i.contactId,
     channel: 'sms',
     expectedRevision: i.revision,
     etaMinutes: i.etaMinutes,
     body:
       'Your technician is on the way. Estimated arrival in ' +
       i.etaMinutes +
       ' minutes. Follow the vehicle here: ' +
       url,
   },
   'on_my_way',
   true,
 );
}

