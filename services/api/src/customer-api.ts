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
export const customerResolvers={
  ClientSummary:{billingAddress:resolveAddress}, ClientDetail:{billingAddress:resolveAddress},
  Query:{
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
    createClient:staff(op('OPS001','new',['requestId','displayName','kind','lifecycle','contact','leadSourceId','attribution','billingAddress'],summary,true,'createClient'),crm.createClient),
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
    publishBookingForm:staff(op('OPS023','tenant',['commandId','formId','expectedVersion','name','slug','bookingType','approvalRequired','accentColor','logoUpload','timezone','pages','serviceIds','serviceArea','allowedPostalCodes','workWindows','leadMinutes','slotIntervalMinutes','isDefault','visibleInHub'],published,true),intake.publishIntakeForm),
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
