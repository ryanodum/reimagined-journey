import { withStaffContext, type ApiContext } from './staff-context.ts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import * as v from '../../../packages/domains/src/voip.ts';
import { staffOperation } from './change-orders.ts';
import { recurringTransaction } from '../../../packages/domains/src/recurring-transaction.ts';
import { voicemailAudio, memberEndpoint, voipPath } from '../../../packages/connectors/src/voip.ts';
import {
  escapeXml,
  phoneOrigin,
  providerVerified,
  telephonyMode,
} from '../../../packages/connectors/src/telephony.ts';
import { startCall, VoiceError } from '../../../packages/domains/src/receptionist-core.ts';

export const voipSchema = `
 input VoipConfigInput {mode:String!,callerId:ID,record:Boolean!,forward:String}
 input NumberSearchInput {country:String!,area:String!}
 input ProvisionNumberInput {commandId:ID!,country:String!,number:String!}
 input VoipControlInput {callId:ID!,action:String!,digits:String,memberId:ID,groupId:ID,warm:Boolean}
 extend type Query {searchAvailableNumbers(input:NumberSearchInput!):[String!]!}
 extend type Mutation {configureVoipSettings(input:VoipConfigInput!):WaveRecord!,provisionPhoneNumber(input:ProvisionNumberInput!):WaveRecord!,
 controlVoipCall(input:VoipControlInput!):WaveRecord!,declineVoipCall(input:CallActionInput!):WaveRecord!}
 input LinkVoipCallerInput {callId:ID!,clientId:ID,name:String,commandId:ID!}
 extend type Mutation {linkVoipCaller(input:LinkVoipCallerInput!):WaveRecord!}
 input RingGroupInput{id:ID,name:String!,strategy:String,ringTimeoutSeconds:Int,fallbackAction:String,fallbackTarget:String,memberIds:[ID!]!,phoneNumberId:ID,active:Boolean}
 input TrackingSourceInput{phoneNumberId:ID!,name:String!,leadSource:String,utmSource:String,utmMedium:String,utmCampaign:String,active:Boolean}
 input ScreenPopInput{callId:ID,phoneE164:String}
 input IncomingCallInput{providerCallSid:String!,fromE164:String!,toE164:String!}
 input OutgoingCallInput{commandId:ID!,phoneNumberId:ID!,toE164:String!}
 input CallActionInput{callId:ID!,durationSeconds:Int,recordingRef:String}
 input VoicemailInput{callId:ID!,audioRef:String!,durationSeconds:Int,transcript:String}
 input CallChoiceFilter{search:String,offset:Int}
 extend type Query{callChoices(input:CallChoiceFilter!):Answers!,voipWorkspace:Answers!,listRingGroups:Answers!,listCallTrackingSources:Answers!,callerIdScreenPop(input:ScreenPopInput!):Answers!}
 extend type Mutation{voipDeviceToken:String,saveRingGroup(input:RingGroupInput!):WaveRecord!,saveCallTrackingSource(input:TrackingSourceInput!):WaveRecord!,
 receiveInboundVoipCall(input:IncomingCallInput!):Answers!,placeOutboundVoipCall(input:OutgoingCallInput!):WaveRecord!,
 answerVoipCall(input:CallActionInput!):WaveRecord!,completeVoipCall(input:CallActionInput!):WaveRecord!,recordVoipVoicemail(input:VoicemailInput!):Answers!}`;
export const voipResolvers = {
  Query: {
    searchAvailableNumbers: staffOperation(true, v.searchAvailableNumbers),
    callChoices: staffOperation(false, v.callChoices),
    voipWorkspace: staffOperation(false, v.voipWorkspace),
    listRingGroups: staffOperation(false, v.listRingGroups),
    listCallTrackingSources: staffOperation(false, v.listCallTrackingSources),
    callerIdScreenPop: staffOperation(false, v.callerIdScreenPop),
  },
  Mutation: {
    configureVoipSettings: staffOperation(true, v.configureVoipSettings),
    provisionPhoneNumber: staffOperation(true, v.provisionPhoneNumber),
    controlVoipCall: staffOperation(true, v.controlVoipCall),
    declineVoipCall: staffOperation(true, v.declineVoipCall),
    linkVoipCaller: staffOperation(true, v.linkVoipCaller),
    voipDeviceToken: staffOperation(true, v.voipDeviceToken),
    saveRingGroup: staffOperation(true, v.saveRingGroup),
    saveCallTrackingSource: staffOperation(true, v.saveCallTrackingSource),
    receiveInboundVoipCall: staffOperation(true, v.receiveInboundVoipCall),
    placeOutboundVoipCall: staffOperation(true, v.placeOutboundVoipCall),
    answerVoipCall: staffOperation(true, v.answerVoipCall),
    completeVoipCall: staffOperation(true, v.completeVoipCall),
    recordVoipVoicemail: staffOperation(true, v.recordVoipVoicemail),
  },
};

export async function ringCall(db: PoolClient, t: string, callId: string, index = 0): Promise<string> {
  const call = (
    await db.query(
      `SELECT v.*,g.strategy,g.ring_timeout_seconds,g.fallback_action,g.fallback_target FROM voip_calls v LEFT JOIN voip_ring_groups g
    ON(g.tenant_id,g.id)=(v.tenant_id,v.ring_group_id) AND g.active WHERE v.tenant_id=$1 AND v.id=$2`,
      [t, callId],
    )
  ).rows[0];
  if (!call || call.state !== 'ringing') return '<Hangup/>';
  const members = (
    await db.query(
      `SELECT gm.member_id FROM voip_ring_group_members gm JOIN members m ON(m.tenant_id,m.id)=(gm.tenant_id,gm.member_id)
    WHERE gm.tenant_id=$1 AND gm.ring_group_id=$2 AND gm.active AND m.state='active' ORDER BY gm.position,gm.id`,
      [t, call.strategy ? call.ring_group_id : null],
    )
  ).rows;
  const settings=await v.voipSettings(db,t),origin=phoneOrigin(await v.voiceMode(db,t));
  const url = (action: string) => escapeXml(origin + voipPath(t, action));
  if (index < members.length) {
    const round =
      call.strategy === 'round_robin'
        ? Number(
            (
              await db.query(
                'SELECT count(*) FROM voip_calls WHERE tenant_id=$1 AND ring_group_id=$2 AND (started_at,id)<($3,$4)',
                [t, call.ring_group_id, call.started_at, call.id],
              )
            ).rows[0].count,
          )
        : 0;
    const next = call.strategy === 'simultaneous' ? members : [members[(index + round) % members.length]];
    const targets = next
      .map((m) => {
        const end = memberEndpoint(t, m.member_id),
          tag = end.startsWith('client:') ? 'Client' : 'Number';
        const target =
          tag === 'Client'
            ? '<Identity>' +
              escapeXml(end.slice(7)) +
              '</Identity><Parameter name="callId" value="' +
              callId +
              '"/>'
            : escapeXml(end);
        return (
          '<' +
          tag +
          ' statusCallbackEvent="answered" statusCallback="' +
          url('answer/' + callId + '/' + m.member_id) +
          '">' +
          target +
          '</' +
          tag +
          '>'
        );
      })
      .join('');
    return (
      '<Dial timeout="' +
      call.ring_timeout_seconds +
      '"' +
      (settings.recording_enabled
        ? ' record="record-from-answer" recordingStatusCallback="' + url('status') + '"'
        : '') +
      ' answerOnBridge="true" action="' +
      url('next/' + callId + '/' + (call.strategy === 'simultaneous' ? members.length : index + 1)) +
      '">' +
      targets +
      '</Dial>'
    );
  }
  if ((call.fallback_action === 'forward' && call.fallback_target)||(!call.strategy && settings.forward_to))
    return (
      '<Dial action="' +
      url('status') +
      '"><Number>' +
      escapeXml(call.fallback_target || settings.forward_to) +
      '</Number></Dial>'
    );
  if (call.fallback_action === 'receptionist') {
    const session = await startCall(
      db,
      t,
      call.to_e164,
      call.from_e164,
      call.provider_call_sid,
      'voice',
      true,
    ).catch((error) => {
      if (error instanceof VoiceError && (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN'))
        return null;
      throw error;
    });
    if (session?.active)
      return (
        '<Say>' +
        escapeXml(session.message) +
        '</Say><Connect><Stream url="' +
        escapeXml(origin.replace(/^http/, 'ws') + '/v1/voice/stream/' + t + '/' + session.id) +
        '"><Parameter name="ticket" value="' +
        escapeXml(session.token!) +
        '"/></Stream></Connect>'
      );
  }
  return (
    '<Say>Please leave a message after the tone.</Say><Record maxLength="120" recordingStatusCallback="' +
    url('record/' + callId) +
    '" transcribe="true" transcribeCallback="' +
    url('transcript/' + callId) +
    '"/>'
  );
}

export function registerVoip(
  app: FastifyInstance,
  pool: Pool,
  staffSession: (request: FastifyRequest) => Promise<ApiContext>,
) {
  app.get<{ Params: { id: string } }>('/v1/voip/calls/:id/recording', async (req, reply) => {
    const ctx = await staffSession(req);
    const audio = await withStaffContext(ctx, false, async (db, policy) => ({
      ref: await v.callRecording(db, { actor: ctx.actor, policy }, req.params.id),
      mode: await v.voiceMode(db, ctx.actor.tenantId),
    }));
    if (!audio.ref) return reply.code(404).send();
    return reply
      .header('cache-control', 'private, no-store')
      .type('audio/wav')
      .send(await voicemailAudio(ctx.actor.tenantId, audio.ref, audio.mode));
  });
  app.get<{ Params: { id: string } }>('/v1/voip/voicemails/:id/audio', async (req, reply) => {
    const ctx = await staffSession(req);
    const audio = await withStaffContext(ctx, true, async (db, policy) => ({
      ref: await v.recordingForPlayback(db, { actor: ctx.actor, policy }, req.params.id),
      mode: await v.voiceMode(db, ctx.actor.tenantId),
    })).catch(() => null);
    if (!audio?.ref) return reply.code(404).send();
    return reply
      .header('cache-control', 'private, no-store')
      .type('audio/wav')
      .send(await voicemailAudio(ctx.actor.tenantId, audio.ref,audio.mode));
  });
  app.register(async (router) => {
    router.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, val, done) => done(null, val),
    );
    router.post<{ Params: { tenant: string; '*': string }; Body: string }>(
      '/webhooks/voip/:tenant/*',
      async (req, reply) => {
        const t = req.params.tenant,
          operation = req.params['*'],
          [kind, callId, arg] = operation.split('/');
        const fields = new URLSearchParams(req.body),
          get = (key: string) => fields.get(key) ?? '';
        const xml = await recurringTransaction(pool, t, async (db) => {
          const mode=await v.voiceMode(db,t);
          const signed = await providerVerified(
            db,
            t,
            phoneOrigin(mode) + voipPath(t, operation),
            fields,
            String(
              req.headers[
                mode === 'simulator' ? 'x-fsm-telephony-signature' : 'x-twilio-signature'
              ] ?? '',
            ),mode,
          );
          if (!signed) return null;
          if (kind === 'inbound') {
            const call = await v.logInbound(db, t, {
              providerCallSid: get('CallSid'),
              toE164: get('To'),
              fromE164: get('From'),
            });
            return ringCall(db, t, call.id);
          }
          if (kind === 'record' || kind === 'transcript') {
            await v.storeVoicemail(db, t, {
              callId,
              audioRef: get('RecordingUrl') || 'twilio:/' + get('RecordingSid'),
              durationSeconds: Number(get('RecordingDuration')),
              transcript: get('TranscriptionText'),
              failed: get('TranscriptionStatus') === 'failed',
            });
          } else if (kind === 'answer') {
            await db.query(
              "UPDATE voip_calls SET state='in_progress',answered_at=now(),answered_by_member_id=$3 WHERE tenant_id=$1 AND id=$2 AND state='ringing'",
              [t, callId, arg],
            );
          } else if (kind === 'next' && get('DialCallStatus') !== 'completed')
            return ringCall(db, t, callId, Number(arg));
          else if (kind === 'next' || kind === 'status') {
            const status = get('DialCallStatus') || get('CallStatus');
            await db.query(
              `UPDATE voip_calls SET recording_ref=coalesce(nullif($5,''),recording_ref),
            state=CASE WHEN state IN ('missed','voicemail','completed') THEN state WHEN $3='in-progress' THEN 'in_progress' WHEN $3='completed' THEN 'completed'
                WHEN $3 IN ('failed','busy','no-answer','canceled') THEN 'missed' ELSE state END,
            answered_at=CASE WHEN $3='in-progress' THEN coalesce(answered_at,now()) ELSE answered_at END,
            answered_by_member_id=CASE WHEN direction='outbound' AND $3='in-progress' THEN initiated_by_member_id ELSE answered_by_member_id END,
            ended_at=CASE WHEN $3 IN ('completed','failed','busy','no-answer','canceled') THEN coalesce(ended_at,now()) ELSE ended_at END,
            duration_seconds=coalesce(nullif($4,'')::int,duration_seconds),updated_at=now() WHERE tenant_id=$1 AND provider_call_sid=$2`,
              [
                t,
                get('CallSid'),
                status,
                get('DialCallDuration') || get('CallDuration'),
                get('RecordingUrl'),
              ],
            );
          }
          return '';
        });
        return xml === null
          ? reply.code(403).send()
          : reply.type('text/xml').send('<Response>' + xml + '</Response>');
      },
    );
  });
}
