import {
  setVoice,
  voiceOptions,
  guard,
  listLines,
  startLineProof,
  verifyLine,
  validForward,
  knowledgeList,
  saveKnowledge,
  publishDraft,
  importFaq
} from '../../../packages/domains/src/receptionist-operations.ts';
import { simCallback, providerPath } from '../../../packages/connectors/src/telephony.ts';
import { randomBytes, createHash } from 'node:crypto';
import { offerVoice, streamSandbox } from '../../../packages/connectors/src/voice-sandbox.ts';
import { localKey } from '../../../packages/connectors/src/telephony.ts';
import type { PoolClient } from 'pg';
import { GraphQLError } from 'graphql';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import type { TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import {
  currentCycle,
  fail,
  phone,
  reveal,
  VoiceError
} from '../../../packages/domains/src/receptionist-core.ts';
import {
  permission,
  staffThreads,
  staffMessages,
  humanNumber,
  startCustomerThread,
  threadTarget,
  sendStaff
} from '../../../packages/domains/src/communications.ts';
import { telephony, telephonyMode } from '../../../packages/connectors/src/telephony.ts';
import { registerReceptionist } from './receptionist-webhooks.ts';
export { registerReceptionist };
export const receptionistSchema = `
 type ReceptionistTestChallenge { code:String!, expiresAt:String! }
 type PhoneUsage { used:Int!, allowance:Int, overageMinor:Int!, pauseAtCap:Boolean!, unlimited:Boolean! }
 type AgentActivity { id:ID!, channel:String!, remote:String!, state:String!, outcome:String, recognized:Boolean!, requestId:ID, visitId:ID, greeting:String!, startedAt:String!, endedAt:String }
 type AgentTurn { speaker:String!, text:String!, sequence:Int!, at:String! }
 type AgentCallback { id:ID!, assignee:ID!, reason:String!, state:String! }
 type AgentTimeline { conversation:AgentActivity!, turns:[AgentTurn!]!, callbacks:[AgentCallback!]!, transferState:String,recorded:Boolean! }
 type AgentConfig { ambient:String!,delaySeconds:Int!, number:String!, formId:ID, timezone:String!, pauseAtCap:Boolean!, fallback:String!, voice:String!, voiceEnabled:Boolean!, smsEnabled:Boolean!, recoveryEnabled:Boolean!, allowCancel:Boolean!,allowReschedule:Boolean!,recordCalls:Boolean! }
 input AgentConfigInput { number:String!, formId:ID, timezone:String!, pauseAtCap:Boolean!, fallback:String!, voice:String!, voiceEnabled:Boolean!, smsEnabled:Boolean!, recoveryEnabled:Boolean!, delaySeconds:Int, ambient:String, callbackOwner:ID,allowCancel:Boolean,allowReschedule:Boolean,recordCalls:Boolean }
 input AgentMenuInput { priority:Int!, audience:String!, days:[Int!]!, start:String!, end:String!, greeting:String!, digit:String, action:String }
 input AgentRuleInput {keyword:String!,action:String!,destination:String,memberId:ID}
 type TextThread {id:ID!,name:String,remote:String!,unread:Boolean!,archived:Boolean!}
 type TextMessage {id:ID!,staffId:ID,author:String,body:String!,images:[ID!]!,direction:String!,channel:String!,source:String!}
 type SentStaffText {id:ID!,threadId:ID!}
 input StaffTextInput {threadId:ID!,commandId:ID!,body:String!,mediaIds:[ID!]}
 type KnowledgeEntry {id:ID!,familyId:ID!,kind:String!,body:String!,revision:Int!,active:Boolean!,approved:Boolean!,sourceUrl:String}
 type VoicePreset {voice:String!,ambient:String!,delaySeconds:Int!}
 type PhoneDestination {id:ID!,number:String!,verified:Boolean!,observed:Boolean!}
 type PhoneRoutingLine {id:ID!,number:String!,route:String!,forward:String,destinations:[PhoneDestination!]!}
 extend type Query {telephoneRoutingAvailable:Boolean!,receptionistKnowledge:[KnowledgeEntry!]!,telephoneRoutingLines(purpose:String!):[PhoneRoutingLine!]!,receptionistSimulator:Boolean!}
 extend type Mutation {configureAgentVoice(voice:String!,ambient:String!,delaySeconds:Int!):VoicePreset!,beginLineVerification(lineId:ID!,number:String!,purpose:String!):ID!,verifyForwardedLine(id:ID!,code:String!):Boolean!,saveReceptionistKnowledge(kind:String!,body:String!,revisesId:ID):ID!,setReceptionistKnowledgePublished(id:ID!,active:Boolean!):ID!,importReceptionistWebsiteFAQ(url:String!):[ID!]!,receiveReceptionistText(commandId:ID!,body:String!):ID!}
 type CommunicationAccess { receptionist:Boolean!, human:Boolean!, history:Boolean! }
 extend type Query {communicationAccess:CommunicationAccess!,receptionistUsage:PhoneUsage!,receptionistConfiguration:AgentConfig,receptionistActivity(limit:Int=30,after:ID):[AgentActivity!]!,receptionistConversation(id:ID!):AgentTimeline!,searchMessageThreads(search:String,unread:Boolean,archived:Boolean,after:ID,limit:Int):[TextThread!]!,communicationInbox(search:String,after:ID,limit:Int):[TextThread!]!,visibleThreadMessages(id:ID!,human:Boolean=true):[TextMessage!]!}
 extend type Mutation {startCustomerThread(clientId:ID!,contactId:ID!):ID!,testReceptionist:ID!,beginReceptionistTestNumber(number:String!):ReceptionistTestChallenge!,configureInboundCallRoute(numberId:ID!,route:String!,forward:String):ID!,configureReceptionistLine(input:AgentConfigInput!):AgentConfig!, configureGreetingMenu(input:AgentMenuInput!):ID!,setReceptionistRule(input:AgentRuleInput!):ID!,publishReceptionistKnowledge(kind:String!,body:String!):ID!, assignReceptionistCallback(id:ID!,memberId:ID!,state:String!):ID!,sendStaffText(input:StaffTextInput!):SentStaffText!,registerStaffNumber(number:String!):ID!,updateThreadIdentity(id:ID!,clientId:ID,unread:Boolean,archived:Boolean):ID!}
`;
async function staff<T>(
  ctx: ApiContext,
  write: boolean,
  work: (db: PoolClient, p: TrustedPolicyContext) => Promise<T>
) {
  try {
    return await withStaffContext(ctx, write, work);
  } catch (e) {
    if (e instanceof VoiceError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
const target = (p: TrustedPolicyContext) => ({ tenantId: p.account.id, id: p.account.id });
const cfgSql = `SELECT coalesce(s.background_sound,'none') ambient,s.answer_delay_seconds AS "delaySeconds",n.e164 number,s.form_id AS "formId",s.timezone,s.pause_at_cap AS "pauseAtCap",s.fallback_greeting fallback,s.voice_name voice,s.voice_enabled AS "voiceEnabled",s.sms_enabled AS "smsEnabled",s.recovery_enabled AS "recoveryEnabled",s.cancel_enabled AS "allowCancel",s.reschedule_enabled AS "allowReschedule",s.record_calls AS "recordCalls" FROM receptionist_settings s JOIN phone_numbers n ON(n.tenant_id,n.id)=(s.tenant_id,s.number_id) WHERE s.tenant_id=$1`;
const activityColumns = `c.id,c.channel,c.remote_address remote,c.state,c.outcome,c.recognized_contact IS NOT NULL recognized,c.intake_request_id AS "requestId",c.booking_visit_id AS "visitId",coalesce(c.greeting_snapshot,'') greeting,to_char(c.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "startedAt",to_char(c.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "endedAt"`;
interface Config {
  number: string;
  formId?: string;
  timezone: string;
  pauseAtCap: boolean;
  fallback: string;
  voice: string;
  voiceEnabled: boolean;
  smsEnabled: boolean;
  recoveryEnabled: boolean;
  delaySeconds?: number;
  ambient?: string;
  callbackOwner?: string;
  allowCancel?: boolean;
  allowReschedule?: boolean;
  recordCalls?: boolean;
}
async function bindNumber(
  db: PoolClient,
  p: TrustedPolicyContext,
  n: string,
  purpose: 'human' | 'receptionist'
) {
  phone(n);
  const t = p.account.id;
  if (
    !['US', 'GB', 'CA'].includes(p.account.country) ||
    !(['US', 'CA'].includes(p.account.country) ? /^\+1\d{10}$/ : /^\+44\d{9,10}$/).test(n)
  )
    fail('INVALID_INPUT', 'Use an eligible local number.');
  if (telephonyMode() === 'simulator')
    await db.query('INSERT INTO comms_simulator_keys(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [t]);
  const existing = (
    await db.query<{ id: string; provisioned_for: string }>(
      "SELECT id,provisioned_for FROM phone_numbers WHERE tenant_id=$1 AND e164=$2 AND registration_state='verified'",
      [t, n]
    )
  ).rows[0];
  if (existing) {
    if (existing.provisioned_for !== purpose)
      await db.query(
        "UPDATE phone_numbers SET provisioned_for='both',inbound_target=CASE WHEN $3='receptionist' THEN 'receptionist' ELSE inbound_target END WHERE tenant_id=$1 AND id=$2",
        [t, existing.id, purpose]
      );
    return existing.id;
  }
  const r = await telephony().registerNumber(t, n);
  return (
    await db.query<{ id: string }>(
      "INSERT INTO phone_numbers(tenant_id,e164,provider,provider_number_id,country,registration_state,inbound_target,provisioned_for) VALUES($1,$2,$3,$4,$5,'verified',$6,$7) RETURNING id",
      [
        t,
        n,
        telephonyMode() === 'simulator' ? 'simulator' : 'twilio',
        r.providerId,
        p.account.country,
        purpose === 'human' ? 'disabled' : 'receptionist',
        purpose
      ]
    )
  ).rows[0].id;
}
export const receptionistResolvers = {
  Query: {
    telephoneRoutingAvailable: (_: unknown, _a: unknown, c: ApiContext) =>
      staff(c, true, async (_db, p) => {
        try {
          guard(p, 'AP-105');
          return true;
        } catch (e) {
          if (e instanceof VoiceError && e.code === 'FORBIDDEN') return false;
          throw e;
        }
      }),
    receptionistKnowledge: (_: unknown, _a: unknown, c: ApiContext) => staff(c, true, knowledgeList),
    telephoneRoutingLines: (_: unknown, a: { purpose: string }, c: ApiContext) =>
      staff(c, true, (db, p) => listLines(db, p, a.purpose)),
    receptionistSimulator: (_: unknown, _a: unknown, c: ApiContext) =>
      staff(c, true, async (_db, p) => {
        guard(p, 'AP-080');
        return telephonyMode() === 'simulator';
      }),
    communicationAccess: (_: unknown, _args: unknown, ctx: ApiContext) =>
      staff(ctx, false, async (db, p) => {
        const number = await humanNumber(db, p.account.id);
        const allowed = (feature: string) => {
          try {
            permission(
              p,
              feature,
              'read',
              { tenantId: p.account.id, id: p.account.id, collection: true },
              { humanBoundNumber: !!number }
            );
            return true;
          } catch (e) {
            if (e instanceof VoiceError && e.code === 'FORBIDDEN') return false;
            throw e;
          }
        };
        return { receptionist: allowed('AP-079'), human: allowed('AP-100'), history: allowed('CC-017') };
      }),
    receptionistUsage: (_: unknown, _a: unknown, ctx: ApiContext) =>
      staff(ctx, false, async (db, p) => {
        permission(p, 'AP-079', 'read', target(p));
        const t = p.account.id,
          tier = p.account.subscription?.customAgreement?.basePlan ?? p.account.subscription?.plan ?? '',
          r = (
            await db.query<{ used: number; cost: number; pause: boolean }>(
              `SELECT c.used_count used,coalesce((SELECT sum(x.amount_minor)::int FROM receptionist_charges x WHERE x.tenant_id=c.tenant_id AND x.cycle_id=c.id),0) cost,coalesce(s.pause_at_cap,true) pause FROM receptionist_cycles c LEFT JOIN receptionist_settings s ON s.tenant_id=c.tenant_id WHERE c.tenant_id=$1 AND now()>=starts_at AND now()<ends_at ORDER BY starts_at DESC LIMIT 1`,
              [t]
            )
          ).rows[0];
        return {
          used: r?.used ?? 0,
          allowance: tier === 'Plus' ? null : 100,
          overageMinor: r?.cost ?? 0,
          pauseAtCap: r?.pause ?? true,
          unlimited: tier === 'Plus'
        };
      }),
    receptionistConfiguration: (_: unknown, _a: unknown, ctx: ApiContext) =>
      staff(ctx, false, async (db, p) => {
        permission(p, 'AP-079', 'read', target(p));
        return (await db.query(cfgSql, [p.account.id])).rows[0] ?? null;
      }),
    receptionistActivity: (_: unknown, a: { limit: number; after?: string }, ctx: ApiContext) =>
      staff(ctx, false, async (db, p) => {
        permission(p, 'AP-079', 'read', target(p));
        return (
          await db.query(
            `SELECT ${activityColumns} FROM receptionist_conversations c WHERE c.tenant_id=$1 AND ($2::uuid IS NULL OR (c.started_at,c.id)<(SELECT started_at,id FROM receptionist_conversations WHERE tenant_id=$1 AND id=$2)) ORDER BY c.started_at DESC,c.id DESC LIMIT $3`,
            [p.account.id, a.after ?? null, Math.min(100, Math.max(1, a.limit))]
          )
        ).rows;
      }),
    receptionistConversation: (_: unknown, { id }: { id: string }, ctx: ApiContext) =>
      staff(ctx, false, async (db, p) => {
        permission(p, 'AP-079', 'read', { tenantId: p.account.id, id });
        const t = p.account.id,
          conversation = (
            await db.query(
              `SELECT ${activityColumns} FROM receptionist_conversations c WHERE c.tenant_id=$1 AND c.id=$2`,
              [t, id]
            )
          ).rows[0];
        if (!conversation) fail('NOT_FOUND', 'Conversation unavailable.');
        const turns = (
            await db.query(
              'SELECT speaker,sequence,recorded_at,transcript_ciphertext FROM receptionist_turns WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY sequence',
              [t, id]
            )
          ).rows,
          callbacks = (
            await db.query(
              'SELECT id,member_id assignee,reason,state FROM receptionist_callbacks WHERE tenant_id=$1 AND conversation_id=$2',
              [t, id]
            )
          ).rows;
        return {
          conversation,
          callbacks,
          turns: await (async () => {
            const list = [];
            for (const r of turns)
              list.push({
                speaker: r.speaker,
                sequence: r.sequence,
                at: r.recorded_at.toISOString(),
                text: await reveal(db, t, id, r.transcript_ciphertext)
              });
            return list;
          })(),
          recorded: !!(
            await db.query(
              'SELECT FROM receptionist_audio_segments WHERE tenant_id=$1 AND conversation_id=$2 LIMIT 1',
              [t, id]
            )
          ).rowCount,
          transferState:
            (
              await db.query(
                'SELECT state FROM receptionist_transfers WHERE tenant_id=$1 AND conversation_id=$2',
                [t, id]
              )
            ).rows[0]?.state ?? null
        };
      }),
    searchMessageThreads: (_: unknown, a: Parameters<typeof staffThreads>[2], ctx: ApiContext) =>
      staff(ctx, false, (db, p) => staffThreads(db, p, a, true)),
    communicationInbox: (_: unknown, a: Parameters<typeof staffThreads>[2], ctx: ApiContext) =>
      staff(ctx, false, (db, p) => staffThreads(db, p, a, false)),
    visibleThreadMessages: (_: unknown, a: { id: string; human: boolean }, ctx: ApiContext) =>
      staff(ctx, false, (db, p) => staffMessages(db, p, a.id, a.human))
  },
  Mutation: {
    configureAgentVoice: (
      _: unknown,
      a: { voice: string; ambient: string; delaySeconds: number },
      c: ApiContext
    ) => staff(c, true, (db, p) => setVoice(db, p, a)),
    beginLineVerification: (
      _: unknown,
      a: { lineId: string; number: string; purpose: string },
      c: ApiContext
    ) => staff(c, true, (db, p) => startLineProof(db, p, a)),
    verifyForwardedLine: (_: unknown, a: { id: string; code: string }, c: ApiContext) =>
      staff(c, true, (db, p) => verifyLine(db, p, a.id, a.code)),
    saveReceptionistKnowledge: (
      _: unknown,
      a: { kind: string; body: string; revisesId?: string },
      c: ApiContext
    ) => staff(c, true, (db, p) => saveKnowledge(db, p, a)),
    setReceptionistKnowledgePublished: (_: unknown, a: { id: string; active: boolean }, c: ApiContext) =>
      staff(c, true, (db, p) => publishDraft(db, p, a.id, a.active)),
    importReceptionistWebsiteFAQ: (_: unknown, a: { url: string }, c: ApiContext) =>
      staff(c, true, (db, p) => importFaq(db, p, a.url)),
    receiveReceptionistText: async (
      _: unknown,
      a: { commandId: string; body: string },
      c: ApiContext
    ) => {
      const from = '+12025550119',
        sid = 'SM' + a.commandId.replaceAll('-', '');
      const auth = await staff(c, true, async (db, p) => {
        guard(p, 'AP-080');
        if (telephonyMode() !== 'simulator') fail('FORBIDDEN', 'Local text simulation is disabled.');
        if (!/^SM[0-9a-f]{32}$/i.test(sid) || !a.body.trim() || [...a.body].length > 1600)
          fail('INVALID_INPUT', 'Enter a test message up to 1,600 characters.');
        const t = p.account.id,
          cfg = (await db.query(cfgSql, [t])).rows[0];
        if (!cfg?.smsEnabled) fail('CONFLICT', 'Enable SMS answering on the dedicated line.');
        if (
          (
            await db.query(
              "SELECT FROM contact_methods WHERE tenant_id=$1 AND kind='phone' AND normalized_value=$2",
              [t, from]
            )
          ).rowCount
        )
          fail('CONFLICT', 'The reserved simulator identity belongs to a customer.');
        await db.query(
          'INSERT INTO receptionist_test_numbers(tenant_id,e164,verified_at,approved_by) VALUES($1,$2,now(),$3) ON CONFLICT DO NOTHING',
          [t, from, p.principal.id]
        );
        return { t, to: cfg.number, key: await localKey(db, t) };
      });
      const response = await simCallback(auth.key, providerPath(auth.t, 'sms'), {
        To: auth.to,
        From: from,
        MessageSid: sid,
        Body: a.body
      });
      if (!response.ok)
        throw new GraphQLError('The text could not be received.', { extensions: { code: 'CONFLICT' } });
      return staff(c, true, async (db, p) => {
        guard(p, 'AP-080');
        const r = await db.query(
          'SELECT c.id FROM receptionist_conversations c JOIN receptionist_turns r ON(r.tenant_id,r.conversation_id)=(c.tenant_id,c.id) WHERE c.tenant_id=$1 AND r.event_key=$2 AND c.remote_address=$3',
          [auth.t, sid, from]
        );
        if (!r.rowCount) fail('CONFLICT', 'This message did not start a conversation.');
        return r.rows[0].id;
      });
    },
    testReceptionist: async (_: unknown, _a: unknown, ctx: ApiContext) => {
      const data = await staff(ctx, true, async (db, p) => {
        permission(p, 'AP-080', 'write', target(p));
        if (telephonyMode() !== 'simulator')
          fail('FORBIDDEN', 'Test this production number from a verified telephone.');
        const t = p.account.id,
          config = (await db.query(cfgSql, [t])).rows[0];
        if (!config?.voiceEnabled) fail('CONFLICT', 'Enable voice answering first.');
        const number = '+12025550119';
        if (
          (
            await db.query(
              "SELECT FROM contact_methods WHERE tenant_id=$1 AND kind='phone' AND normalized_value=$2",
              [t, number]
            )
          ).rowCount
        )
          fail('CONFLICT', 'The reserved local test number matches a customer.');
        await db.query(
          'INSERT INTO receptionist_test_numbers(tenant_id,e164,verified_at,approved_by) VALUES($1,$2,now(),$3) ON CONFLICT DO NOTHING',
          [t, number, p.principal.id]
        );
        return { t, number, to: config.number, key: await localKey(db, t) };
      });
      const offered = await offerVoice(data.t, data.key, data.to, data.number);
      if (!offered.ticket || !offered.id)
        throw new GraphQLError('The line is unavailable.', { extensions: { code: 'CONFLICT' } });
      const call = await streamSandbox(data.t, data.key, offered);
      try {
        await call.say('hello');
        await call.close();
      } finally {
        call.end();
      }
      return offered.id;
    },
    beginReceptionistTestNumber: (_: unknown, { number }: { number: string }, ctx: ApiContext) =>
      staff(ctx, true, async (db, p) => {
        permission(p, 'AP-080', 'write', target(p));
        phone(number);
        const t = p.account.id;
        if (
          (
            await db.query(
              'SELECT FROM receptionist_test_challenges WHERE tenant_id=$1 AND e164=$2 AND expires_at>now() AND consumed_at IS NULL',
              [t, number]
            )
          ).rowCount
        )
          fail('CONFLICT', 'A verification is already pending for this phone.');
        const code = randomBytes(8).toString('hex').toUpperCase();
        const r = (
          await db.query(
            "INSERT INTO receptionist_test_challenges(tenant_id,requested_by,e164,code_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval '10 minutes') RETURNING expires_at",
            [t, p.principal.id, number, createHash('sha256').update(code).digest()]
          )
        ).rows[0];
        return { code: 'VERIFY ' + code, expiresAt: r.expires_at.toISOString() };
      }),
    configureInboundCallRoute: (
      _: unknown,
      a: { numberId: string; route: string; forward?: string },
      ctx: ApiContext
    ) =>
      staff(ctx, true, async (db, p) => {
        permission(p, 'AP-105', 'write', target(p));
        if (
          !['receptionist', 'forward', 'disabled'].includes(a.route) ||
          (a.route === 'forward' && !a.forward)
        )
          fail('INVALID_INPUT', 'Choose a route or forwarding telephone.');
        if (a.forward) {
          phone(a.forward);
          if (
            (
              await db.query(
                "SELECT FROM phone_numbers WHERE tenant_id=$1 AND e164=$2 AND registration_state='verified'",
                [p.account.id, a.forward]
              )
            ).rowCount
          )
            fail('INVALID_INPUT', 'Looped forwarding is unavailable.');
        }
        if (a.route === 'forward' && !(await validForward(db, p.account.id, a.numberId, a.forward!)))
          fail(
            'INVALID_INPUT',
            'Verify the business destination and remove inbound forwarding before connecting calls.'
          );
        if (a.route !== 'forward' && a.forward)
          fail('INVALID_INPUT', 'A destination applies only to business forwarding.');
        if (a.route === 'receptionist') {
          permission(p, 'AP-080', 'write', target(p));
          if (
            !(
              await db.query(
                'SELECT FROM receptionist_settings WHERE tenant_id=$1 AND number_id=$2 AND voice_enabled',
                [p.account.id, a.numberId]
              )
            ).rowCount
          )
            fail('INVALID_INPUT', 'Enable this receptionist line first.');
        }
        const r = await db.query(
          "UPDATE phone_numbers SET inbound_target=$3,forward_to_e164=$4 WHERE tenant_id=$1 AND id=$2 AND registration_state='verified' AND provisioned_for IN ('human','both') RETURNING id",
          [p.account.id, a.numberId, a.route, a.forward ?? null]
        );
        if (!r.rowCount) fail('NOT_FOUND', 'Registered staff number unavailable.');
        return a.numberId;
      }),
    configureReceptionistLine: (_: unknown, { input: i }: { input: Config }, ctx: ApiContext) =>
      staff(ctx, true, async (db, p) => {
        permission(p, 'AP-070', 'write', target(p));
        permission(p, 'AP-080', 'write', target(p));
        const t = p.account.id;
        if (
          !i.fallback.trim() ||
          i.fallback.length > 700 ||
          !i.voice.trim() ||
          i.voice.length > 50 ||
          (i.delaySeconds ?? 0) < 0 ||
          (i.delaySeconds ?? 0) > 60 ||
          (i.ambient?.length ?? 0) > 80
        )
          fail('INVALID_INPUT', 'Choose a valid voice, delay and fallback.');
        voiceOptions(i.voice, i.ambient ?? 'none', i.delaySeconds ?? 0);
        if (!(await db.query('SELECT FROM pg_timezone_names WHERE name=$1', [i.timezone])).rowCount)
          fail('INVALID_INPUT', 'Unknown timezone.');
        if (
          i.formId &&
          !(
            await db.query(
              "SELECT FROM booking_forms WHERE tenant_id=$1 AND id=$2 AND status='published'",
              [t, i.formId]
            )
          ).rowCount
        )
          fail('INVALID_INPUT', 'Select a published intake form.');
        if (
          i.callbackOwner &&
          !(
            await db.query("SELECT FROM members WHERE tenant_id=$1 AND id=$2 AND state='active'", [
              t,
              i.callbackOwner
            ])
          ).rowCount
        )
          fail('INVALID_INPUT', 'Select an active team member.');
        const n = await bindNumber(db, p, i.number, 'receptionist');
        await db.query(
          `INSERT INTO receptionist_settings(tenant_id,number_id,form_id,timezone,pause_at_cap,fallback_greeting,voice_name,voice_enabled,sms_enabled,recovery_enabled,answer_delay_seconds,callback_owner,background_sound) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(tenant_id) DO UPDATE SET number_id=excluded.number_id,form_id=excluded.form_id,timezone=excluded.timezone,pause_at_cap=excluded.pause_at_cap,fallback_greeting=excluded.fallback_greeting,voice_name=excluded.voice_name,voice_enabled=excluded.voice_enabled,sms_enabled=excluded.sms_enabled,recovery_enabled=excluded.recovery_enabled,answer_delay_seconds=excluded.answer_delay_seconds,callback_owner=excluded.callback_owner,background_sound=excluded.background_sound`,
          [
            t,
            n,
            i.formId,
            i.timezone,
            i.pauseAtCap,
            i.fallback,
            i.voice,
            i.voiceEnabled,
            i.smsEnabled,
            i.recoveryEnabled,
            i.delaySeconds ?? 0,
            i.callbackOwner ?? null,
            i.ambient ?? null
          ]
        );
        await db.query(
          'UPDATE receptionist_settings SET cancel_enabled=coalesce($2,cancel_enabled),reschedule_enabled=coalesce($3,reschedule_enabled),record_calls=coalesce($4,record_calls) WHERE tenant_id=$1',
          [t, i.allowCancel ?? null, i.allowReschedule ?? null, i.recordCalls ?? null]
        );
        await currentCycle(db, t, p.account.subscription?.plan ?? '');
        return (await db.query(cfgSql, [t])).rows[0];
      }),
    configureGreetingMenu: (
      _: unknown,
      {
        input: i
      }: {
        input: {
          priority: number;
          audience: string;
          days: number[];
          start: string;
          end: string;
          greeting: string;
          digit?: string;
          action?: string;
        };
      },
      ctx: ApiContext
    ) =>
      staff(ctx, true, async (db, p) => {
        permission(p, 'AP-069', 'write', target(p));
        if (
          !i.days.length ||
          i.days.some((x) => x < 1 || x > 7) ||
          !['known', 'unknown', 'all'].includes(i.audience) ||
          !/^([01]\d|2[0-3]):[0-5]\d$/.test(i.start) ||
          !/^([01]\d|2[0-3]):[0-5]\d$/.test(i.end) ||
          !i.greeting.trim() ||
          i.greeting.length > 1000 ||
          (i.digit &&
            (!/^[\d*#]$/.test(i.digit) ||
              !['booking', 'intake', 'transfer', 'callback'].includes(i.action ?? '')))
        )
          fail('INVALID_INPUT', 'Invalid greeting or keypad option.');
        const t = p.account.id,
          g = (
            await db.query(
              'INSERT INTO receptionist_greetings(tenant_id,audience,local_weekdays,local_starts,local_ends,priority,greeting) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(tenant_id,priority) DO UPDATE SET audience=excluded.audience,local_weekdays=excluded.local_weekdays,local_starts=excluded.local_starts,local_ends=excluded.local_ends,greeting=excluded.greeting RETURNING id',
              [t, i.audience, i.days, i.start, i.end, i.priority, i.greeting]
            )
          ).rows[0];
        if (i.digit)
          await db.query(
            'INSERT INTO receptionist_ivr_options(tenant_id,greeting_id,digit,action) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,greeting_id,digit) DO UPDATE SET action=excluded.action',
            [t, g.id, i.digit, i.action]
          );
        return g.id;
      }),
    setReceptionistRule: (
      _: unknown,
      {
        input: i
      }: { input: { keyword: string; action: string; destination?: string; memberId?: string } },
      ctx: ApiContext
    ) =>
      staff(ctx, true, async (db, p) => {
        permission(p, 'AP-069', 'write', target(p));
        if (
          !i.keyword.trim() ||
          i.keyword.length > 80 ||
          !['transfer_call', 'alert_staff', 'callback'].includes(i.action)
        )
          fail('INVALID_INPUT', 'Invalid escalation rule.');
        if (i.action === 'transfer_call') {
          phone(i.destination ?? '');
          if (
            (
              await db.query(
                "SELECT FROM phone_numbers WHERE tenant_id=$1 AND e164=$2 AND registration_state='verified'",
                [p.account.id, i.destination]
              )
            ).rowCount
          )
            fail('INVALID_INPUT', 'A transfer cannot route back into this number.');
        }
        return (
          await db.query(
            'INSERT INTO receptionist_rules(tenant_id,keyword,action,forward_to_e164,member_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,keyword) DO UPDATE SET action=excluded.action,forward_to_e164=excluded.forward_to_e164,member_id=excluded.member_id RETURNING id',
            [
              p.account.id,
              i.keyword.trim().toLowerCase(),
              i.action,
              i.destination ?? null,
              i.memberId ?? null
            ]
          )
        ).rows[0].id;
      }),
    publishReceptionistKnowledge: (_: unknown, a: { kind: string; body: string }, ctx: ApiContext) =>
      staff(ctx, true, (db, p) => saveKnowledge(db, p, { ...a, publish: true })),
    assignReceptionistCallback: (
      _: unknown,
      a: { id: string; memberId: string; state: string },
      ctx: ApiContext
    ) =>
      staff(ctx, true, async (db, p) => {
        if (!['open', 'acknowledged', 'complete'].includes(a.state))
          fail('INVALID_INPUT', 'Invalid callback state.');
        const existing = (
          await db.query<{ member_id: string }>(
            'SELECT member_id FROM receptionist_callbacks WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
            [p.account.id, a.id]
          )
        ).rows[0];
        if (!existing) fail('NOT_FOUND', 'Callback unavailable.');
        const decision = permission(p, 'AP-077', 'write', {
          tenantId: p.account.id,
          id: a.id,
          memberIds: [existing.member_id],
          ownerId: existing.member_id
        });
        if (a.memberId !== existing.member_id && decision.scope !== 'all')
          fail('FORBIDDEN', 'Reassignment requires access to all callbacks.');
        const r = await db.query(
          "UPDATE receptionist_callbacks cb SET member_id=m.id,state=$4,completed_at=CASE WHEN $4='complete' THEN now() END FROM members m WHERE cb.tenant_id=$1 AND cb.id=$2 AND m.tenant_id=cb.tenant_id AND m.id=$3 AND m.state='active' RETURNING cb.id",
          [p.account.id, a.id, a.memberId, a.state]
        );
        if (!r.rowCount) fail('NOT_FOUND', 'Callback unavailable.');
        return a.id;
      }),
    startCustomerThread: (
      _: unknown,
      { clientId, contactId }: { clientId: string; contactId: string },
      ctx: ApiContext
    ) => staff(ctx, true, (db, p) => startCustomerThread(db, p, clientId, contactId)),
    registerStaffNumber: (_: unknown, a: { number: string }, ctx: ApiContext) =>
      staff(ctx, true, async (db, p) => {
        permission(p, 'AP-104', 'write', target(p));
        return bindNumber(db, p, a.number, 'human');
      }),
    sendStaffText: (
      _: unknown,
      { input }: { input: Parameters<typeof sendStaff>[2] },
      ctx: ApiContext
    ) => staff(ctx, true, (db, p) => sendStaff(db, p, input)),
    updateThreadIdentity: (
      _: unknown,
      a: { id: string; clientId?: string; unread?: boolean; archived?: boolean },
      ctx: ApiContext
    ) =>
      staff(ctx, true, async (db, p) => {
        await staffMessages(db, p, a.id, true);
        permission(p, 'AP-101', 'write', (await threadTarget(db, p, a.id)).target, {
          humanBoundNumber: true
        });
        if (a.clientId && !['admin', 'owner'].includes(p.principal.role ?? ''))
          fail('FORBIDDEN', 'Assigning a different customer requires administrator access.');
        await db.query(
          'UPDATE communication_threads SET client_id=coalesce($3,client_id),unread=coalesce($4,unread),archived_at=CASE WHEN $5::boolean THEN now() WHEN $5=false THEN NULL ELSE archived_at END WHERE tenant_id=$1 AND id=$2',
          [p.account.id, a.id, a.clientId ?? null, a.unread ?? null, a.archived ?? null]
        );
        return a.id;
      })
  }
};
