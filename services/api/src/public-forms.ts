import {requestSource} from './source.ts';
import type { FastifyInstance } from 'fastify';
import type { Pool,PoolClient } from 'pg';
import { authorize } from '../../../packages/policy/src/index.ts';
import type { AccountState,Grant,TrustedPolicyContext } from '../../../packages/policy/src/types.ts';
import { receiptServices,requireIntakeReceipt,submitIntake,withPublishedIntake } from '../../../packages/domains/src/intake.ts';
import { IntakeError } from '../../../packages/domains/src/intake-validation.ts';
import type { PublishedIntake } from '../../../packages/domains/src/intake.ts';
import type { SubmissionInput } from '../../../packages/domains/src/intake-validation.ts';
import { customerBookingSlots,bookingAreaEligibility,bookingConfirmation,BookingError } from '../../../packages/domains/src/booking.ts';
import type { SlotInput } from '../../../packages/domains/src/booking.ts';
import { currentReferralForm } from '../../../packages/domains/src/referrals.ts';
import { readBrandLogo } from '../../../packages/domains/src/brand-logo.ts';
import { randomUUID } from 'node:crypto';
import {configuredPlaces} from '../../../packages/connectors/src/places.ts';
import { registerPublicAddresses } from './public-addresses.ts';
import { setUploadTenant, streamedUploadLimit } from './upload-limit.ts';
import { admit } from './budget.ts';

const string={type:'string',maxLength:1024};
const uuid={type:'string',pattern:'^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$'};
const lat={type:'number',minimum:-90,maximum:90};
const lon={type:'number',minimum:-180,maximum:180};
const object=(properties:Record<string,unknown>,required:string[])=>({type:'object',properties,required,additionalProperties:false});
const serviceList={type:'array',maxItems:100,items:object({serviceId:uuid,quantity:{type:'integer',minimum:1}},['serviceId','quantity'])};
const params=object({token:{type:'string',minLength:64,maxLength:64,pattern:'^[a-f0-9]{64}$'}},['token']);
const point=object({latitude:lat,longitude:lon,postalCode:string},['latitude','longitude']);
const slotsBody=object({fromDay:string,days:{type:'integer',minimum:1,maximum:31},firstAvailableDay:{type:'boolean'},latitude:lat,longitude:lon,postalCode:string,
  services:serviceList,memberId:uuid},['fromDay','days','latitude','longitude','services']);
export const submission=object({
  submissionKey:uuid, version:{type:'integer',minimum:1},name:string,email:string,phone:string,summary:{type:'string',maxLength:5000},
  address:object({line:string,city:string,region:string,postalCode:string,country:string,latitude:lat,longitude:lon},['line','city','country','latitude','longitude']),
  referralCode:{type:'string',maxLength:128},answers:{type:'object',maxProperties:10000},utm:object({source:string,medium:string,campaign:string,term:string,content:string},[]),
  photos:{type:'array',maxItems:10,items:object({questionId:uuid,name:string,mimeType:string,base64:{type:'string',maxLength:13333336}},
      ['questionId','name','mimeType','base64'])},services:serviceList,booking:object({startsAt:string,memberId:uuid},['startsAt'])
},['submissionKey','version','name','email','summary','address','answers']);
type Token={token:string};
type PublicFeature='OPS024'|'OPS028'|'OPS030'|'OPS031';
type PublishedLink={id:string;tenantId:string};
const featureInputs: Record<PublicFeature,string[]>={
  OPS024:Object.keys(submission.properties),OPS028:Object.keys(submission.properties),OPS030:Object.keys(slotsBody.properties),OPS031:Object.keys(point.properties)
};
export async function allowPublic(db:PoolClient,form:PublishedLink,feature:PublicFeature,inputs:string[]) {
  const {rows}=await db.query<{country:string;channel:AccountState['channel'];asOf:Date;subscription:AccountState['subscription'];grants:Grant[]}>(
    `SELECT t.country,t.channel,statement_timestamp() AS "asOf",
       jsonb_build_object('status',s.state,'plan',s.plan,'startsAt',lower(s.valid_during),'endsAt',upper(s.valid_during),
          'customAgreement',CASE WHEN s.plan='Custom' THEN jsonb_build_object('signed',s.signed_contract_ref IS NOT NULL,
            'basePlan',s.custom_base_plan,'seats',s.included_seats) END) AS subscription,
       (SELECT jsonb_agg(jsonb_build_object('resource',capability,'action',action,'effect','allow','scope','all'))
        FROM principal_capabilities WHERE principal='public_form') AS grants
     FROM tenants t JOIN subscriptions s ON s.tenant_id=t.id AND s.valid_during @> statement_timestamp()
     WHERE t.id=$1 AND t.access_state='open'`,[form.tenantId]);
  const row=rows[0];
  if(!row) throw new IntakeError('NOT_FOUND','This form is unavailable.');
  const ctx:TrustedPolicyContext={
    asOf:row.asOf.toISOString(),transport:'authenticated_service',
    account:{id:form.tenantId,access:'open',country:row.country,channel:row.channel,subscription:row.subscription,addons:[]},
    principal:{kind:'public_form',id:form.id,tenantId:form.tenantId,active:true,expiresAt:new Date(row.asOf.getTime()+30000).toISOString(),
      targetIds:[form.id],featureScopes:['OPS024','OPS028','OPS030','OPS031']},grants:row.grants,
    evidence:{publicLink:{tenantId:form.tenantId,targetId:form.id,published:true,signingKeyVerified:true},
      transition:{expected:form.id,current:form.id,permitted:true}}
  };
  const decision=authorize(ctx,{featureId:feature,surface:'api',operation:feature==='OPS024'||feature==='OPS028'?'write':'read',
    target:{id:form.id,tenantId:form.tenantId,allowedInputs:featureInputs[feature]},inputFields:inputs});
  if(!decision.allowed) throw new IntakeError('FORBIDDEN','This form does not permit this action.');
}

export class PublicLimit extends Error {
  readonly retryAfter:number;
  constructor(seconds:number){super('The public request budget has been reached.');this.retryAfter=seconds;}
}

export function publicError(error:unknown) {
  if(error instanceof PublicLimit) return {status:429,code:'RATE_LIMITED',message:error.message,retryAfter:error.retryAfter};
  if(error instanceof BookingError || error instanceof IntakeError) {
    const status=error.code==='FORBIDDEN'?403:error.code==='NOT_FOUND'?404:
      error.code==='CONFLICT'||error.code==='NO_AVAILABILITY'?409:error.code==='OUTSIDE_AREA'?422:400;
    return {status,code:error.code,message:error.message};
  }
}
export function registerPublicForms(app:FastifyInstance,pool:Pool) {
  const checkBudget=async (ip:string)=>{
    const budget=await admit(pool,'login_source','public-forms|'+ip,1);
    if(!budget.allowed) throw new PublicLimit(budget.wait_seconds);
  };
  async function published<T>(token:string,feature:PublicFeature,inputs:string[],work:(db:PoolClient,form:PublishedIntake)=>Promise<T>) {
    return withPublishedIntake(pool,token,async(db,form)=>{
      await allowPublic(db,form,feature,inputs);
      return work(db,form);
    },true);
  }
  app.get<{Params:{tenant:string;code:string}}>('/public/referrals/:tenant/:code',{
    schema:{params:object({tenant:uuid,code:{type:'string',pattern:'^[a-zA-Z0-9_-]{12,128}$'}},['tenant','code'])}
  },async(req,reply)=>{
    await checkBudget(requestSource(req));
    const formToken=await currentReferralForm(pool,req.params.tenant,req.params.code);
    if(!formToken)return reply.code(404).send({error:{code:'NOT_FOUND',message:'This referral link is unavailable.'}});
    return reply.header('Cache-Control','no-store').send({formToken});
  });
  const checkForm=async (token:string,ip:string)=>{
    await checkBudget(ip);
    return published(token,'OPS030',[],async(_db,form)=>form.tenantId);
  };
  // The address provider gets only a verified tenant, derived from the published link.
  registerPublicAddresses(app,checkForm);
  app.post<{Params:Token;Body:{line:string;city:string;region?:string;postalCode?:string;country:string}}>(
    '/public/forms/:token/addresses/geocode',{schema:{params,body:object({line:{...string,minLength:1,maxLength:255},
      city:{...string,minLength:1,maxLength:100},region:string,postalCode:string,country:{type:'string',pattern:'^[A-Z]{2}$'}},['line','city','country'])}},
    async(req,reply)=>{
      await checkBudget(requestSource(req));
      const form=await published(req.params.token,'OPS030',[],async(_db,f)=>({id:f.id,tenantId:f.tenantId}));
      const budget=await admit(pool,'booking_form','geocode/'+form.id,6);
      if (!budget.allowed) throw new PublicLimit(budget.wait_seconds);
      const tenantId=form.tenantId,session=randomUUID(),places=configuredPlaces();
      const unresolved=(mapCenter:unknown=null)=>reply.code(422).send({mapCenter,error:{code:'ADDRESS_UNRESOLVED',message:'We could not pinpoint this address. Place the pin on the map or use your current location.'}});
      const ctx={tenantId,connectionId:'public-places',actorGrantId:'published-intake',idempotencyKey:session,correlationId:req.id,
        deadline:new Date(Date.now()+8000).toISOString()};
      const {line,city,region,postalCode,country}=req.body;
      const normalized=(s:string)=>s.toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
      const street=line.replace(/(?:,?\s+(?:apt\.?|apartment|suite|ste\.?|unit)\s*#?\s*[a-z0-9-]+|,?\s+#[a-z0-9-]+)$/i,'');
      const suffixes:Record<string,string>={st:'street',rd:'road',ave:'avenue',blvd:'boulevard',ln:'lane',dr:'drive',ct:'court'};
      const streetKey=(value:string)=>normalized(value).replace(/\b(st|rd|ave|blvd|ln|dr|ct)$/i,abbr=>suffixes[abbr]);
      const search=await places.autocomplete(ctx,{input:[street,city,region,postalCode].filter(Boolean).join(' '),countries:[country],session});
      if (!search.ok) return unresolved();
      for (const suggestion of search.value.suggestions.slice(0,3)) {
        const result=await places.place(ctx,{placeId:suggestion.placeId,session});
        if (!result.ok) return unresolved();
        if ( result.value.country===country && normalized(result.value.city)===normalized(city) &&
            streetKey(result.value.line)===streetKey(street) && (!postalCode || normalized(postalCode)===normalized(result.value.postalCode)))
          return {point:result.value.point};
      }
      // A locality result only centers the map. The homeowner chooses the actual property pin.
      const locality=await places.autocomplete(ctx,{input:[city,region].filter(Boolean).join(' '),countries:[country],session});
      const suggestion=locality.ok && locality.value.suggestions[0];
      const center=suggestion && await places.place(ctx,{placeId:suggestion.placeId,session});
      return unresolved(center && center.ok ? center.value.point : null);
    });
  app.get<{Params:Token}>('/public/forms/:token/logo',{schema:{params}},async(req,reply)=>{
    await checkBudget(requestSource(req));
    const image=await published(req.params.token,'OPS030',[],(db,form)=>form.logoAssetId?readBrandLogo(db,form.tenantId,form.logoAssetId):Promise.resolve(null));
    if(!image)return reply.code(404).send();
    return reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff').type('image/png').send(image);
  });
  app.get<{Params:Token}>('/public/forms/:token',{schema:{params}},async req=>{
    await checkBudget(requestSource(req));
    return published(req.params.token,'OPS030',[],async(_db,{tenantId:_,...visible})=>visible);
  });
  app.post<{Params:Token;Body:{latitude:number;longitude:number;postalCode?:string}}>('/public/forms/:token/eligibility',
    {schema:{params,body:point}},async req=>{
    await checkBudget(requestSource(req));
    return published(req.params.token,'OPS031',Object.keys(req.body),async(db,form)=>({
      eligible:await bookingAreaEligibility(db,form.tenantId,{formId:form.id,...req.body})
    }));
  });
  app.post<{Params:Token;Body:Omit<SlotInput,'formId'>}>('/public/forms/:token/slots',{schema:{params,body:slotsBody}},async req=>{
    await checkBudget(requestSource(req));
    return published(req.params.token,'OPS030',Object.keys(req.body),async(db,form)=>({
      slots:await customerBookingSlots(db,form.tenantId,{...req.body,formId:form.id})
    }));
  });
  app.post<{Params:Token;Body:{requestId:string;receiptToken:string}}>('/public/forms/:token/receipt',{
    schema:{params,body:object({requestId:uuid,receiptToken:{type:'string',pattern:'^[a-f0-9]{64}$'}},['requestId','receiptToken'])}
  },async req=>{
    await checkBudget(requestSource(req));
    return withPublishedIntake(pool,req.params.token,async(db,form)=>{
      await allowPublic(db,form,'OPS030',[]);
      const receipt=await requireIntakeReceipt(db,form,req.body.requestId,req.body.receiptToken);
      const services=await receiptServices(db,form.tenantId,req.body.requestId);
      const record=await bookingConfirmation(db,form.tenantId,req.body.requestId);
      const confirmation=record.scheduleItemId||record.jobId||record.assessmentId?record:{requestId:req.body.requestId,status:receipt.status};
      return services.length?{...confirmation,services}:confirmation;
    },true);
  });
  app.post<{Params:Token;Body:SubmissionInput}>('/public/forms/:token/requests',{
    bodyLimit:140000000,schema:{params,body:submission},
    preParsing:streamedUploadLimit(),
    onRequest:async req=>{setUploadTenant(req, await checkForm(req.params.token,requestSource(req)));}
  },async(req,reply)=>{
    await published(req.params.token,req.body.booking?'OPS028':'OPS024',Object.keys(req.body),async()=>undefined);
    const result=await submitIntake(pool,req.params.token,req.body,async form=>{
      const caller=await admit(pool,'booking_source',requestSource(req),1);
      if(!caller.allowed)throw new PublicLimit(caller.wait_seconds);
      const formBudget=await admit(pool,'booking_form',form,1);
      if(!formBudget.allowed)throw new PublicLimit(formBudget.wait_seconds);
    });
    return reply.code(201).send(result);
  });
}
