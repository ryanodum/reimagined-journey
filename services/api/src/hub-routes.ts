import { publicNotice, answerAppointment, NoticeError, type ReschedulePreferences } from '../../../packages/domains/src/service-notices.ts';
import { setHubWalletDefault } from '../../../packages/domains/src/wallet.ts';
import {requestSource} from './source.ts';
import type { FastifyInstance,FastifyRequest } from 'fastify';
import type {Pool} from 'pg';
import * as hub from '../../../packages/domains/src/client-hub.ts';
import {admit} from './budget.ts';
import { setUploadTenant, streamedUploadLimit } from './upload-limit.ts';
import { PublicLimit } from './public-forms.ts';
const text={type:'string',minLength:1,maxLength:1024};
const id={type:'string',format:'uuid'};
const object=(properties:Record<string,unknown>,required:string[])=>({type:'object',additionalProperties:false,properties,required});
function browserBinding(header: unknown) {
  return typeof header === 'string' && /^[a-f0-9]{64}$/.test(header) ? header : undefined;
}
function bearer(request:FastifyRequest) {
  const token=/^Bearer ([A-Za-z0-9_.-]{1,512})$/i.exec(request.headers.authorization??'')?.[1];
  if(!token) throw new hub.HubError('UNAUTHORIZED','Open a current Client Hub sign-in link.');
  return token;
}
export function registerHubRoutes(app:FastifyInstance,pool:Pool) {
  const throttle=async(ip:string)=>{
    const result=await admit(pool,'login_source','hub-login|'+ip,1);
    if(!result.allowed) throw new PublicLimit(result.wait_seconds);
  };
  const mailSource=async(req:FastifyRequest)=>{
    const result=await admit(pool,'hub_mail_source',requestSource(req),1);
    if(!result.allowed)throw new PublicLimit(result.wait_seconds);
  };
  const preferences=object({windows:{type:'array',minItems:2,maxItems:3,uniqueItems:true,items:{...text,maxLength:160}},note:{type:'string',maxLength:1000}},['windows']);
  app.get<{Querystring:{tenant:string;v:string}}>('/v1/hub/brand/logo',{
    schema:{querystring:object({tenant:id,v:{type:'string',pattern:'^[0-9a-f]{64}$'}},['tenant','v'])}
  }, async (req,reply)=>{
    const budget = await admit(pool,'site_visit','hub-brand-logo|'+requestSource(req),1);
    if (!budget.allowed) throw new PublicLimit(budget.wait_seconds);
    const image = await hub.readPublicBrandLogo(pool,req.query.tenant,req.query.v);
    if (!image) return reply.code(404).send();
    return reply.header('Cache-Control','public, max-age=3600, immutable').type('image/png').send(image);
  });
  app.get<{Querystring:{tenant:string}}>('/v1/hub/brand',{schema:{querystring:object({tenant:id},['tenant'])}},async(req,rep)=>{
    await throttle(requestSource(req));
    rep.header('cache-control','no-store');
    return hub.readPublicHubBrand(pool,req.query.tenant);
  });
  app.post<{Params:{token:string};Body:Partial<ReschedulePreferences>}>('/public/appointment-reschedule/:token',{
    bodyLimit:8000,
    preValidation:async req=>{req.body ??= {};},
    schema:{params:object({token:{type:'string',pattern:'^[a-f0-9]{64}$'}},['token']),
      body:{...preferences,required:[],dependencies:{note:['windows']}}}
  },async(req,rep)=>{
    await throttle(requestSource(req)); rep.header('cache-control','no-store');
    try {
      const chosen=req.body.windows ? {windows:req.body.windows,note:req.body.note} : undefined;
      return await publicNotice(pool,req.params.token,'appointment',(db,t,id)=>answerAppointment(db,t,id,false,false,true,chosen));
    } catch (error) {
      if (!(error instanceof NoticeError)) throw error;
      const status = ({NOT_FOUND:404, CONFLICT:409, FORBIDDEN:403, INVALID_INPUT:422} as Record<string,number>)[error.code] ?? 400;
      return rep.code(status).send({code:error.code,error:error.message});
    }
  });
  app.post<{Body:{tenantId:string;email:string;returnInvoiceId?:string}}>('/hub/access/request',{
    schema:{body:object({tenantId:id,email:{...text,maxLength:320},returnInvoiceId:id},['tenantId','email'])}
  },async(req,reply)=>{
    await mailSource(req);
    const recipient=await admit(pool,'hub_recipient',req.body.tenantId.toLowerCase()+'/'+req.body.email.trim().toLowerCase(),1);
    if (recipient.allowed) await hub.requestHubLogin(pool,{...req.body,browserNonce:browserBinding(req.headers['x-hub-browser'])});
    return reply.code(202).send({accepted:true});
  });
  app.post<{Body:{token:string;confirmDifferentBrowser?:boolean}}>('/hub/access/exchange',{schema:{body:object({token:text,confirmDifferentBrowser:{type:'boolean'}},['token'])}},
    async req=>{await throttle(requestSource(req));return hub.exchangeBrowserHubLink(pool,req.body.token,{portalExchange:req.headers['x-hub-portal-exchange']==='1',browserNonce:browserBinding(req.headers['x-hub-browser']),confirmDifferentBrowser:req.body.confirmDifferentBrowser});});
  app.post<{Body:{returnInvoiceId?:string}}>('/hub/access/reverify',{
    preValidation:async req=>{req.body ??= {};},
    schema:{body:object({returnInvoiceId:id},[])}
  },async(req,reply)=>{
    await mailSource(req);
    const result=await hub.requestHubReverification(pool,bearer(req),req.body?.returnInvoiceId,browserBinding(req.headers['x-hub-browser']),
      async (db,tenant,recipient)=>(await admit(db,'hub_recipient',tenant+'/'+recipient.trim().toLowerCase(),1)).allowed);return reply.code(202).send(result);
  });
  app.post('/hub/access/logout',async(req,reply)=>{await hub.revokeHubSession(pool,bearer(req));return reply.code(204).send();});
  app.post<{ Body: Parameters<typeof hub.signHubWaiver>[2] }>(
    '/hub/waivers/sign',
    {
      schema: {
        body: object(
          {
            id,
            kind: { enum: ['service'] },
            name: { ...text, maxLength: 160 },
            consent: { type: 'boolean' },
          },
          ['id', 'kind', 'name', 'consent'],
        ),
      },
    },
    (req) => hub.signHubWaiver(pool, bearer(req), req.body),
  );
  app.get<{Params:{id:string}}>('/hub/waivers/:id/pdf',{schema:{params:object({id},['id'])}},
    async(req,reply)=>reply.type('application/pdf').send(await hub.hubLienWaiverPdf(pool,bearer(req),req.params.id)));
  app.post<{Body:Parameters<typeof setHubWalletDefault>[2]}>('/hub/wallet/change-default',{
    schema:{body:object({methodId:id,commandId:id,replaceAutopay:{type:'boolean'},sourceMethodId:id},['methodId','commandId','replaceAutopay'])}
  },req=>setHubWalletDefault(pool,bearer(req),req.body));
  app.get('/hub/memberships',req=>hub.listHubMemberships(pool,bearer(req)));
  app.post<{Body:Parameters<typeof hub.manageHubMembership>[2]}>('/hub/memberships/manage',{
    schema:{body:object({action:{enum:['enroll','retry','renew','cancel','change_card']},requestId:id,expectedFeeMinor:text,expectedPeriod:text,expectedCurrency:text,membershipId:id,offerId:id,paymentMethodId:id,autoRenew:{type:'boolean'}},['action','requestId'])}
  },req=>hub.manageHubMembership(pool,bearer(req),req.body));
  app.get<{Params:{id:string}}>('/hub/change-orders/:id/pdf',{schema:{params:object({id},['id'])}},async(req,reply)=>
    reply.type('application/pdf').send(await hub.hubChangeOrderPdf(pool,bearer(req),req.params.id)));
  app.get('/hub/change-orders',req=>hub.hubChangeOrders(pool,bearer(req)));
  app.post<{Body:Parameters<typeof hub.answerHubChangeOrder>[2]}>('/hub/change-orders/respond',{bodyLimit:650000,schema:{body:object({
    id,action:{enum:['approved','declined']},name:{...text,maxLength:160},method:{enum:['typed','drawn']},signature:{...text,maxLength:2000},
    strokes:{type:'array',minItems:1,maxItems:200,items:{type:'array',minItems:2,maxItems:5000,
      items:object({x:{type:'number',minimum:0,maximum:1},y:{type:'number',minimum:0,maximum:1}},['x','y'])}},consent:{type:'boolean'},reason:{...text,maxLength:500}
  },['id','action'])}},req=>hub.answerHubChangeOrder(pool,bearer(req),req.body));
  app.get('/hub/business',req=>hub.readSessionBrand(pool,bearer(req)));
  app.get('/hub/equipment',async req=>hub.listHubEquipment(pool,bearer(req)));
  app.get<{Querystring:{pastOffset?:string;upcomingOffset?:string}}>('/hub/overview',{
    schema:{querystring:object({upcomingOffset:{type:'string',pattern:'^(0|[1-9][0-9]{0,6})$'},pastOffset:{type:'string',pattern:'^(0|[1-9][0-9]{0,6})$'}},[])}
  },async req=>hub.hubOverview(pool,bearer(req),{pastOffset:Number(req.query.pastOffset??0),upcomingOffset:Number(req.query.upcomingOffset??0)}));
  app.get<{Params:{kind:'quote'|'invoice'|'receipt';id:string}}>('/hub/documents/:kind/:id',{
    schema:{params:object({kind:{type:'string',enum:['quote','invoice','receipt']},id},['kind','id'])}
  },async req=>hub.hubDocument(pool,bearer(req),req.params.kind,req.params.id));
  app.get<{Params:{appointment:string;asset:string}}>('/hub/appointments/:appointment/photos/:asset',{
    schema:{params:object({appointment:id,asset:id},['appointment','asset'])}
  },async(req,reply)=>reply.type('image/png').send(await hub.readHubPortrait(pool,bearer(req),req.params.appointment,req.params.asset)));
  app.get<{Params:{quote:string}}>('/hub/quotes/:quote/logo',{schema:{params:object({quote:id},['quote'])}},
    async(req,reply)=>reply.type('image/png').send(await hub.readHubQuoteLogo(pool,bearer(req),req.params.quote)));
  app.get('/hub/logo',async(req,reply)=>{
    const png=await hub.readHubLogo(pool,bearer(req));return reply.type('image/png').send(png);
  });
  app.get<{Params:{kind:'quote'|'invoice'|'receipt';id:string}}>('/hub/documents/:kind/:id/pdf',{
    schema:{params:object({kind:{type:'string',enum:['quote','invoice','receipt']},id},['kind','id'])}
  },async(req,reply)=>{
    const pdf=await hub.readHubPdf(pool,bearer(req),req.params.kind,req.params.id);
    return reply.header('content-disposition','inline; filename="'+req.params.kind+'-'+req.params.id+'.pdf"').type('application/pdf').send(pdf);
  });
  app.post<{Body:{id:string;revision:number;preferences:ReschedulePreferences}}>('/hub/appointments/reschedule',
    {schema:{body:object({id,revision:{type:'integer',minimum:1},preferences},['id','revision','preferences'])}},
    req=>hub.confirmHubAppointment(pool,bearer(req),req.body));
  app.post<{Body:{id:string;revision:number}}>('/hub/appointments/confirm',{schema:{body:object({
    id,revision:{type:'integer',minimum:1}},['id','revision'])}},async req=>hub.confirmHubAppointment(pool,bearer(req),req.body));
  app.post<{Body:Parameters<typeof hub.hubBookingSlots>[2]}>('/hub/appointments/slots',{
    schema:{body:object({formId:id,propertyId:id,fromDay:text,days:{type:'integer',minimum:1,maximum:31},
      services:{type:'array',maxItems:100,items:object({serviceId:id,quantity:{type:'integer',minimum:1}},['serviceId','quantity'])}},
      ['formId','propertyId','fromDay','days','services'])}
  },async req=>({slots:await hub.hubBookingSlots(pool,bearer(req),req.body)}));
  app.post<{Body:Parameters<typeof hub.submitHubRequest>[2]}>('/hub/requests',{
    bodyLimit:140000000,preParsing:streamedUploadLimit(),schema:{body:object({formId:id,propertyId:id,submissionKey:id,version:{type:'integer',minimum:1},summary:{...text,maxLength:5000},
      answers:{type:'object'},photos:{type:'array',maxItems:10,items:object({questionId:id,name:text,mimeType:text,base64:{...text,maxLength:13333336}},
        ['questionId','name','mimeType','base64'])},services:{type:'array',maxItems:100,items:object({serviceId:id,quantity:{type:'integer',minimum:1}},['serviceId','quantity'])},
      booking:object({startsAt:text,memberId:id},['startsAt'])
    },['formId','propertyId','submissionKey','version','summary','answers'])},
    onRequest:async req=>{setUploadTenant(req,await hub.authorizeHubSubmission(pool,bearer(req)));}
  },async(req,reply)=>reply.code(201).send(await hub.submitHubRequest(pool,bearer(req),req.body)));
}
