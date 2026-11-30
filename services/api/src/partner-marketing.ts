import type { Pool, PoolClient } from 'pg';
import type { FastifyInstance } from 'fastify';
import type { ApiContext } from './staff-context.ts';
import { type WorkContext, WorkError } from '../../../packages/domains/src/workforce-access.ts';
import {
  type RuleInput,
  marketingKey,
  marketingWorkspace,
  setMarketingRule,
  queueMarketing,
  siteSubmission,
  configureSite,
} from '../../../packages/domains/src/partner-marketing.ts';
import { installation, delegated } from '../../../packages/domains/src/partner-installs.ts';
import { tenantTransaction } from '../../../packages/domains/src/partner-work.ts';
import { type Wire } from '../../../packages/connectors/src/partner-rails.ts';
export const marketingPartnerSchema = `
 input MarketingPartnerRuleInput {provider:String!,topic:String!,action:String!,template:String,count:Int,active:Boolean!}
 extend type Query { marketingPartnerWorkspace(provider:String!):Answers! }
 extend type Mutation { configureMarketingPartner(input:MarketingPartnerRuleInput!):Answers!,scheduleSendJimMail(ruleId:ID!,sourceId:ID!):Answers!,enrollNiceJobReview(ruleId:ID!,sourceId:ID!):Answers!,configureNiceJobSite(origin:String!):Answers!,importNiceJobSubmission(input:Answers!):Answers! }
`;
type Staff = <T>(
  ctx: ApiContext,
  write: boolean,
  fn: (db: PoolClient, c: WorkContext) => Promise<T>,
) => Promise<T>;
export function marketingPartnerResolvers(staff: Staff) {
  type Queue = { ruleId: string; sourceId: string };
  return {
    Query: {
      marketingPartnerWorkspace: (_: unknown, a: { provider: string }, c: ApiContext) =>
        staff(c, false, (db, s) => marketingWorkspace(db, s, marketingKey(a.provider))),
    },
    Mutation: {
      configureMarketingPartner: (_: unknown, a: { input: RuleInput }, c: ApiContext) =>
        staff(c, true, (db, s) => setMarketingRule(db, s, a.input)),
      scheduleSendJimMail: (_: unknown, a: Queue, c: ApiContext) =>
        staff(c, true, (db, s) => queueMarketing(db, s, 'sendjim', a.ruleId, a.sourceId)),
      enrollNiceJobReview: (_: unknown, a: Queue, c: ApiContext) =>
        staff(c, true, (db, s) => queueMarketing(db, s, 'nicejob', a.ruleId, a.sourceId)),
      configureNiceJobSite: (_: unknown, a: { origin: string }, c: ApiContext) =>
        staff(c, true, (db, s) => configureSite(db, s, a.origin)),
      importNiceJobSubmission: (_: unknown, a: { input: Wire }, c: ApiContext) =>
        staff(c, true, (db, s) => siteSubmission(db, s, a.input)),
    },
  };
}
const embed = `(() => {
 const tag=document.currentScript, endpoint=new URL(tag.src); endpoint.pathname=endpoint.pathname.replace(/embed\\.js$/, 'submissions');
 const forms=document.querySelectorAll('form[data-fieldwork-nicejob]');
 for(const form of forms){
   if(form.dataset.fieldworkBound)continue; form.dataset.fieldworkBound='1';
   form.addEventListener('submit',() => {
     if(!form.checkValidity())return;
     const f=new FormData(form),get=k=>String(f.get(k)||'').trim(),utm=new URLSearchParams(location.search);
     const payload={submissionId:form.dataset.submissionId||(form.dataset.submissionId=crypto.randomUUID()),name:get('name')||[get('first_name'),get('last_name')].filter(Boolean).join(' '),email:get('email'),phone:get('phone'),description:get('description')||get('message'),campaign:utm.get('utm_campaign')||''};
     if(!payload.name||!payload.email||!payload.description)return;
     fetch(endpoint,{method:'POST',credentials:'omit',headers:{'content-type':'application/json'},body:JSON.stringify(payload),keepalive:true}).then(r=>{if(r.ok)delete form.dataset.submissionId;}).catch(()=>{});
   });
 }
})();`;
export function registerMarketingForms(app: FastifyInstance, pool: Pool) {
  type Route = { Params: { token: string }; Body: Wire };
  const prefix = '/v1/nicejob/forms/:token';
  async function binding(token: string) {
    if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(token)) return null;
    return (await pool.query('SELECT * FROM fsm.nicejob_form_binding($1)', [token])).rows[0] ?? null;
  }
  app.get<Route>(prefix + '/embed.js', async (req, reply) => {
    if (!(await binding(req.params.token))) return reply.code(404).send();
    return reply
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .type('application/javascript')
      .send(embed);
  });
  app.options<Route>(prefix + '/submissions', async (req, reply) => {
    const x = await binding(req.params.token);
    if (!x || req.headers.origin !== x.origin) return reply.code(403).send();
    return reply
      .header('vary', 'Origin')
      .header('access-control-allow-origin', x.origin)
      .header('access-control-allow-methods', 'POST')
      .header('access-control-allow-headers', 'content-type')
      .code(204)
      .send();
  });
  app.post<Route>(prefix + '/submissions', { bodyLimit: 8192 }, async (req, reply) => {
    const x = await binding(req.params.token);
    if (!x || req.headers.origin !== x.origin) return reply.code(403).send();
    reply
      .header('vary', 'Origin')
      .header('access-control-allow-origin', x.origin)
      .header('cache-control', 'no-store');
    try {
      const limited = await tenantTransaction(pool, x.tenant, async (db) => {
        const row = (
          await db.query(
            `UPDATE nicejob_site_forms SET bucket_minute=date_trunc('minute',now()),bucket_count=CASE WHEN bucket_minute=date_trunc('minute',now()) THEN bucket_count+1 ELSE 1 END WHERE tenant_id=$1 AND connection_id=$2 AND token=$3 AND site_origin=$4 RETURNING bucket_count`,
            [x.tenant, x.connection, req.params.token, x.origin],
          )
        ).rows[0];
        return !row || row.bucket_count > 120;
      });
      if (limited) return reply.code(429).send({ error: 'Too many submissions.' });
      await tenantTransaction(pool, x.tenant, async (db) => {
        const live = await db.query(
          'SELECT 1 FROM nicejob_site_forms WHERE tenant_id=$1 AND connection_id=$2 AND token=$3 AND site_origin=$4 FOR SHARE',
          [x.tenant, x.connection, req.params.token, x.origin],
        );
        if (!live.rowCount) throw new WorkError('FORBIDDEN', 'Site connection unavailable.');
        const inst = await installation(db, x.tenant, 'nicejob_sites', x.connection);
        const c = await delegated(db, x.tenant, inst.member_id, inst.grant_id);
        await siteSubmission(db, c, req.body ?? {}, x.connection);
      });
      return reply.code(202).send({ accepted: true });
    } catch (e) {
      if (e instanceof WorkError)
        return reply
          .code(e.code === 'FORBIDDEN' ? 403 : e.code === 'CONFLICT' ? 409 : e.code === 'NOT_FOUND' ? 404 : 422)
          .send({ error: 'Unable to accept this submission.' });
      throw e;
    }
  });
}
