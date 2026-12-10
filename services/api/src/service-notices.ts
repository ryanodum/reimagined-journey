import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { GraphQLError } from 'graphql';
import { withCurrentCrews } from '../../../packages/domains/src/dispatch-read.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import type { TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import * as N from '../../../packages/domains/src/service-notices.ts';
import { classifySmsConsentReply } from '../../../packages/domains/src/sms-opt-out.ts';
import { vehicleTransaction as tx } from './vehicle.ts';
import {
  quoteWebhookOrigin,
  verifyNoticeInbound,
  verifyTwilioDelivery,
  verifyResendDelivery,
  noticeSmsSender,
} from '../../../packages/connectors/src/quote-messenger.ts';
import { providerVerified, telephonyMode } from '../../../packages/connectors/src/telephony.ts';
import { admit } from './budget.ts';
import { requestSource } from './source.ts';
export const serviceNoticeSchema = `input TechnicianLocationInput{visitId:ID,latitude:Float!,longitude:Float!,headingDeg:Float,speedMps:Float,accuracyMeters:Float,observedAt:String}
type NoticeResult{id:ID!,state:String!,trackingUrl:String,etaMinutes:Int} type NoticePreview{body:String!,subject:String!,callback:String!,linkEnabled:Boolean!,recipient:String!}
input NoticeInput{commandId:ID!,scheduleId:ID!,contactId:ID!,channel:String!,expectedRevision:Int!,body:String,subject:String,etaMinutes:Int,decision:String,replyMemberId:ID,trackingMemberId:ID,includeLiveLink:Boolean}
input NoticeRule {slot:Int!,channel:String!,offsetMinutes:Int!,localTime:String,enabled:Boolean!}
input NoticeRules{commandId:ID!,kind:String!,rules:[NoticeRule!]!}
input NoticeConfig{commandId:ID!,suppress:Boolean!,confirmAssessments:Boolean!,automaticFollowup:Boolean!,includeSurvey:Boolean!,companyEmail:String!,officePhone:String}
input NoticeTemplate{commandId:ID!,kind:String!,channel:String!,subject:String,body:String!}
input NoticeRouting{commandId:ID!,workType:String!,memberId:ID,company:Boolean!}
input NoticePreference{commandId:ID!,clientId:ID!,contactId:ID!,purpose:String!,allowed:Boolean!}
input NoticeSurvey{commandId:ID!,jobId:ID!,contactId:ID!,includeSurvey:Boolean!,body:String}
input NoticeFile{commandId:ID!,clientId:ID!,name:String!,mimeType:String!,base64:String!}
input GeneralMessage{commandId:ID!,clientId:ID!,contactId:ID!,subject:String!,body:String!,cc:[String!],bcc:[String!],fileIds:[ID!],workType:String,replyMemberId:ID}
extend type Query{serviceNoticeSettings:Answers!,serviceNoticeAppointment(scheduleId:ID!):Answers!,serviceNoticeContacts(clientId:ID!):Answers!,appointmentNoticePreview(kind:String!,input:NoticeInput!):NoticePreview!,replyWorkAlerts:Answers!}
extend type Mutation{setAppointmentLinkVisibility(input:NoticeConfig!):Answers!,scheduleAppointmentReminders(input:NoticeRules!):Boolean!,confirmScheduledBooking(input:NoticeInput!):NoticeResult!,sendAppointmentReminder(input:NoticeInput!):NoticeResult!,rescheduleVisitNotice(input:NoticeInput!):NoticeResult!,reportTechnicianLocation(input:TechnicianLocationInput!):Boolean!,sendOnMyWay(input:NoticeInput!):NoticeResult!,setServiceNoticeTemplate(input:NoticeTemplate!):Boolean!,setServiceCallbackPhone(number:String!):Boolean!,setReplyRouting(input:NoticeRouting!):Boolean!,configureContactNotices(input:NoticePreference!):Boolean!,sendJobSurvey(input:NoticeSurvey!):NoticeResult!,uploadServiceNoticeFile(input:NoticeFile!):ID!,composeBrandedMessage(input:GeneralMessage!):NoticeResult!}
`;
async function staff<T>(
  c: ApiContext,
  w: boolean,
  work: (db: PoolClient, p: TrustedPolicyContext) => Promise<T>
) {
  try {
    return await withStaffContext(c, w, async (db, p) => work(db, await withCurrentCrews(db, p)));
  } catch (e) {
    if (e instanceof N.NoticeError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
function write<I, T>(fn: (db: PoolClient, p: TrustedPolicyContext, i: I) => Promise<T>) {
  return (_: unknown, a: { input: I }, c: ApiContext) => staff(c, true, (db, p) => fn(db, p, a.input));
}
const queue = (kind: 'booking' | 'reminder' | 'reschedule' | 'on_my_way') =>
  write((db, p, i: N.NoticeInput) => N.queueAppointment(db, p, i, kind));
export const serviceNoticeResolvers = {
  Query: {
    serviceNoticeSettings: (_: unknown, _a: unknown, c: ApiContext) => staff(c, false, N.noticeAdmin),
    serviceNoticeAppointment: (_: unknown, a: { scheduleId: string }, c: ApiContext) =>
      staff(c, false, (db, p) => N.noticeAppointment(db, p, a.scheduleId)),
    serviceNoticeContacts: (_: unknown, a: { clientId: string }, c: ApiContext) =>
      staff(c, false, (db, p) => N.contactOptions(db, p, a.clientId)),
    appointmentNoticePreview: (_: unknown, a: { kind: N.Purpose; input: N.NoticeInput }, c: ApiContext) =>
      staff(c, true, async (db, p) => {
        if (!['booking', 'reminder', 'reschedule', 'on_my_way'].includes(a.kind))
          N.deny('INVALID_INPUT', 'Choose an appointment notice.');
        const r = await N.prepareNotice(db, p, a.input, a.kind);
        return { ...r.text, recipient: r.c.address };
      }),
    replyWorkAlerts: (_: unknown, _a: unknown, c: ApiContext) =>
      staff(c, false, async (db, p) => {
        N.decide(
          p,
          'CC-017',
          { tenantId: p.account.id, id: p.principal.id, ownerId: p.principal.id },
          undefined,
          true,
        );
        const alerts = (
          await db.query(
            `SELECT * FROM (
          SELECT a.id,a.work_type AS "workType",a.created_at AS "createdAt",m.subject,d.client_id AS "clientId",coalesce(n.schedule_item_id,d.job_id) AS "workId"
          FROM reply_work_alerts a JOIN communication_messages m ON(m.tenant_id,m.id)=(a.tenant_id,a.message_id)
          JOIN service_notice_deliveries d ON(d.tenant_id,d.id)=(m.tenant_id,m.id) LEFT JOIN appointment_notices n ON(n.tenant_id,n.id)=(d.tenant_id,d.notice_id)
          WHERE a.tenant_id=$1 AND a.member_id=$2
          UNION ALL SELECT a.id,CASE WHEN a.quote_id IS NOT NULL THEN 'quote' ELSE 'invoice' END,a.created_at,a.subject,coalesce(q.client_id,i.client_id),coalesce(q.id,i.id)
          FROM document_reply_notices a LEFT JOIN quotes q ON(q.tenant_id,q.id)=(a.tenant_id,a.quote_id) AND q.reverted_at IS NULL
          LEFT JOIN invoices i ON(i.tenant_id,i.id)=(a.tenant_id,a.invoice_id) WHERE a.tenant_id=$1 AND a.delegate_id=$2
        ) alerts WHERE "workId" IS NOT NULL AND "clientId" IS NOT NULL ORDER BY "createdAt" DESC LIMIT 50`,
            [p.account.id, p.principal.id],
          )
        ).rows;
        const permitted = [];
        for (const alert of alerts) {
          const { clientPolicyTarget } = await import('../../../packages/domains/src/crm.ts');
          const customer = {
            ...(await clientPolicyTarget(db, { tenantId: p.account.id }, alert.clientId)),
            id: alert.clientId,
            tenantId: p.account.id,
          };
          let record;
          if (alert.workType === 'quote')
            record = (
              await (
                await import('../../../packages/domains/src/quotes-access.ts')
              ).staffQuoteContext(db, { actor: c.actor, policy: p }, alert.workId)
            ).target;
          else if (alert.workType === 'invoice')
            record = await (
              await import('../../../packages/domains/src/financial-staff.ts')
            ).financialInvoiceTarget(db, { actor: c.actor, policy: p }, alert.workId);
          else if (alert.workType === 'job')
            record = await (
              await import('../../../packages/domains/src/jobs-access.ts')
            ).jobTarget(db, p.account.id, alert.workId);
          else
            record = await N.appointmentTarget(
              db,
              p.account.id,
              await N.appointment(db, p.account.id, alert.workId),
            );
          if (N.canViewReplyWork(p, alert.workType, customer, record)) {
            const { id, workType, createdAt, subject } = alert;
            permitted.push({ id, workType, createdAt, subject });
          }
        }
        return permitted;
      }),
  },
  Mutation: {
    setAppointmentLinkVisibility: write(N.configureNotices),
    scheduleAppointmentReminders: write(N.setReminderRules),
    confirmScheduledBooking: queue('booking'),
    sendAppointmentReminder: queue('reminder'),
    rescheduleVisitNotice: queue('reschedule'),
    sendOnMyWay: write(N.sendOnMyWay),
    reportTechnicianLocation: write(N.reportTechnicianLocation),
    setServiceNoticeTemplate: write(N.saveNoticeTemplate),
    setServiceCallbackPhone: (_: unknown, a: { number: string }, c: ApiContext) =>
      staff(c, true, (db, p) => N.updateCallbackPhone(db, p, a.number)),
    setReplyRouting: write(N.setRouting),
    configureContactNotices: write(N.setPreferences),
    sendJobSurvey: write(N.sendSurvey),
    uploadServiceNoticeFile: write(N.noticeUpload),
    composeBrandedMessage: write(N.composeMessage),
  },
};
export async function registerServiceNoticeRoutes(app: FastifyInstance, pool: Pool) {
  await app.register(async (api) => {
    api.setErrorHandler((e, req, rep) => {
      if (e instanceof N.NoticeError)
        return rep
          .code(
            (
              { FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, INVALID_INPUT: 422 } as Record<
                string,
                number
              >
            )[e.code] ?? 400
          )
          .send({ code: e.code, error: e.message });
      throw e;
    });
    api.addHook('onRequest', async (req, rep) => {
      if (!req.url.startsWith('/public/')) return;
      const allowed = await admit(pool, 'login_source', 'notice|' + requestSource(req), 1);
      if (!allowed.allowed)
        return rep
          .code(429)
          .header('retry-after', allowed.wait_seconds)
          .send({ error: 'Try again shortly.' });
      rep.header('cache-control', 'no-store');
    });
    for (const method of ['GET', 'POST'] as const) {
      api.route<{ Params: { kind: string; token: string }; Body: { score: number; feedback?: string } }>(
        {
          method,
          url: '/public/service-notices/:kind/:token',
          bodyLimit: 20000,
          handler: async (req) => {
            if (req.params.kind === 'survey')
              return N.publicNotice(pool, req.params.token, 'survey', (db, t, id) =>
                N.publicFeedback(db, t, id, method === 'POST' ? req.body : undefined)
              );
            if (req.params.kind === 'appointment')
              return N.publicNotice(pool, req.params.token, 'appointment', (db, t, id) =>
                N.answerAppointment(db, t, id, method === 'POST')
              );
            N.deny('NOT_FOUND', 'Link unavailable.');
          },
        }
      );
    }
    await api.register(async (hooks) => {
      hooks.removeContentTypeParser('application/json');
      hooks.addContentTypeParser(
        ['application/json', 'application/x-www-form-urlencoded'],
        { parseAs: 'string', bodyLimit: 64000 },
        (_r, v, cb) => cb(null, v)
      );
      hooks.post<{ Params: { tenant: string }; Body: string }>(
        '/webhooks/service-notices/inbound/:tenant',
        async (req, rep) => {
          const t = req.params.tenant,
            vals = new URLSearchParams(req.body),
            remote = vals.get('From') ?? '',
            to = vals.get('To') ?? '',
            sid = vals.get('MessageSid') ?? '',
            text = vals.get('Body') ?? '';
          if (
            !/^SM[0-9a-f]{32}$/i.test(sid) ||
            !/^\+[1-9][0-9]{6,14}$/.test(remote) ||
            !/^\+[1-9][0-9]{6,14}$/.test(to)
          )
            N.deny('INVALID_INPUT', 'Invalid message.');
          const url = new URL(
            req.url,
            process.env.FSM_PUBLIC_WEBHOOK_ORIGIN ??
              process.env.FSM_API_ORIGIN ??
              'http://127.0.0.1:4000'
          ).href;
          const signature = String(
            req.headers[
              telephonyMode() === 'simulator' ? 'x-fsm-telephony-signature' : 'x-twilio-signature'
            ] ?? ''
          );
          const ok = await tx(pool, t, async (db) => {
            const s = await N.noticeSettings(db, t);
            if (to !== noticeSmsSender(t, s.country)) return false;
            const verified =
              telephonyMode() === 'simulator'
                ? await providerVerified(db, t, url, vals, signature)
                : verifyNoticeInbound(t, url, vals, signature);
            if (!verified) return false;
            const consent = classifySmsConsentReply(text);
            if (consent === 'none') {
              await N.yesReply(db, t, remote, sid, text, to);
              return true;
            }
            // A redelivered START or STOP must not reverse a newer consent decision.
            const receipt = await db.query(
              'INSERT INTO notice_sms_answers(tenant_id,provider_id,remote_address,accepted) VALUES($1,$2,$3,false) ON CONFLICT DO NOTHING',
              [t, sid, remote]
            );
            if (!receipt.rowCount) return true;
            if (consent === 'opt_out')
              await db.query(
                "INSERT INTO channel_suppressions(tenant_id,channel,address,scope,suppressed_at,reason) VALUES($1,'sms',$2,'all',now(),'reply') ON CONFLICT (tenant_id,address,channel,scope) WHERE resumed_at IS NULL DO NOTHING",
                [t, remote]
              );
            else
              await db.query(
                "UPDATE channel_suppressions SET resumed_at=now() WHERE tenant_id=$1 AND address=$2 AND channel='sms' AND scope='all' AND resumed_at IS NULL",
                [t, remote]
              );
            return true;
          });
          if (!ok) return rep.code(403).send();
          return rep.type('text/xml').send('<Response/>');
        }
      );
      hooks.post<{ Params: { tenant: string; id: string }; Body: string }>(
        '/webhooks/service-notices/simulator/:tenant/:id',
        async (req, rep) => {
          if (
            process.env.NODE_ENV === 'production' ||
            process.env.FSM_QUOTE_MESSAGES_MODE === 'production' ||
            telephonyMode() !== 'simulator'
          )
            return rep.code(404).send();
          const { id, tenant } = req.params,
            v = new URLSearchParams(req.body),
            sig = String(req.headers['x-fsm-telephony-signature'] ?? ''),
            url = new URL(
              req.url,
              process.env.FSM_PUBLIC_WEBHOOK_ORIGIN ??
                process.env.FSM_API_ORIGIN ??
                'http://127.0.0.1:4000'
            ).href;
          const ok = await tx(pool, tenant, async (db) => {
            if (
              !(await providerVerified(db, tenant, url, v, sig)) ||
              v.get('MessageSid') !== 'sim-' + id ||
              v.get('Status') !== 'delivered'
            )
              return false;
            const rows = await db.query(
              "SELECT FROM service_notice_deliveries WHERE tenant_id=$1 AND id=$2 AND state='sent' AND provider_ref=$3",
              [tenant, id, v.get('MessageSid')]
            );
            if (!rows.rowCount) return false;
            await db.query(
              "INSERT INTO message_delivery_events(tenant_id,message_id,event_type,provider_event_key,occurred_at) VALUES($1,$2,'delivered',$3,now()) ON CONFLICT DO NOTHING",
              [tenant, id, 'service:delivered:' + id]
            );
            return true;
          });
          return rep.code(ok ? 204 : 403).send();
        }
      );
      hooks.post<{ Params: { tenant: string; id: string }; Body: string }>(
        '/webhooks/service-notices/twilio/:tenant/:id',
        async (req, rep) => {
          const { tenant, id } = req.params,
            v = new URLSearchParams(req.body);
          if (
            !verifyTwilioDelivery(
              tenant,
              id,
              v,
              String(req.headers['x-twilio-signature'] ?? ''),
              'service-notices'
            )
          )
            return rep.code(403).send();
          const state = v.get('MessageStatus');
          if (!['sent', 'delivered', 'failed', 'undelivered'].includes(state ?? ''))
            return rep.code(204).send();
          await tx(pool, tenant, async (db) => {
            await db.query(
              `INSERT INTO message_delivery_events(tenant_id,message_id,event_type,provider_event_key,occurred_at) SELECT tenant_id,id,$3,$4,now() FROM service_notice_deliveries WHERE tenant_id=$1 AND id=$2 AND provider_ref=$5 AND channel='sms' ON CONFLICT DO NOTHING`,
              [
                tenant,
                id,
                state === 'undelivered' ? 'failed' : state,
                'twilio:' + v.get('MessageSid') + ':' + state,
                v.get('MessageSid'),
              ]
            );
          });
          return rep.code(204).send();
        }
      );
      hooks.post<{ Params: { tenant: string }; Body: string }>(
        '/webhooks/service-notices/resend/:tenant',
        async (req, rep) => {
          const t = req.params.tenant;
          if (
            !verifyResendDelivery(
              t,
              String(req.headers['svix-id'] ?? ''),
              String(req.headers['svix-timestamp'] ?? ''),
              req.body,
              String(req.headers['svix-signature'] ?? '')
            )
          )
            return rep.code(403).send();
          let event;
          try {
            event = JSON.parse(req.body);
          } catch {
            return rep.code(400).send();
          }
          const state = (
            {
              'email.sent': 'sent',
              'email.delivered': 'delivered',
              'email.opened': 'opened',
              'email.bounced': 'failed',
              'email.delivery_delayed': 'deferred',
            } as Record<string, string>
          )[event.type];
          if (state && state !== 'deferred')
            await tx(pool, t, (db) =>
              db.query(
                "INSERT INTO message_delivery_events(tenant_id,message_id,event_type,provider_event_key,occurred_at) SELECT tenant_id,id,$2,$3,now() FROM service_notice_deliveries WHERE tenant_id=$1 AND provider_ref=$4 AND channel='email' ON CONFLICT DO NOTHING",
                [t, state, String(req.headers['svix-id']), event.data?.email_id]
              )
            );
          return rep.code(204).send();
        }
      );
    });
  });
}
