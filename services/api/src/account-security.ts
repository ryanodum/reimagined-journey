import { registerBillingAndSignup } from './billing-signup.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { buildSchema, execute, GraphQLError, Kind, parse, validate } from 'graphql';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { authenticate, login, verifyPassword, IdentityError, revokeSession, resetPassword } from '../../../packages/domains/src/identity.ts';
import { DeveloperError, inTenant, uuid } from '../../../packages/domains/src/developer-oauth.ts';
import { admit } from './budget.ts';
import { requestSource, staffLoginAccount } from './source.ts';
import { beginOwnership, confirmOwnership } from '../../../packages/domains/src/location-ownership.ts';
import * as sec from '../../../packages/domains/src/account-security.ts';
export const securitySchema = `
 input OwnerVerificationInput {handle:String!,code:String!,schedule:String,purpose:String}
 extend type Query {securityStatus:Answers!,myAuthenticatorEnabled:Boolean!}
 extend type Mutation {issuePayoutVerification(schedule:String!):Answers!,verifyOwnerChallenge(input:OwnerVerificationInput!):Answers!}
`;
export const securityResolvers = {
  Query: {
    myAuthenticatorEnabled: (_: unknown, _args: unknown, c: ApiContext) =>
      withStaffContext(
        c,
        false,
        async (db) =>
          !!(
            await db.query(
              'SELECT FROM member_totp_factors WHERE tenant_id=$1 AND member_id=$2 AND totp_enabled_at IS NOT NULL',
              [c.actor.tenantId, c.actor.memberId],
            )
          ).rowCount,
      ),
    securityStatus: (_: unknown, _v: unknown, c: ApiContext) =>
      withStaffContext(c, false, (db, p) => sec.status(db, p, c.actor)),
  },
  Mutation: {
    issuePayoutVerification: (
      _: unknown,
      { schedule }: { schedule: 'daily' | 'weekly' | 'monthly' },
      c: ApiContext,
    ) => withStaffContext(c, true, (db, p) => sec.issuePayoutCode(db, p, c.actor, schedule)),
    verifyOwnerChallenge: async (
      _: unknown,
      { input }: { input: Parameters<typeof sec.confirmOwner>[3] },
      c: ApiContext,
    ) => {
      const r = await withStaffContext(c, true, (db, p) => sec.confirmOwner(db, p, c.actor, input));
      if ('denied' in r)
        throw new GraphQLError('Expired or invalid verification code.', {
          extensions: { code: 'FORBIDDEN' },
        });
      return r;
    },
  },
};
const token = (req: FastifyRequest) => /^Bearer ([\w.-]+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
export function ownerFailure(reply:FastifyReply,e:unknown) {
  const code=e instanceof DeveloperError?e.code:e instanceof IdentityError?'forbidden':e instanceof GraphQLError?e.extensions.code:'unavailable';
  const options:Record<string,[number,string]>={invalid_request:[400,'Invalid verification request.'],invalid_params:[400,'Invalid verification request.'],conflict:[409,'The verification setup changed.'],rate_limited:[429,'Wait before requesting another code.'],forbidden:[403,'Unable to verify owner credentials.'],FORBIDDEN:[403,'Unable to verify owner credentials.']};
  const [status,message]=options[String(code)]??[503,'Verification service temporarily unavailable.'];
  if(status===429)reply.header('retry-after','300');
  return reply.header('cache-control','no-store').code(status).send({error:{message}});
}
async function recoveryFloor(started: number) {
  const remaining = 350 - (performance.now() - started);
  if (remaining > 0) await new Promise<void>(resolve => setTimeout(resolve, remaining));
}
export function registerAccountSecurity(app:FastifyInstance,pool:Pool,identity:Pool,publicPool=pool) {
  registerBillingAndSignup(app, pool, identity, publicPool);
  const actorCtx=(actor:Awaited<ReturnType<typeof authenticate>>):ApiContext=>({actor,appPool:pool,transport:'authenticated_service'});
  const transferIds={requestId:{type:'string',format:'uuid'},successorId:{type:'string',format:'uuid'}};
  function transferFailure(reply:FastifyReply,e:unknown) {
    if (e instanceof GraphQLError && ['CONFLICT','FORBIDDEN','INVALID_INPUT'].includes(String(e.extensions.code))) {
      const status=e.extensions.code==='CONFLICT'?409:e.extensions.code==='FORBIDDEN'?403:400;
      return reply.header('cache-control','no-store').code(status).send({error:{message:e.message}});
    }
    return ownerFailure(reply,e);
  }
  app.post<{Body:{requestId:string;successorId:string;password:string}}>('/v1/team/ownership/begin',{
    schema:{body:{type:'object',additionalProperties:false,required:['requestId','successorId','password'],properties:{...transferIds,password:{type:'string',minLength:1,maxLength:1024}}}}
  },async(req,reply)=>{
    try {
      const actor=await authenticate(identity,token(req));
      const rate=await admit(pool,'login_source','ownership/'+actor.tenantId+'/'+actor.memberId,1);
      if(!rate.allowed)return reply.header('retry-after',rate.wait_seconds).code(429).send({error:{message:'Wait before trying again.'}});
      const value=await withStaffContext(actorCtx(actor),true,(db,p)=>beginOwnership(db,p,actor,identity,req.body));
      return reply.header('cache-control','no-store').send(value);
    } catch(e) {return transferFailure(reply,e);}
  });
  app.post<{Body:{requestId:string;successorId:string;code:string}}>('/v1/team/ownership/confirm',{
    schema:{body:{type:'object',additionalProperties:false,required:['requestId','successorId','code'],properties:{...transferIds,code:{type:'string',minLength:1,maxLength:64}}}}
  },async(req,reply)=>{
    try {
      const actor=await authenticate(identity,token(req));
      const value=await withStaffContext(actorCtx(actor),true,(db,p)=>confirmOwnership(db,p,actor,req.body));
      return reply.header('cache-control','no-store').send(value);
    } catch(e) {return transferFailure(reply,e);}
  });
  for (const action of ['enroll', 'verify', 'disable'] as const) {
    app.post<{ Body: { password?: string; code?: string } }>(
      '/v1/security/totp/' + action,
      async (req, r) => {
        try {
          const a = await authenticate(identity, token(req));
          const rate = await admit(publicPool, 'login_account', 'totp/' + a.tenantId + '/' + a.memberId, 1);
          if (!rate.allowed) return r.header('retry-after', rate.wait_seconds).code(429).send();
          return r
            .header('cache-control', 'no-store')
            .send(
              await withStaffContext<unknown>(actorCtx(a), true, (db) =>
                action === 'enroll'
                  ? sec.beginTotp(db, identity, a, req.body.password ?? '')
                  : sec.confirmTotp(db, a, req.body.code ?? '', action === 'disable'),
              ),
            );
        } catch (e) {
          return ownerFailure(r, e);
        }
      },
    );
  }
  app.post<{Body:{password:string}}>('/v1/security/verify-staff',{schema:{body:{type:'object',required:['password'],additionalProperties:false,
    properties:{password:{type:'string',minLength:1,maxLength:1024}}}}},async(req,r)=>{
    const a=await authenticate(identity,token(req));
    const rate=await admit(publicPool,'login_account','presentation/'+a.memberId,1);
    if (!rate.allowed) return r.header('retry-after',rate.wait_seconds).code(429).send();
    const row=(await identity.query('SELECT password_hash FROM identities WHERE id=$1',[a.identityId])).rows[0];
    if (!await verifyPassword(req.body.password,row?.password_hash ?? null)) return r.code(403).send({error:{message:'Staff password required.'}});
    return r.header('cache-control','no-store').send({verified:true});
  });
  app.post<{Body:{phone:string;password:string}}>('/v1/security/enroll',async(req,r)=>{
    try {const a=await authenticate(identity,token(req)); return await withStaffContext(actorCtx(a),true,(db,p)=>sec.enroll(db,p,a,identity,req.body));}
    catch(e){return ownerFailure(r,e);}
  });
  app.post<{Body:{phone?:string;password:string;backup?:boolean}}>('/v1/security/change-phone',async(req,r)=>{
    try {const a=await authenticate(identity,token(req));const {phone,password,backup}=req.body;return r.header('cache-control','no-store').send(await withStaffContext(actorCtx(a),true,(db,p)=>sec.beginPhoneChange(db,p,a,identity,{phone,password,backup})));}
    catch(e){return ownerFailure(r,e);}
  });
  app.post<{Body:{tenantId:string;email:string;phone:string;password:string;recoveryCode:string}}>('/v1/security/recover-phone',async(req,r)=>{
    const started = performance.now();
    const tenant = String(req.body?.tenantId ?? '').toLowerCase();
    let issued:string|undefined;
    const prefix = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(tenant) ? tenant : randomUUID();
    let handle = [prefix, randomUUID(), randomBytes(32).toString('base64url')].join('.');
    try{
      const rate=await admit(publicPool,'login_source','phone-recovery/'+requestSource(req),1);if(!rate.allowed)return r.header('retry-after',rate.wait_seconds).code(429).send({error:{message:'Try again later.'}});
      const i=req.body;
      if (!i || typeof i.tenantId !== 'string' || typeof i.email !== 'string') throw new IdentityError();
      const account = await admit(publicPool,'login_account',staffLoginAccount(i.tenantId,i.email,requestSource(req)),1);
      if (!account.allowed) return r.header('retry-after',account.wait_seconds).code(429).send({error:{message:'Try again later.'}});
      if(typeof i.recoveryCode!=='string'||! /^[A-Za-z0-9_-]{43}$/.test(i.recoveryCode)) throw new IdentityError();
      const session=await login(identity,i);issued=session.accessToken;
      const a=await authenticate(identity,issued);
      const result=await withStaffContext(actorCtx(a),true,(db,p)=>sec.beginPhoneChange(db,p,a,identity,{password:i.password,phone:i.phone,recoveryCode:i.recoveryCode}));
      handle=result.handle;
    }catch{if(issued)await revokeSession(identity,issued).catch(()=>{});}
    await recoveryFloor(started);
    return r.header('cache-control','no-store').code(202).send({accepted:true,handle});
  });
  app.post<{Body:{handle:string;code:string;remember?:boolean}}>('/v1/security/confirm-login',async(req,r)=>{
    try {const result=await sec.confirmLogin(publicPool,req.body);if('denied' in result)return r.code(403).send({error:{message:'Expired or invalid verification code.'}});return r.header('cache-control','no-store').send({...result,serverNow:new Date().toISOString()});}catch(e){return ownerFailure(r,e);}
  });
  app.post<{Body:{handle:string;code:string}}>('/v1/security/confirm-recovered-phone',async(req,r)=>{
    try {const result=await sec.confirmRecoveredPhone(publicPool,req.body);if('denied' in result)return ownerFailure(r,new IdentityError());return r.header('cache-control','no-store').send(result);}catch(e){return ownerFailure(r,e);}
  });
  app.post<{ Body: { tenantId?: string; email: string } }>('/v1/credential/recover', async (req, r) => {
    const b = req.body ?? {},
      email = String(b.email ?? '')
        .trim()
        .toLowerCase();
    if (!email || email.length > 254) return r.code(400).send({ error: { message: 'Enter a valid email.' } });
    const started = performance.now();
    try {
      const rate = await admit(publicPool, 'login_source', 'recovery/' + requestSource(req), 1);
      if (!rate.allowed)
        return r.header('retry-after', rate.wait_seconds).code(429).send({error: {message: 'Try again later.'}});
      if (b.tenantId === undefined) await identity.query('SELECT fsm.queue_email_recovery($1)', [email]);
      else {
        const tenant=uuid(b.tenantId);
        await inTenant(publicPool,tenant,db=>db.query(
          'INSERT INTO security_recovery_requests(tenant_id,email) SELECT id,$2 FROM tenants WHERE id=$1',[tenant,email]));
      }
    } catch { /* Acknowledgement must be independent of account state and delivery errors. */ }
    await recoveryFloor(started);
    return r.code(202).send({ accepted: true });
  });
  const recoverySchema = buildSchema(
    'type Query { apiVersion:String! } type Mutation { resetPassword(token:String!,password:String!):Boolean! }',
  );
  app.post<{ Body: { query: string; variables?: Record<string, unknown> } }>(
    '/api/identity/graphql/2026-11-01',
    { bodyLimit: 16384 },
    async (req, r) => {
      const rate = await admit(publicPool, 'login_source', 'recovery-reset/' + requestSource(req), 1);
      if (!rate.allowed)
        return r
          .code(429)
          .header('retry-after', rate.wait_seconds)
          .send({ errors: [{ message: 'Try again later.' }] });
      try {
        const doc = parse(req.body.query, { maxTokens: 160 }),
          op = doc.definitions[0];
        if (
          doc.definitions.length !== 1 ||
          op.kind !== Kind.OPERATION_DEFINITION ||
          op.selectionSet.selections.length !== 1
        )
          throw new Error('Choose one operation.');
        const errors = validate(recoverySchema, doc);
        if (errors.length) return r.code(400).send({ errors });
        return r.header('cache-control', 'no-store').send(
          await execute({
            schema: recoverySchema,
            document: doc,
            variableValues: req.body.variables,
            rootValue: {
              apiVersion: '2026-11-01',
              async resetPassword({ token, password }: { token: string; password: string }) {
                try {
                  await resetPassword(identity, token, password);
                  return true;
                } catch {
                  throw new GraphQLError('Check the link and use a password of at least 15 characters.');
                }
              },
            },
          }),
        );
      } catch {
        return r.code(400).send({ errors: [{ message: 'Invalid identity operation.' }] });
      }
    },
  );
  app.post<{ Body: { token: string; password: string } }>('/v1/credential/reset', async (req, r) => {
    const rate = await admit(publicPool, 'login_source', 'recovery-reset/' + requestSource(req), 1);
    if (!rate.allowed)
      return r
        .code(429)
        .header('retry-after', rate.wait_seconds)
        .send({ error: { message: 'Try again later.' } });
    try {
      await resetPassword(identity, req.body.token, req.body.password);
      return r.code(200).send({ reset: true });
    } catch {
      return r
        .code(400)
        .send({ error: { message: 'Check the link and use a password of at least 15 characters.' } });
    }
  });
}
