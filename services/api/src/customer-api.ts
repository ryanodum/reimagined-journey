import { crewContext, authorizeAssignment, newJobTarget } from '../../../packages/domains/src/jobs-access.ts';
import { grantedScope } from '../../../packages/policy/src/facts.ts';
import { geocodeAddress } from '../../../packages/connectors/src/places.ts';
import { createHash, randomUUID } from 'node:crypto';
import { postalAddress } from '../../../packages/domains/src/postal-address.ts';
import { staffClientDirectory } from '../../../packages/domains/src/staff-directory.ts';
import { GraphQLError } from 'graphql';
import type { FastifyInstance,FastifyRequest } from 'fastify';
import type { GraphQLResolveInfo } from 'graphql';
import type { PoolClient } from 'pg';
import { authorize,authorizeNamed } from '../../../packages/policy/src/index.ts';
import type { FieldClass,PolicyRequest,Target } from '../../../packages/policy/src/types.ts';
import type { IdentityPrincipal } from '../../../packages/domains/src/identity.ts';
import * as crm from '../../../packages/domains/src/crm.ts';
import * as intake from '../../../packages/domains/src/intake.ts';
import { issueHubInvitation,startHubPreview,HubError } from '../../../packages/domains/src/client-hub.ts';
import * as booking from '../../../packages/domains/src/booking.ts';
import { IntakeError } from '../../../packages/domains/src/intake-validation.ts';
import { withStaffContext } from './staff-context.ts';
import type { ApiContext } from './staff-context.ts';

type Subject='tenant'|'collection'|'new'|'client'|'clients'|'request';
type StaffCommand<I,O>=(db:PoolClient,actor:IdentityPrincipal,input:I)=>Promise<O>;
interface Procedure {
  feature:string; named?:string; target:Subject; write:boolean; fields:string[]; inputs:string[];
}
const summary=['id','displayName','kind','lifecycle','archived','revision','leadSourceId','billingAddress'];
const contact=['id','revision','displayName','roleLabel','billingContact','hubAccess','emailAllowed','smsAllowed','methods'];
const property=['id','archivedAt','revision','clientId','label','addressLine','city','region','postalCode','countryCode','latitude','longitude','contactIds'];
const service=['id','name','unitPriceMinor','currency','durationMinutes','quantityAllowed','published'];
const published=['formId','version','token'];
const confirmation=['requestId','status','jobId','visitId','assessmentId','scheduleItemId','startsAt','endsAt','timezone'];
const requestList=['id','summary','status','clientId','propertyId','createdAt','duplicateCandidateCount'];
const requestDetail=[...requestList,'answers','uploads','duplicateCandidateIds','duplicateCandidates','questionLabels','formId','conversion','schedulingForms','hasServices'];
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function validId(value:unknown):string {
  if(typeof value!=='string'||!uuid.test(value)) throw new IntakeError('INVALID_INPUT','A UUID is required.');
  return value;
}

async function targets(db:PoolClient,actor:IdentityPrincipal,subject:Subject,input:object):Promise<Target[]> {
  const tenantId=actor.tenantId;
  const ids=input as {clientId?:unknown;clientIds?:unknown;requestId?:unknown};
  if(subject==='tenant' || subject==='collection') return [{id:tenantId,tenantId,collection:subject==='collection'}];
  if(subject==='new') return [{id:actor.memberId,tenantId,ownerId:actor.memberId}];
  if(subject==='client' || subject==='clients') {
    const candidates=subject==='client'?[ids.clientId]:ids.clientIds;
    if(!Array.isArray(candidates)||!candidates.length||candidates.length>10500) throw new IntakeError('INVALID_INPUT','Supply 1 to 10,500 clients.');
    const keys=[...new Set(candidates.map(validId))];
    if(subject==='client') {
      const id=keys[0];
      return [{id,tenantId,customerId:id,...await crm.clientPolicyTarget(db,actor,id)}];
    }
    // Resolve a bulk operation in one query, including only this actor's qualifying
    // assignments. Every requested ID must resolve and receive its own allow decision.
    const {rows}=await db.query<{id:string;ownerId:string|null;direct:boolean;crewIds:string[]}>(`
      SELECT c.id,c.created_by AS "ownerId",
        EXISTS (SELECT FROM crm_client_families f JOIN jobs j ON (j.tenant_id,j.client_id)=(f.tenant_id,f.client_id) JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id)
          JOIN schedule_assignments a ON (a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
          WHERE f.tenant_id=c.tenant_id AND f.canonical_id=c.id AND a.member_id=$3) AS direct,
        ARRAY(SELECT DISTINCT a.crew_id FROM crm_client_families f JOIN jobs j ON (j.tenant_id,j.client_id)=(f.tenant_id,f.client_id) JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id)
          JOIN schedule_crews a ON (a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
          JOIN fsm.current_crew_memberships m ON (m.tenant_id,m.crew_id)=(a.tenant_id,a.crew_id)
          WHERE f.tenant_id=c.tenant_id AND f.canonical_id=c.id AND m.member_id=$3) AS "crewIds"
      FROM clients c WHERE c.tenant_id=$1 AND c.id=ANY($2::uuid[])`,[tenantId,keys,actor.memberId]);
    if(rows.length!==keys.length) throw new IntakeError('NOT_FOUND','One or more clients are unavailable.');
    return rows.map(row=>({id:row.id,tenantId,ownerId:row.ownerId??undefined,memberIds:row.direct?[actor.memberId]:[],
      crewIds:row.crewIds}));
  }
  return [await intake.requestScopeTarget(db,tenantId,validId(ids.requestId))];
}
function requested(info:GraphQLResolveInfo):string[] {
  const names=new Set<string>(),seen=new Set<string>();
  function add(selection:NonNullable<typeof info.fieldNodes[0]['selectionSet']>) {
    for(const field of selection.selections) {
      if(field.kind==='Field') names.add(field.name.value);
      else if(field.kind==='InlineFragment') add(field.selectionSet);
      else if(!seen.has(field.name.value)) { seen.add(field.name.value);add(info.fragments[field.name.value].selectionSet); }
    }
  }
  for(const node of info.fieldNodes) if(node.selectionSet) add(node.selectionSet);
  names.delete('__typename');
  return [...names];
}
function staff<I extends object,O>(op:Procedure,action:StaffCommand<I,O>) {
  return async (_:unknown,args:I|{input:I},ctx:ApiContext,info:GraphQLResolveInfo) => {
    const input:I='input' in args?args.input:args;
    try {
      return await withStaffContext(ctx,op.named === 'createClient' ? 'crm-command' : op.write,async(db,policy)=>{
        const selected=requested(info);
        const fieldClasses: Record<string,FieldClass> = Object.fromEntries(op.fields.map(f=>[f,f==='unitPriceMinor'?'price':'internal']));
        const crew=await db.query<{crew_id:string}>('SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',[ctx.actor.tenantId,ctx.actor.memberId]);
        const currentPolicy={...policy,principal:{...policy.principal,crewIds:crew.rows.map(r=>r.crew_id)}};
        for(const target of await targets(db,ctx.actor,op.target,input)) {
          const req:PolicyRequest={surface:'api',operation:op.write?'write':'read',featureId:op.feature,
            target:{...target,fields:fieldClasses,allowedInputs:op.inputs},inputFields:Object.keys(input),requestedFields:selected};
          const decision=op.named?authorizeNamed(currentPolicy,op.named,req):authorize(currentPolicy,req);
          if(!decision.allowed||decision.fields.length!==selected.length||op.target==='tenant'&&decision.scope!=='all') {
            throw new IntakeError('FORBIDDEN','You do not have access to this operation or field.');
          }
        }
        if(op.named==='createClient' && 'serviceAddress' in input && input.serviceAddress) {
          const [target]=await targets(db,ctx.actor,'new',input);
          if(!authorize(currentPolicy,{surface:'api',operation:'write',featureId:'OPS006',target}).allowed)
            throw new IntakeError('FORBIDDEN','You do not have access to create a service property.');
        }
        return action(db,ctx.actor,input);
      });
    } catch(error) {
      if(error instanceof IntakeError || error instanceof HubError || error instanceof booking.BookingError || error instanceof crm.CrmError) {
        throw new GraphQLError(error.message,{extensions:{code:error.code}});
      }
      throw error;
    }
  };
}
function op(feature:string,target:Subject,inputs:string[],fields:string[],write=false,named?:string):Procedure {
  return {feature,target,inputs,fields,write,named};
}
const resolveAddress = (parent:{billingAddress?: Record<string,string|null>|null}) => postalAddress(parent.billingAddress ?? null);
export const officeCustomerSchema = `
 input FirstPropertyInput {addressLine:String!,city:String!,countryCode:String!,region:String,postalCode:String}
 extend type CrmHistoryRow {href:String}
 extend input CreateClientInput {serviceAddress:FirstPropertyInput}
 input OfficeBookingInput {requestId:ID!,commandId:ID!,target:String!,startsAt:String!,memberId:ID!}
 extend type Mutation {bookOfficeRequest(input:OfficeBookingInput!):BookingConfirmation!}
 extend type Query {officeClientSummary(clientId:ID!):Answers!}
`;
export const customerResolvers={
  ClientSummary:{billingAddress:resolveAddress}, ClientDetail:{billingAddress:resolveAddress},
  Query:{
    async bookingRadiusCenter(_:unknown, address:{line:string;city:string;region?:string;postalCode?:string}, ctx:ApiContext) {
      const country = await withStaffContext(ctx,true,async(db,policy)=>{
        if (!['owner','admin'].includes(ctx.actor.roleKey) || !authorize(policy,{
          featureId:'OPS023',surface:'api',operation:'write',target:{id:ctx.actor.tenantId,tenantId:ctx.actor.tenantId}
        }).allowed) throw new GraphQLError('Form settings unavailable.',{extensions:{code:'FORBIDDEN'}});
        return policy.account.country;
      });
      if (!address.line.trim() || !address.city.trim() || Object.values(address).some(s=>s && s.length>255))
        throw new GraphQLError('Enter a street address and city.');
      const session=randomUUID();
      const result=await geocodeAddress({tenantId:ctx.actor.tenantId,actorGrantId:ctx.actor.memberId,connectionId:'staff-places',
        idempotencyKey:session,correlationId:session,deadline:new Date(Date.now()+8000).toISOString()},{...address,country},session);
      if (!result.point) throw new GraphQLError('No exact match. Check the address or enter the center coordinates.');
      return result.point;
    },
    officeClientSummary: (_:unknown,{clientId}:{clientId:string},ctx:ApiContext)=>withStaffContext(ctx,false,async(db,p)=>{
      const policy=(await crewContext(db,{actor:ctx.actor,policy:p})).policy;
      const [target]=await targets(db,ctx.actor,'client',{clientId});
      if(!authorize(policy,{featureId:'OPS004',operation:'read',surface:'api',target}).allowed)
        throw new GraphQLError('Customer history unavailable.',{extensions:{code:'FORBIDDEN'}});
      const scope=await crm.crmPermission(db,ctx.actor,'clients','read');
      await crm.requireClientScope(db,ctx.actor,scope,validId(clientId));
      const can = (resource:string)=>grantedScope(p.grants,resource,'read')==='all';
      const rows=(await db.query(`SELECT
        min(h.occurred_at) FILTER(WHERE h.kind='visit' AND h.state NOT IN('completed','cancelled') AND h.occurred_at>=now()) AS "nextVisit",
        max(h.occurred_at) FILTER(WHERE h.kind='visit' AND h.state='completed') AS "lastService",
        count(*) FILTER(WHERE h.kind='quote' AND h.state IN('draft','awaiting_response','changes_requested'))::int AS "openQuotes"
        FROM crm_history_rows h JOIN crm_client_families f ON (f.tenant_id,f.client_id)=(h.tenant_id,h.client_id)
        WHERE f.tenant_id=$1 AND f.canonical_id=$2 AND h.kind=ANY($3::text[])`,[ctx.actor.tenantId,clientId,
          [...(can('visits')?['visit']:[]),...(can('quotes')?['quote']:[])]] )).rows[0];
      return {nextVisit:rows.nextVisit,lastService:rows.lastService,openQuotes:can('quotes')?rows.openQuotes:null};
    }),
    clientActions:async(_:unknown,{clientId}:{clientId:string},ctx:ApiContext)=>withStaffContext(ctx,false,async(db,policy)=>{
      const [target]=await targets(db,ctx.actor,'client',{clientId});
      const crew=await db.query<{crew_id:string}>('SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',[ctx.actor.tenantId,ctx.actor.memberId]);
      const active={...policy,principal:{...policy.principal,crewIds:crew.rows.map(r=>r.crew_id)}};
      if(!authorize(active,{featureId:'OPS001',surface:'api',operation:'read',target}).allowed) {
        throw new GraphQLError('Client unavailable.',{extensions:{code:'FORBIDDEN'}});
      }
      const available:string[]=[];
      for(const [name,feature] of Object.entries({editClient:'OPS001',createProperty:'OPS006',updateProperty:'OPS008',createClientContact:'OPS003',
        updateClientContact:'OPS003',setContactMethods:'OPS002',assignPropertyContact:'OPS007',bulkTagClients:'OPS013',setClientArchived:'OPS014',convertLead:'OPS010',
        recordInquiry:'OPS022',issueHubInvitation:'OPS003',startHubPreview:'CC-007'})) {
        const commandTarget=name==='recordInquiry'?{tenantId:ctx.actor.tenantId,id:ctx.actor.memberId,ownerId:ctx.actor.memberId}:target;
        const command={surface:'ui' as const,operation:'write' as const,featureId:feature,target:commandTarget};
        // Advisory until the mutation rechecks the actual record and locked transition.
        const checked={...active,evidence:{transition:{current:'preview',expected:'preview',permitted:true}}};
        const decision=name==='editClient'?authorizeNamed(checked,name,command):authorize(checked,command);
        if(decision.allowed) available.push(name);
      }
      return available;
    }),
    staffClientDirectory: (_:unknown,input:Parameters<typeof staffClientDirectory>[2],ctx:ApiContext)=>
      withStaffContext(ctx,false,(db,p)=>staffClientDirectory(db,p,input)),
    clientDirectory:staff(op('OPS001','collection',['search','archived','limit','afterId','tag'],summary),crm.clientDirectory),
    clientDetail:staff(op('OPS001','client',['clientId','includeArchivedProperties'],[...summary,'properties','contacts','tags','attributions']),crm.clientDetail),
    duplicateCandidates:staff(op('OPS001','collection',['email','phone'],summary),crm.duplicateCandidates),
    leadSources:staff(op('OPS001','collection',[],['id','name','origin'],false,'leadSources'),crm.leadSources),
    intakeRequests:staff(op('OPS022','collection',['limit','afterId','bucket'],requestList,false,'intakeRequests'),intake.listIntakeRequests),
    requestSchedulingSlots:staff(op('OPS022','request',['requestId','formId','fromDay','assessment'],[],false,'intakeRequest'),
      (db,a,i:Parameters<typeof booking.requestSchedulingSlots>[2])=>booking.requestSchedulingSlots(db,a.tenantId,i)),
    intakeRequest:staff(op('OPS022','request',['requestId'],requestDetail,false,'intakeRequest'),
      (db,actor,i:{requestId:string})=>intake.getIntakeRequest(db,actor,i.requestId)),
    bookableServices:staff(op('OPS029','tenant',['formId'],service,false,'bookableServices'),
      (db,a,i:{formId?:string})=>booking.listBookableServices(db,a.tenantId,i.formId)),
    bookingConfirmation:staff(op('OPS036','request',['requestId'],confirmation),
      (db,a,i:{requestId:string})=>booking.bookingConfirmation(db,a.tenantId,i.requestId))
  },
  Mutation:{
    issueHubInvitation:staff(op('OPS003','client',['clientId','contactId'],['accepted'],true),issueHubInvitation),
    startHubPreview:staff(op('CC-007','client',['clientId','contactId'],['sessionToken','expiresAt','preview'],true),startHubPreview),
    bookOfficeRequest: (_:unknown,{input}:{input:{requestId:string;commandId:string;target:string;startsAt:string;memberId:string}},ctx:ApiContext)=>
      withStaffContext(ctx,true,async(db,policy)=>{
        const {actor}=ctx, t=actor.tenantId, req=validId(input.requestId), tech=validId(input.memberId);
        if(!['job','assessment'].includes(input.target) || !Number.isFinite(Date.parse(input.startsAt)) ||
          !/(Z|[+-]\d{2}:\d{2})$/i.test(input.startsAt)) throw new GraphQLError('Choose a valid appointment.');
        const context=await crewContext(db,{actor,policy}), target=await intake.requestScopeTarget(db,t,req);
        const assessment=input.target==='assessment';
        const decision=authorize(context.policy,{target,featureId:assessment?'OPS035':'OPS034',operation:'write',surface:'api'});
        if(!decision.allowed) throw new GraphQLError('Request booking unavailable.');
        await authorizeAssignment(db,context,target,[tech]);
        const key=validId(input.commandId);
        const receipt={...input,requestId:key,sourceRequestId:req};
        return crm.crmMutation(db,actor,'request.office_booking',receipt,'request',req,async()=>{
          const record=(await db.query(`SELECT r.client_id,r.property_id,r.summary,r.status,t.timezone,
            ($3::timestamptz AT TIME ZONE t.timezone)::date::text AS day
            FROM requests r JOIN tenants t ON t.id=r.tenant_id WHERE r.tenant_id=$1 AND r.id=$2 FOR UPDATE OF r`,[t,req,input.startsAt])).rows[0];
          if(!record?.property_id || !['new','assessed'].includes(record.status)) throw new GraphQLError('Choose an open request with a service property.');
          if(!(await db.query("SELECT FROM members WHERE tenant_id=$1 AND id=$2 AND state='active'",[t,tech])).rowCount)
            throw new GraphQLError('Technician unavailable.');
          const duration=(await db.query(`SELECT coalesce(sum(quantity*unit_duration_minutes),60)::int minutes,
            coalesce(bool_and(r.currency=t.currency),true) compatible FROM requested_services r
            JOIN tenants t ON t.id=r.tenant_id WHERE r.tenant_id=$1 AND r.request_id=$2`,[t,req])).rows[0];
          if(!assessment && !duration.compatible) throw new GraphQLError('Request prices must use the account currency.');
          const minutes=assessment ? 60 : duration.minutes;
          const item=(await db.query(`INSERT INTO schedule_items(tenant_id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state)
            VALUES($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz+make_interval(mins=>$7),$7,$8,'open') RETURNING id`,
            [t,assessment?'assessment':'visit',record.summary,record.property_id,record.day,input.startsAt,minutes,record.timezone])).rows[0].id;
          try {
            await db.query('INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',[t,item,tech]);
          } catch(error) {
            if ((error as {code?:string}).code==='23P01') throw new GraphQLError('This technician already has an appointment at that time.');
            throw error;
          }
          if(assessment) {
            await db.query(`INSERT INTO assessments(tenant_id,request_id,assigned_to,starts_at,ends_at,status,schedule_item_id)
              SELECT tenant_id,$3,$4,starts_at,ends_at,'scheduled',id FROM schedule_items WHERE tenant_id=$1 AND id=$2`,[t,item,req,tech]);
          } else {
            await newJobTarget(db,context,record.client_id);
            await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[t+'/job-number']);
            const job=(await db.query(`INSERT INTO jobs(tenant_id,client_id,property_id,request_id,created_by,job_number,kind,title,status,currency,starts_on)
              SELECT id,$2,$3,$4,$5,(SELECT coalesce(max(job_number),0)+1 FROM jobs WHERE tenant_id=$1),'one_off',$6,'active',currency,$7
              FROM tenants WHERE id=$1 RETURNING id`,[t,record.client_id,record.property_id,req,actor.memberId,record.summary,record.day])).rows[0];
            await db.query(`INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,tax_code)
              SELECT r.tenant_id,$3,row_number() OVER(ORDER BY s.slot)-1,coalesce(r.service_name,c.name),r.quantity,r.unit_price_minor,
                c.unit_cost_minor,CASE WHEN c.taxable THEN 'taxable' ELSE 'exempt' END
              FROM requested_services r JOIN services s ON(s.tenant_id,s.id)=(r.tenant_id,r.service_id)
              JOIN catalog_items c ON(c.tenant_id,c.id)=(s.tenant_id,s.catalog_item_id) WHERE r.tenant_id=$1 AND r.request_id=$2`,[t,req,job.id]);
            await db.query('INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,1)',[t,job.id,item]);
            await db.query(`INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
              VALUES($1,'job.created','job',$2,1,$3,$4)`,[t,job.id,{jobId:job.id,clientId:record.client_id,revision:1},key]);
          }
          await db.query('UPDATE requests SET status=$3 WHERE tenant_id=$1 AND id=$2',[t,req,assessment?'scheduled':'converted']);
          const result=await booking.bookingConfirmation(db,t,req);
          await db.query(`INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
            VALUES($1,'booking.confirmed','schedule_item',$2,1,$3,$4)`,[t,result.scheduleItemId,{bookingId:req,itemId:result.scheduleItemId,revision:1},key]);
          return result;
        });
      }).catch(error => {
        if (error instanceof crm.CrmError || error instanceof IntakeError || error instanceof booking.BookingError)
          throw new GraphQLError(error.message,{extensions:{code:error.code}});
        throw error;
      }),
    createClient:staff(op('OPS001','new',['requestId','displayName','kind','lifecycle','contact','leadSourceId','attribution','billingAddress','serviceAddress'],summary,true,'createClient'),
      async(db,actor,input:crm.CreateClientInput & {serviceAddress?:crm.PropertyInput})=>{
        const result=await crm.createClient(db,actor,input);
        if(input.serviceAddress) {
          const hash=createHash('sha256').update('first-property/'+input.requestId).digest('hex');
          const requestId=[hash.slice(0,8),hash.slice(8,12),hash.slice(12,16),hash.slice(16,20),hash.slice(20,32)].join('-');
          await crm.createProperty(db,actor,{...input.serviceAddress,clientId:result.id,requestId});
        }
        return result;
      }),
    editClient:staff(op('OPS001','client',['requestId','clientId','expectedRevision','displayName','kind','leadSourceId','billingAddress'],summary,true,'editClient'),crm.editClient),
    createClientContact:staff(op('OPS003','client',['requestId','clientId',...contact.filter(k=>!['id','revision'].includes(k))],contact,true),crm.createClientContact),
    createProperty:staff(op('OPS006','client',['requestId',...property.filter(k=>!['id','archivedAt','revision','contactIds'].includes(k))],property,true),crm.createProperty),
    updateProperty:staff(op('OPS008','client',['requestId','propertyId','expectedRevision',...property.filter(k=>!['id','archivedAt','revision','contactIds'].includes(k))],property,true),crm.updateProperty),
    updateClientContact:staff(op('OPS003','client',['requestId','clientId','contactId','expectedRevision',...contact.filter(k=>!['id','revision'].includes(k))],contact,true),crm.updateClientContact),
    recordInquiry:staff(op('OPS022','new',['commandId','clientId','propertyId','summary'],['id'],true),intake.recordInquiry),
    setContactMethods:staff(op('OPS002','client',['requestId','clientId','contactId','methods'],contact,true),crm.setContactMethods),
    assignPropertyContact:staff(op('OPS007','client',['requestId','clientId','contactId','propertyId','billingContact'],[],true),crm.assignPropertyContact),
    convertLead:staff(op('OPS010','client',['requestId','clientId'],summary,true),crm.convertLead),
    saveLeadSource:staff(op('OPS011','tenant',['requestId','name'],['id','name','origin'],true),crm.saveLeadSource),
    setClientArchived:staff(op('OPS014','client',['requestId','clientId','archived','expectedRevision'],summary,true),crm.setClientArchived),
    archiveProperty:staff(op('OPS008','client',['requestId','clientId','propertyId','expectedRevision'],property,true),crm.archiveProperty),
    restoreProperty:staff(op('OPS008','client',['requestId','clientId','propertyId','expectedRevision'],property,true),crm.restoreProperty),
    bulkTagClients:staff(op('OPS013','clients',['requestId','clientIds','add','remove'],[],true),crm.bulkTagClients),
    publishBookingForm:staff(op('OPS023','tenant',['commandId','formId','expectedVersion','name','slug','bookingType','approvalRequired','accentColor','logoUpload','timezone','pages','serviceIds','serviceArea','serviceRadius','allowedPostalCodes','workWindows','leadMinutes','slotIntervalMinutes','isDefault','visibleInHub'],published,true),intake.publishIntakeForm),
    setBookableService:staff(op('OPS029','tenant',['commandId','serviceId','name','description','unitPriceMinor','durationMinutes','quantityAllowed','published'],service,true),
      (db,a,i:booking.ServiceInput)=>booking.setBookableService(db,a.tenantId,i)),
    convertRequest:staff(op('OPS034','request',['requestId','target','startsAt','memberId','commandId','formId'],['requestId','targetId','target'],true),intake.convertIntakeRequest),
    reviewIntakeRequest:staff(op('OPS027','request',['requestId','action','candidateClientId'],['id','status'],true),intake.reviewIntakeRequest),
    scheduleAssessment:staff(op('OPS035','request',['requestId','commandId','startsAt','memberId','formId'],confirmation,true),
      (db,a,i:booking.BookingCommand)=>booking.scheduleAssessment(db,a.tenantId,i)),
    reviewAssessmentBooking:staff(op('OPS027','request',['requestId','commandId','approve'],confirmation,true),
      (db,a,i:Parameters<typeof booking.reviewAssessmentBooking>[2])=>booking.reviewAssessmentBooking(db,a.tenantId,i)),
    completeAssessment:staff(op('OPS035','request',['requestId','commandId'],confirmation,true),
      (db,a,i:Parameters<typeof booking.completeAssessment>[2])=>booking.completeAssessment(db,a.tenantId,i))
  }
};


export function registerStaffAttachmentsAndNotices(app:FastifyInstance,session:(request:FastifyRequest)=>Promise<ApiContext>) {
  const params={type:'object',additionalProperties:false,required:['requestId','assetId'],properties:{
    requestId:{type:'string',format:'uuid'},assetId:{type:'string',format:'uuid'}
  }};
  app.get<{Params:{requestId:string;assetId:string}}>('/v1/requests/:requestId/uploads/:assetId',{schema:{params}},async(req,reply)=>{
    const ctx=await session(req);
    const file=await withStaffContext(ctx,false,async(db,policy)=>{
      const [target]=await targets(db,ctx.actor,'request',req.params);
      const crews=await db.query<{crew_id:string}>('SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
        [ctx.actor.tenantId,ctx.actor.memberId]);
      const result=authorizeNamed({...policy,principal:{...policy.principal,crewIds:crews.rows.map(r=>r.crew_id)}},'intakeRequest',{
        featureId:'OPS022',operation:'read',surface:'api',target:{...target,fields:{uploads:'internal'}},requestedFields:['uploads']
      });
      if(!result.allowed||!result.fields.includes('uploads')) throw new IntakeError('FORBIDDEN','Attachment access denied.');
      return intake.readIntakePhoto(db,ctx.actor,req.params.requestId,req.params.assetId);
    });
    return reply.header('content-disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(file.name).replace(/'/g,'%27'))
      .type(file.mimeType).send(file.bytes);
  });
  async function withNotices<T>(req:FastifyRequest,work:(db:PoolClient,actor:IdentityPrincipal)=>Promise<T>) {
    const ctx=await session(req);
    return withStaffContext(ctx,false,async(db,policy)=>{
      const decision=authorize(policy,{featureId:'OPS036',operation:'read',surface:'api',
        target:{tenantId:ctx.actor.tenantId,id:ctx.actor.memberId,ownerId:ctx.actor.memberId}});
      if(!decision.allowed) throw new IntakeError('FORBIDDEN','Booking notifications are unavailable.');
      return work(db,ctx.actor);
    });
  }
  app.get('/v1/me/booking-notifications',async req=>withNotices(req,(db,actor)=>booking.listBookingNotifications(db,actor)));
  app.post<{Params:{id:string}}>('/v1/me/booking-notifications/:id/read',{schema:{
    params:{type:'object',required:['id'],properties:{id:{type:'string',format:'uuid'}}}
  }},async req=>withNotices(req,(db,actor)=>booking.markBookingNotificationRead(db,actor,req.params.id)));
}
