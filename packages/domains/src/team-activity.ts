import type { PoolClient } from 'pg';
import { authorize, commercialFacts, grantedScope,type Scope,type TrustedPolicyContext } from '../../policy/src/index.ts';
import {readsProfitFlags} from './workforce-costs.ts';
import {stop,uuid} from './developer-oauth.ts';
const subjects={client:'clients',property:'clients',request:'requests',quote:'quotes',invoice:'invoices',timesheet:'timesheets',job:'jobs',schedule:'schedule',member:'team'} as const;
type Subject=keyof typeof subjects;
export const activityTypes=Object.keys(subjects) as Subject[];
const scopeRank={own:1,assigned:2,crew:3,all:4} as const;
function subject(s:string):Subject{if(!Object.hasOwn(subjects,s))stop('invalid_request','Choose a supported record type.');return s as Subject;}
function capabilities(p:TrustedPolicyContext,id:'OPS125'|'OPS126'){
 const req={featureId:id,operation:'read',surface:'api',target:{id:p.principal.id,tenantId:p.account.id,collection:true}} as const;
 const decision=authorize(p,req);if(!decision.allowed)stop('forbidden','Activity access is unavailable.');
 const facts=commercialFacts(p,req);
 const scopes:Record<string,number>={};
 for(const s of activityTypes){
  const item=grantedScope(p.grants,subjects[s],s==='member'?'configure':'read');
  if(s==='member'&&!['owner','admin'].includes(p.principal.role??'')||s==='timesheet'&&!facts.has('plan.connect_or_above'))continue;
  if(item)scopes[s]=Math.min(scopeRank[decision.scope],scopeRank[item]);
 }
 return scopes;
}
const relation=`
 WITH subjects AS NOT MATERIALIZED (
   SELECT s.*,($3::jsonb->>s.object_type)::int AS access_level
   FROM fsm.activity_subjects s WHERE s.tenant_id=$1 AND ($3::jsonb)?s.object_type
   AND($4::text IS NULL OR s.object_type=$4) AND($5::uuid IS NULL OR s.id=$5)
 ), permitted AS NOT MATERIALIZED (
 SELECT s.*,($2::uuid=ANY(s.owners)) IS TRUE AS own,
       EXISTS(SELECT FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
        JOIN schedule_assignments a ON(a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
        WHERE a.member_id=$2 AND v.tenant_id=s.tenant_id AND (
          (s.object_type IN('client','property','request') AND j.client_id=s.client_id) OR
          (s.object_type='quote' AND j.quote_id=s.id) OR (s.object_type='invoice' AND EXISTS(SELECT FROM invoice_sources x WHERE(x.tenant_id,x.invoice_id,x.job_id)=(s.tenant_id,s.id,j.id))) OR
          (s.object_type='job' AND j.id=s.id))) OR EXISTS(SELECT FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id,a.member_id)=(s.tenant_id,s.schedule_id,$2) AND s.object_type='schedule') AS assigned,
       EXISTS(SELECT FROM fsm.current_crew_memberships cm JOIN schedule_crews sc ON (sc.tenant_id,sc.crew_id)=(cm.tenant_id,cm.crew_id)
        LEFT JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(sc.tenant_id,sc.schedule_item_id)
        LEFT JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
        WHERE cm.member_id=$2 AND cm.tenant_id=s.tenant_id AND (
          (s.object_type='schedule' AND sc.schedule_item_id=s.schedule_id) OR
          (s.object_type IN('client','property','request') AND j.client_id=s.client_id) OR
          (s.object_type='quote' AND j.quote_id=s.id) OR (s.object_type='job' AND j.id=s.id) OR
          (s.object_type='invoice' AND EXISTS(SELECT FROM invoice_sources x WHERE(x.tenant_id,x.invoice_id,x.job_id)=(s.tenant_id,s.id,j.id))))) OR
       (s.object_type='timesheet' AND EXISTS(SELECT FROM fsm.current_crew_memberships a JOIN fsm.current_crew_memberships b USING(tenant_id,crew_id)
        WHERE a.tenant_id=s.tenant_id AND a.member_id=$2 AND b.member_id=ANY(s.owners))) AS crew
 FROM subjects s
 ), visible AS NOT MATERIALIZED (SELECT * FROM permitted WHERE access_level=4 OR own OR access_level>=2 AND assigned OR access_level>=3 AND crew)`;
const historyFields=new Set(['status','state','summary','origin','quote_number','number','started_at','ended_at','approved_at','paid_at','is_payable','label_snapshot','source','issued_on','due_on','revision','version','sent_at','converted_at','loss_reason','discount_minor','tax_minor','subtotal_minor','total_minor','allow_customer_partial','title','local_day','starts_at','ends_at','kind','job_number','closed_at']);
interface AuditRow{id:string;eventType:string;objectType:string;objectId:string;label:string;actor:string;at:Date;diff:Record<string,unknown>;own:boolean;assigned:boolean;crew:boolean}
function clean(row:AuditRow,price:Scope|undefined){
 const showPrice=price==='all'||price==='own'&&row.own||price==='assigned'&&(row.own||row.assigned)||price==='crew'&&(row.own||row.assigned||row.crew);
 const changes=Object.entries(row.diff).filter(([k])=>historyFields.has(k)&&(!k.endsWith('_minor')||showPrice)).map(([field,v])=>{
  const pair=v&&typeof v==='object'?v as {from?:unknown;to?:unknown}:{};
  const safe=(x:unknown)=>x===null||x===undefined?null:['string','number','boolean'].includes(typeof x)?String(x).slice(0,500):null;
  return {field,from:safe(pair.from),to:safe(pair.to)};
 });
 return {id:row.id,eventType:row.eventType,objectType:row.objectType,objectId:row.objectId,label:row.label,actor:row.actor,at:row.at.toISOString(),changes};
}
export async function activityFeed(db:PoolClient,p:TrustedPolicyContext,i:{type?:string|null;recordId?:string|null;after?:string|null}={}){
 const history=!!i.recordId,k=i.type?subject(i.type):null;
 if(history&&!k) stop('invalid_request','A record type is required.');
 const scopes=capabilities(p,history?'OPS126':'OPS125'),args=[p.account.id,p.principal.id,JSON.stringify(scopes),k,history?uuid(i.recordId!):null];
 if(history&&!(await db.query(relation+' SELECT 1 FROM visible LIMIT 1',args)).rowCount)stop('not_found','Record history is unavailable.');
 const rows=(await db.query<AuditRow>(relation+`
 SELECT e.id,e.event_type AS "eventType",e.object_type AS "objectType",e.object_id AS "objectId",v.label,coalesce(m.display_name,e.actor_type) AS actor,
 e.happened_at AS at,e.safe_diff AS diff,v.own,v.assigned,v.crew
 FROM audit_events e JOIN visible v ON(v.tenant_id,v.id,v.object_type)=(e.tenant_id,e.object_id,e.object_type)
 LEFT JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.actor_id)
 WHERE e.tenant_id=$1 AND (e.event_type<>'job.below_margin' OR $7::boolean) AND($5::uuid IS NOT NULL OR NOT EXISTS(SELECT FROM member_notification_preferences n
   WHERE n.tenant_id=e.tenant_id AND n.member_id=$2 AND NOT n.show_in_feed AND n.event_type IN(e.event_type,'type/'||v.object_type)))
 AND($6::uuid IS NULL OR (e.happened_at,e.id)<(SELECT a.happened_at,a.id FROM audit_events a WHERE a.tenant_id=$1 AND a.id=$6 AND a.object_id=$5 AND a.object_type=$4))
 ORDER BY e.happened_at DESC,e.id DESC LIMIT 100`,[...args,history&&i.after?uuid(i.after):null,readsProfitFlags(p)])).rows;
 return rows.map(r=>clean(r,grantedScope(p.grants,'pricing','read')));
}
export async function activityPreferences(db:PoolClient,p:TrustedPolicyContext){
 const scopes=capabilities(p,'OPS125');const rows=(await db.query<{event_type:string;show_in_feed:boolean}>('SELECT event_type,show_in_feed FROM member_notification_preferences WHERE tenant_id=$1 AND member_id=$2',[p.account.id,p.principal.id])).rows;
 return Object.keys(scopes).map(type=>({type,visible:rows.find(row=>row.event_type==='type/'+type)?.show_in_feed??true}));
}
export async function setActivityPreference(db:PoolClient,p:TrustedPolicyContext,type:string,visible:boolean){
 const scopes=capabilities(p,'OPS125');if(!Object.hasOwn(scopes,subject(type)))stop('forbidden','This activity type is unavailable.');
 await db.query('INSERT INTO member_notification_preferences(tenant_id,member_id,event_type,show_in_feed) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,member_id,event_type) DO UPDATE SET show_in_feed=excluded.show_in_feed',[p.account.id,p.principal.id,'type/'+type,visible]);
 return {type,visible};
}
