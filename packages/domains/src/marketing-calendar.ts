import type {PoolClient} from 'pg';
import {randomUUID} from 'node:crypto';
import {retentionGuard,retentionNow} from './retention-core.ts';
import {fail,label,fieldCommand,uuid,type FieldRecordContext} from './field-records-access.ts';
import {currentBrand,marketingCopy,type ContentChannel} from './marketing-brand.ts';
import {socialAccounts,saveSocialPost,scheduleSocial,type PostPhoto} from './marketing-social.ts';
import {saveCampaign,decideCampaign} from './retention-campaigns.ts';
const frequencies=['reduced','steady','increased'] as const;type Frequency=(typeof frequencies)[number];
type Focus={id:string;name:string;revision:number;emailFrequency:Frequency;socialFrequency:Frequency;priorityIds:string[];services:string[]};
export async function focusLines(db:PoolClient,c:FieldRecordContext){retentionGuard(c,'AP-045','read');return (await db.query<Focus>(`SELECT l.id,l.name,l.revision,l.email_frequency AS "emailFrequency",l.social_frequency AS "socialFrequency",
 coalesce(array_agg(p.service_id ORDER BY p.rank) FILTER(WHERE p.id IS NOT NULL),'{}') AS "priorityIds",coalesce(array_agg(c.name ORDER BY p.rank) FILTER(WHERE p.id IS NOT NULL),'{}') AS services
 FROM marketing_focus_lines l LEFT JOIN marketing_priorities p ON(p.tenant_id,p.line_id)=(l.tenant_id,l.id) LEFT JOIN services s ON(s.tenant_id,s.id)=(p.tenant_id,p.service_id) LEFT JOIN catalog_items c ON(c.tenant_id,c.id)=(s.tenant_id,s.catalog_item_id)
 WHERE l.tenant_id=$1 GROUP BY l.tenant_id,l.id ORDER BY l.name,l.id`,[c.actor.tenantId])).rows;}
export async function focusServices(db:PoolClient,c:FieldRecordContext){retentionGuard(c,'AP-045','read');return (await db.query('SELECT s.id,c.name FROM services s JOIN catalog_items c ON(c.tenant_id,c.id)=(s.tenant_id,s.catalog_item_id) WHERE s.tenant_id=$1 ORDER BY c.name,s.id',[c.actor.tenantId])).rows;}
export async function saveFocus(db:PoolClient,c:FieldRecordContext,i:{id?:string;commandId:string;expectedRevision:number;name:string;emailFrequency:Frequency;socialFrequency:Frequency;priorityIds:string[]}){
 retentionGuard(c,'AP-045','write');retentionGuard(c,'AP-046','write');
 const name=label(i.name,100),t=c.actor.tenantId;if(!frequencies.includes(i.emailFrequency)||!frequencies.includes(i.socialFrequency)||!Array.isArray(i.priorityIds)||i.priorityIds.length>3||new Set(i.priorityIds).size!==i.priorityIds.length)fail('INVALID_INPUT','Choose a frequency and up to three different services per business line.');
 const services=i.priorityIds.map(uuid);if((await db.query("SELECT id FROM services WHERE tenant_id=$1 AND id=ANY($2::uuid[])",[t,services])).rowCount!==services.length)fail('NOT_FOUND','Choose services from this business.');
 return fieldCommand(db,c,i.commandId,'marketing.focus',i,async()=>{const id=i.id?uuid(i.id):randomUUID(),r=i.id?await db.query('UPDATE marketing_focus_lines SET name=$4,email_frequency=$5,social_frequency=$6,revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND revision=$3 RETURNING revision',[t,id,i.expectedRevision,name,i.emailFrequency,i.socialFrequency]):i.expectedRevision===0?await db.query('INSERT INTO marketing_focus_lines(tenant_id,id,name,email_frequency,social_frequency) VALUES($1,$2,$3,$4,$5) RETURNING revision',[t,id,name,i.emailFrequency,i.socialFrequency]):null;if(!r?.rowCount)fail('CONFLICT','Business line changed. Refresh it before saving.');
 await db.query('DELETE FROM marketing_priorities WHERE tenant_id=$1 AND line_id=$2',[t,id]);for(const [idx,s] of services.entries())await db.query('INSERT INTO marketing_priorities(tenant_id,line_id,service_id,rank) VALUES($1,$2,$3,$4)',[t,id,s,idx+1]);return {id,revision:r.rows[0].revision};});
}
function quarterRange(day:string){if(!/^\d{4}-(01|04|07|10)-01$/.test(day))fail('INVALID_INPUT','Choose a quarter beginning in January, April, July or October.');const start=new Date(day+'T12:00:00Z'),end=new Date(start);end.setUTCMonth(end.getUTCMonth()+3);return {start,end};}
export async function generateQuarter(db:PoolClient,c:FieldRecordContext,i:{commandId:string;quarter:string;lineId:string;idea?:string}){
 retentionGuard(c,'AP-041','write');retentionGuard(c,'AP-042','write');const t=c.actor.tenantId,{start,end}=quarterRange(i.quarter),line=(await focusLines(db,c)).find(l=>l.id===uuid(i.lineId));if(!line)fail('NOT_FOUND','Business line unavailable.');
 const now=await retentionNow(db);if(end<=now)fail('INVALID_INPUT','Choose a current or upcoming quarter.');
 const accounts=await socialAccounts(db,c),social=[...new Set(accounts.map(a=>a.channel as ContentChannel))],brand=await currentBrand(db,t);
 const seasonIndex=start.getUTCMonth()/3,tenant=(await db.query('SELECT country,timezone,display_name FROM tenants WHERE id=$1',[t])).rows[0];
 const season=(tenant.country==='AU'||tenant.country==='NZ'?['summer','autumn','winter','spring']:['winter','spring','summer','autumn'])[seasonIndex];
 const services=line.services.length?line.services:[line.name];
 return fieldCommand(db,c,i.commandId,'marketing.quarter',i,async()=>{
  const plan=randomUUID(),rev=(await db.query('SELECT coalesce(max(revision),0)+1 rev FROM marketing_plans WHERE tenant_id=$1 AND line_id=$2 AND quarter_start=$3',[t,line.id,i.quarter])).rows[0].rev;
  // Regeneration keeps scheduled or approved work and replaces only suggestions from earlier plan revisions.
  await db.query("UPDATE marketing_activities a SET status='cancelled',version=version+1 FROM marketing_plans p WHERE(a.tenant_id,a.plan_id)=(p.tenant_id,p.id) AND p.tenant_id=$1 AND p.line_id=$2 AND p.quarter_start=$3 AND a.status='suggested'",[t,line.id,i.quarter]);
  await db.query('INSERT INTO marketing_plans(tenant_id,id,quarter_start,line_id,revision,generation_context) VALUES($1,$2,$3,$4,$5,$6)',[t,plan,i.quarter,line.id,rev,{season,market:tenant.country,services,idea:i.idea??null,email:line.emailFrequency,social:line.socialFrequency}]);
  const frequency={reduced:1,steady:2,increased:3},kinds:ContentChannel[]=[...Array(frequency[line.emailFrequency]).fill('email'),...Array(social.length?frequency[line.socialFrequency]*2:0).fill('').map((_,idx)=>social[idx%social.length])];
  const earliest=Math.max(start.getTime(),now.getTime()+3600000);
  let count=0;
  for(const [n,ch] of kinds.entries()){
   const due=new Date(earliest+(end.getTime()-earliest)*(n+1)/(kinds.length+1));if(due>=end)continue;
   const prompt=i.idea?label(i.idea,600)+' · '+services[n%services.length]:'Plan your '+services[n%services.length].toLowerCase()+' service for '+season;
   const copy=await marketingCopy(t,ch,prompt,brand,[{label:'Business line',value:line.name},{label:'Country',value:tenant.country}]);
   await db.query("INSERT INTO marketing_activities(tenant_id,plan_id,channel,idea,due_at,status,generation_prompt,brand_version_id) VALUES($1,$2,$3,$4,$5,'suggested',$6,$7)",[t,plan,ch,copy,due,prompt,brand.id]);count++;
  }
  return {id:plan,revision:rev,count};
 });
}
export async function activities(db:PoolClient,c:FieldRecordContext,quarter:string){
 retentionGuard(c,'AP-044','read');quarterRange(quarter);
 return (await db.query(`SELECT a.id,a.plan_id AS "planId",l.name AS "line",l.id AS "lineId",a.channel,a.idea AS body,a.version AS revision,a.status,a.post_id AS "postId",a.campaign_id AS "campaignId",
 to_char(a.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "dueAt" FROM marketing_activities a JOIN marketing_plans p ON(p.tenant_id,p.id)=(a.tenant_id,a.plan_id) JOIN marketing_focus_lines l ON(l.tenant_id,l.id)=(p.tenant_id,p.line_id)
 WHERE p.tenant_id=$1 AND p.quarter_start=$2 AND a.status<>'cancelled' ORDER BY a.due_at,a.id`,[c.actor.tenantId,quarter])).rows;
}
export interface ActivityInput{commandId:string;id:string;expectedRevision:number;action:'approve'|'decline'|'update'|'remove';body?:string;dueAt?:string;accountId?:string;photos?:PostPhoto[];approvePhotoUsage?:boolean}
export async function changeActivity(db:PoolClient,c:FieldRecordContext,i:ActivityInput){
 const t=c.actor.tenantId;retentionGuard(c,i.action==='approve'||i.action==='decline'?'AP-043':'AP-044','write');
 return fieldCommand(db,c,i.commandId,'marketing.activity',i,async()=>{const a=(await db.query('SELECT a.* FROM marketing_activities a WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[t,uuid(i.id)])).rows[0];if(!a||a.version!==i.expectedRevision||!['suggested','draft','declined'].includes(a.status))fail('CONFLICT','Refresh the editable activity.');
  const body=i.body?label(i.body,9000):a.idea,due=i.dueAt?new Date(i.dueAt):a.due_at;
  if(!Number.isFinite(due.getTime())||!['approve','decline','update','remove'].includes(i.action))fail('INVALID_INPUT','Check the date and action.');
  let status=i.action==='decline'?'declined':i.action==='remove'?'cancelled':'draft',post=null,campaign=null;
  if(i.action==='approve'){if(due<await retentionNow(db))fail('INVALID_INPUT','Move the activity to a future date before approval.');status='scheduled';
   if(a.channel==='email'){const d=await saveCampaign(db,c,{commandId:randomUUID(),expectedRevision:0,name:a.generation_prompt?.slice(0,120)??'Marketing calendar',subject:body.split(/[.!?\n]/)[0].slice(0,160)||'News from our team',body,filters:[],includeIds:[],excludeIds:[]});campaign=d.id;await decideCampaign(db,c,{commandId:randomUUID(),campaignId:d.id,expectedRevision:1,approve:true,scheduledAt:due.toISOString()});}
   else{const dest=(await socialAccounts(db,c)).find(x=>x.id===i.accountId&&x.channel===a.channel);if(!dest)fail('INVALID_INPUT','Choose a connected account for this channel.');
    const d=await saveSocialPost(db,c,{commandId:randomUUID(),expectedRevision:0,accountId:dest.id,body,photos:i.photos??[],approvePhotoUsage:i.approvePhotoUsage??false});post=d.id;await scheduleSocial(db,c,{commandId:randomUUID(),id:post,expectedRevision:d.revision,scheduledAt:due.toISOString(),cancel:false});}
  }
  await db.query("UPDATE marketing_activities SET status=$3,idea=$4,due_at=$5,approved_by=$6,approved_at=CASE WHEN $6::uuid IS NOT NULL THEN statement_timestamp() END,campaign_id=$7,post_id=$8,version=version+1,generation_prompt=CASE WHEN $9 THEN NULL ELSE generation_prompt END WHERE tenant_id=$1 AND id=$2",[t,i.id,status,body,due,i.action==='approve'?c.actor.memberId:null,campaign,post,Boolean(i.body)]);return {id:i.id,revision:a.version+1};
 });
}
