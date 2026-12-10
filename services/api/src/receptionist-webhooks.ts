import { admit } from './budget.ts';
import {ringCall} from './voip.ts';
import {redirectVoice} from '../../../packages/connectors/src/voip.ts';
import {logInbound,voiceMode} from '../../../packages/domains/src/voip.ts';
import { voiceProfiles } from '../../../packages/connectors/src/receptionist-audio.ts';
import { routeIncoming } from '../../../packages/domains/src/receptionist-operations.ts';
import { yesReply } from '../../../packages/domains/src/service-notices.ts';
import { receptionistSmsAction } from '../../../packages/domains/src/receptionist-sms.ts';
import { configuredPlaces, type AddressPort } from '../../../packages/connectors/src/places.ts';
import { registerVoiceRecordings, recordingWriter } from './voice-recordings.ts';
import { proveCallerPhone } from '../../../packages/domains/src/receptionist-changes.ts';
import { inspectTextImage, storeTextImage, bindTextImages } from '../../../packages/domains/src/message-images.ts';
import { readSimulatedPhoneMedia, downloadPhoneMedia } from '../../../packages/connectors/src/phone-media.ts';
import { randomUUID } from 'node:crypto';
import { registerTextImages } from './text-images.ts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import type { Pool, PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { vehicleTransaction } from './vehicle.ts';
import {
  escapeXml,
  localKey,
  phoneOrigin,
  providerPath,
  providerVerified,
  telephony,
  telephonyMode
} from '../../../packages/connectors/src/telephony.ts';
import { assistantTextRail, type AssistantProvider } from '../../../packages/connectors/src/assistant-llm.ts';
import { voiceAgent, type RealtimeVoice } from '../../../packages/connectors/src/voice-agent.ts';
import {
  agentPolicy,
  appendTurn,
  configuration,
  conv,
  engage,
  reveal,
  fail,
  startCall,
  verifyStream,
  VoiceError
} from '../../../packages/domains/src/receptionist-core.ts';
import {
  agentTool,
  transferResult,
  type AgentCommand
} from '../../../packages/domains/src/receptionist-tools.ts';
import {
  deliverStatus,
  finishCall,
  inboundStop,
  message,
  smsConsent
} from '../../../packages/domains/src/communications.ts';
export const MAX_VOICE_SESSION_MS = 15 * 60_000;
export const VOICE_INACTIVITY_TIMEOUT_MS = 60_000;
// Twilio streams mu-law frames throughout silence. Ignore near-zero samples on both signs.
export function hasVoiceActivity(bytes: Buffer) {
  return bytes.some(sample => (sample & 0x7f) < 100);
}
const validId = (s: string) => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(s);
const xml = (r: FastifyReply, s: string) =>
  r
    .type('text/xml; charset=utf-8')
    .header('cache-control', 'no-store')
    .send('<?xml version="1.0" encoding="UTF-8"?><Response>' + s + '</Response>');
function sig(h: Record<string, unknown>,mode=telephonyMode()) {
  const s = h[mode === 'simulator' ? 'x-fsm-telephony-signature' : 'x-twilio-signature'];
  return typeof s === 'string' ? s : '';
}
async function txn<T>(pool: Pool, t: string, fn: (db: PoolClient) => Promise<T>) {
  if (!validId(t)) fail('NOT_FOUND', 'Unknown endpoint.');
  return vehicleTransaction(pool, t, async (db) => {
    await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [t]);
    return fn(db);
  });
}
// A dialogue can discover a needed address lookup only after reading its encrypted state.
// Roll that attempt back, resolve the lookup, then re-read and apply the current dialogue.
class PendingAddressLookup {
  readonly resolve: () => Promise<void>;
  constructor(resolve: () => Promise<void>) {
    this.resolve = resolve;
  }
}
async function withAddressLookups<T>(provider: AddressPort, work: (places: AddressPort) => Promise<T>) {
  function deferred<C, A, R>(lookup: (ctx: C, args: A) => Promise<R>) {
    const cache = new Map<string, R>();
    return async (ctx: C, args: A) => {
      const key = JSON.stringify(args);
      if (cache.has(key)) return cache.get(key)!;
      throw new PendingAddressLookup(async () => {
        cache.set(key, await lookup(ctx, args));
      });
    };
  }
  const reads = {
    autocomplete: deferred(provider.autocomplete.bind(provider)),
    place: deferred(provider.place.bind(provider))
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return await work(reads);
    } catch (error) {
      if (!(error instanceof PendingAddressLookup)) throw error;
      if (attempt >= 3) fail('CONFLICT', 'The conversation changed. Please retry.');
      await error.resolve();
    }
  }
}
async function runTool(
  pool: Pool,
  t: string,
  id: string,
  key: string,
  kind: AgentCommand,
  input: Record<string, unknown>
) {
  const r = await txn(pool, t, (db) => agentTool(db, t, id, key, kind, input));
  if (kind === 'escalate' && r.transferRequested) {
    const pending = await txn(pool, t, async (db) => {
      const transfer = (
        await db.query<{ destination: string }>(
          "UPDATE receptionist_transfers SET state='submitted' WHERE tenant_id=$1 AND conversation_id=$2 AND state='pending' RETURNING destination",
          [t, id]
        )
      ).rows[0];
      if (!transfer) return null;
      const c = await conv(db, t, id),
        s = await configuration(db, t);
      return {
        key: telephonyMode() === 'simulator' ? await localKey(db, t) : null,
        m: {
          tenant: t,
          conversation: id,
          callSid: c.provider_session_id,
          destination: transfer.destination,
          from: s.number
        }
      };
    });
    if (pending) {
      const state = await telephony().transfer(pending.key, pending.m);
      if (state === 'failed') await txn(pool, t, (db) => transferResult(db, t, id, false));
      if (state === 'uncertain')
        await txn(pool, t, (db) =>
          db.query(
            "UPDATE receptionist_transfers SET state='uncertain' WHERE tenant_id=$1 AND conversation_id=$2 AND state='submitted'",
            [t, id]
          )
        );
    }
  }
  return r;
}
export function registerReceptionist(
  app: FastifyInstance,
  pool: Pool,
  staffSession?: (req: FastifyRequest) => Promise<import('./staff-context.ts').ApiContext>
) {
  const places = configuredPlaces();
  if (staffSession) {
    registerTextImages(app, pool, staffSession);
    registerVoiceRecordings(app, staffSession);
  }
  app.register(async (api) => {
    await api.register(websocket, { options: { maxPayload: 32 * 1024 } });
    api.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 96 * 1024 },
      (_req, value, done) => done(null, value)
    );
    api.setErrorHandler((error, req, rep) => {
      if (error instanceof VoiceError)
        return rep
          .code({ INVALID_INPUT: 422, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409 }[error.code])
          .send({ error: error.code });
      req.log.error(
        { errorName: error instanceof Error ? error.name : 'Error' },
        'Telephony operation failed'
      );
      return rep.code(500).send({ error: 'Provider unavailable' });
    });
    type Path = { tenant: string; kind: string; id?: string };
    async function webhook(
      t: string,
      kind: string,
      id: string | undefined,
      reqBody: string,
      headers: Record<string,unknown>,
      rep: FastifyReply
    ) {
      if (
        !['call', 'sms', 'terminal', 'transfer', 'delivery'].includes(kind) ||
        (id && !validId(id)) ||
        !validId(t)
      )
        return rep.code(404).send();
      const d = new URLSearchParams(reqBody);
      const path = providerPath(t, kind as Parameters<typeof providerPath>[1], id);
      const mode=await vehicleTransaction(pool,t,db=>voiceMode(db,t));
      const verified = await vehicleTransaction(pool, t, (db) =>
        providerVerified(db, t, phoneOrigin(mode) + path, d, sig(headers,mode),mode)
      );
      if (!verified) return rep.code(403).send();
      const param = (name: string) => d.get(name) ?? '';
      if (kind === 'call') {
        const routing = await txn(pool, t, async (db) => {
          const route = await routeIncoming(db, t, param('To'), param('From'), param('ForwardedFrom'));
          if (route.route === 'disabled') return { ...route, twiml: null };
          const call = await logInbound(db, t, {
            providerCallSid: param('CallSid'),
            fromE164: param('From'),
            toE164: param('To'),
          });
          if (route.route === 'ring_group') return { ...route, twiml: await ringCall(db, t, call.id) };
          if (route.route === 'receptionist')
            await db.query(
              "UPDATE voip_calls SET state='in_progress',answered_at=coalesce(answered_at,now()) WHERE tenant_id=$1 AND id=$2 AND state='ringing'",
              [t, call.id],
            );
          return { ...route, twiml: null };
        });
        if (routing.twiml) return xml(rep, routing.twiml);
        if (routing.route === 'disabled') return xml(rep, '<Reject reason="busy"/>');
        if (routing.route === 'forward' && routing.number)
          return xml(
            rep,
            '<Dial timeout="25" answerOnBridge="true">' + escapeXml(routing.number) + '</Dial>'
          );
        const c = await txn(pool, t, (db) => startCall(db, t, param('To'), param('From'), param('CallSid')));
        if (!c.active)
          return xml(
            rep,
            c.forward
              ? '<Dial>' + escapeXml(c.forward) + '</Dial>'
              : '<Say>' + escapeXml(c.message) + '</Say><Hangup/>'
          );
        const url = phoneOrigin(mode).replace(/^http/, 'ws') + `/v1/voice/stream/${t}/${c.id}`;
        return xml(
          rep,
          (c.delay ? `<Pause length="${Math.min(60, c.delay)}"/>` : '') +
            `<Say voice="${voiceProfiles[c.voice]?.carrier ?? 'Polly.Joanna'}">${escapeXml(c.message)}</Say><Connect><Stream url="${escapeXml(url)}"><Parameter name="ticket" value="${escapeXml(c.token!)}"/></Stream></Connect>`
        );
      }
      if (kind === 'terminal') {
        if (['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(param('CallStatus')))
          await txn(pool, t, async (db) => {
            await finishCall(db, t, param('CallSid'));
            await db.query(`UPDATE voip_calls SET state=CASE WHEN state='in_progress' THEN 'completed' ELSE 'missed' END,
              ended_at=now(),duration_seconds=coalesce(nullif($3,'')::int,duration_seconds),updated_at=now()
              WHERE tenant_id=$1 AND provider_call_sid=$2 AND direction='inbound' AND state IN ('ringing','in_progress')`,
              [t,param('CallSid'),param('CallDuration')]);
          });
        return rep.code(204).send();
      }
      if (kind === 'transfer' && id) {
        await txn(pool, t, async (db) => {
          const c = await conv(db, t, id);
          if (c.provider_session_id !== param('CallSid')) fail('FORBIDDEN', 'Call mismatch.');
          await transferResult(db, t, id, param('DialCallStatus') === 'completed');
        });
        return xml(rep, '<Say>Thank you for calling.</Say><Hangup/>');
      }
      if (kind === 'delivery' && id) {
        await vehicleTransaction(pool, t, (db) =>
          deliverStatus(db, t, id, param('MessageSid'), param('MessageStatus'))
        );
        return rep.code(204).send();
      }
      if (kind === 'sms') {
        const to = param('To'),
          from = param('From'),
          sid = param('MessageSid'),
          body = param('Body');
        if (
          !/^SM[0-9a-f]{32}$/i.test(sid) ||
          (!body && !Number(param('NumMedia'))) ||
          [...body].length > 1600
        )
          fail('INVALID_INPUT', 'Invalid inbound message.');
        const mediaCount = Number(param('NumMedia') || '0');
        const inbound = await txn(pool, t, async (db) => {
          const prior = (
            await db.query(
              'SELECT id,inbound_pending FROM communication_messages WHERE tenant_id=$1 AND provider_message_id=$2',
              [t, sid]
            )
          ).rows[0];
          if (prior && !prior.inbound_pending) return;
          if (!prior && body && (await inboundStop(db, t, to, from, sid, body))) return;
          const sender = await admit(db,'sms_sender',t.toLowerCase()+'/'+from,1);
          const budget = sender.allowed ? await admit(db,'sms_tenant',t.toLowerCase(),1) : sender;
          if (!budget.allowed) return { limited: budget.wait_seconds };
          const hasDialogue = (
            await db.query(
              "SELECT FROM receptionist_conversations c JOIN phone_numbers n ON (n.tenant_id,n.id)=(c.tenant_id,c.number_id) WHERE c.tenant_id=$1 AND n.e164=$2 AND c.remote_address=$3 AND c.channel='sms' AND c.state='engaged' AND c.stream_expires>now() AND c.sms_dialogue IS NOT NULL",
              [t, to, from]
            )
          ).rowCount;
          const n = (
            await db.query(
              "SELECT id,inbound_target,provisioned_for FROM phone_numbers WHERE tenant_id=$1 AND e164=$2 AND registration_state='verified'",
              [t, to]
            )
          ).rows[0];
          if (!n) fail('NOT_FOUND', 'Unknown telephone number.');
          const recipients = (
            await db.query(
              "SELECT DISTINCT c.client_id FROM contacts c JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id) WHERE m.tenant_id=$1 AND m.kind='phone' AND m.normalized_value=$2 LIMIT 2",
              [t, from]
            )
          ).rows;
          const client = recipients.length === 1 ? recipients[0].client_id : null;
          const proof = !prior && (await proveCallerPhone(db, t, to, from, body));
          const confirmed = !prior && !hasDialogue && body && await yesReply(db, t, from, sid, body, to);
          const verification = body.trim().match(/^VERIFY ([0-9A-F]{16})$/i);
          if (verification) {
            const row = (
              await db.query(
                'UPDATE receptionist_test_challenges SET consumed_at=now() WHERE tenant_id=$1 AND e164=$2 AND code_hash=$3 AND consumed_at IS NULL AND expires_at>now() RETURNING requested_by',
                [t, from, createHash('sha256').update(verification[1].toUpperCase()).digest()]
              )
            ).rows[0];
            if (row)
              await db.query(
                'INSERT INTO receptionist_test_numbers(tenant_id,e164,verified_at,approved_by) VALUES($1,$2,now(),$3) ON CONFLICT DO NOTHING',
                [t, from, row.requested_by]
              );
          }
          const agent = !!(
            await db.query(
              'SELECT FROM receptionist_settings WHERE tenant_id=$1 AND number_id=$2 AND sms_enabled',
              [t, n.id]
            )
          ).rowCount;
          const received = await message(db, t, {
            number: n.id,
            remote: from,
            client,
            source: verification || proof || confirmed ? 'transactional' : agent ? 'receptionist' : 'manual',
            direction: 'inbound',
            body: verification || /^CALL [A-F0-9]{10}$/i.test(body.trim()) ? 'Phone verification response.' : body,
            mediaOnly: !!Number(param('NumMedia')),
            key: 'inbound:' + sid,
            providerId: sid
          });
          if (verification || confirmed || (proof && proof.channel !== 'sms')) return;
          if (!prior)
            await db.query(
              'UPDATE communication_messages SET inbound_pending=true WHERE tenant_id=$1 AND id=$2',
              [t, received.id]
            );
          return { received, n, agent, client, hasDialogue };
        });
        if (!inbound) return xml(rep, '');
        if (inbound.limited !== undefined) return rep.header('retry-after',inbound.limited).code(429).send();
        const { received, n, agent, client, hasDialogue } = inbound;
        let issue: 'media_unavailable' | 'reply_unavailable' = 'media_unavailable';
        try {
          if (!Number.isInteger(mediaCount) || mediaCount < 0 || mediaCount > 10) fail('INVALID_INPUT','Invalid MMS image count.');
          const media = Array.from({ length: mediaCount }, (_, i) => ({
            mime: param('MediaContentType' + i),
            ref: param('MediaUrl' + i)
          }));
          const boundImages = async (db: PoolClient) =>
            (
              await db.query<{ asset_id: string }>(
                'SELECT asset_id FROM message_media WHERE tenant_id=$1 AND message_id=$2 ORDER BY position',
                [t, received.id]
              )
            ).rows.map((row) => row.asset_id);
          const pendingMedia = mediaCount
            ? await txn(pool, t, async (db) => {
                const country = (await db.query('SELECT country FROM tenants WHERE id=$1',[t])).rows[0]?.country;
                if (country === 'GB') fail('INVALID_INPUT','Incoming MMS is unavailable in the UK.');
                if ((await boundImages(db)).length) return [];
                if (telephonyMode() !== 'simulator') return media.map((m) => ({ ...m, bytes: null }));
                return Promise.all(
                  media.map(async (m) => ({
                    ...m,
                    bytes: await readSimulatedPhoneMedia(db, t, sid, m.ref, m.mime)
                  }))
                );
              })
            : [];
          const images: Awaited<ReturnType<typeof inspectTextImage>>[] = [];
          for (const { mime, ref, bytes } of pendingMedia) {
            images.push(await inspectTextImage(bytes ?? (await downloadPhoneMedia(t, sid, ref, mime)), mime));
          }
          const takePending = async (db: PoolClient) =>
            !!(
              await db.query(
                'UPDATE communication_messages SET inbound_pending=false WHERE tenant_id=$1 AND id=$2 AND inbound_pending RETURNING id',
                [t, received.id]
              )
            ).rowCount;
          const saveReply = async (db: PoolClient, conversationId: string, reply: string) => {
            const cons = await smsConsent(db, t, from, n.id);
            if (cons.purposeAllowed && !cons.optedOut)
              await message(db, t, {
                number: n.id,
                remote: from,
                client,
                source: 'receptionist',
                direction: 'outbound',
                body: reply,
                key: 'reply:' + sid
              });
            await appendTurn(db, t, conversationId, sid + ':reply', 'assistant', reply);
            await db.query(
              "UPDATE receptionist_conversations SET stream_expires=now()+interval '24 hours' WHERE tenant_id=$1 AND id=$2 AND channel='sms'",
              [t, conversationId]
            );
          };
          const completion = await withAddressLookups(places, (reads) =>
            txn(pool, t, async (db) => {
              if (!(await takePending(db))) return;
              const imageIds = mediaCount ? await boundImages(db) : [];
              if (!imageIds.length && images.length) {
                for (const image of images)
                  imageIds.push(await storeTextImage(db, t, received.threadId, null, randomUUID(), image));
                await bindTextImages(db, t, received.threadId, received.id, null, imageIds);
                if (telephonyMode() === 'simulator')
                  await db.query('DELETE FROM comms_sim_inbound_media WHERE tenant_id=$1 AND message_sid=$2', [
                    t,
                    sid
                  ]);
              }
              issue = 'reply_unavailable';
              if (!agent || (!body && (!hasDialogue || !imageIds.length))) return;
              const inboundConsent = await smsConsent(db, t, from, n.id);
              if (inboundConsent.optedOut || !inboundConsent.purposeAllowed) return;
              // A retried completion must use the original conversation and must not apply a dialogue action twice.
              const recorded = (
                await db.query<{ conversation_id: string }>(
                  "SELECT conversation_id FROM receptionist_turns WHERE tenant_id=$1 AND event_key=$2 AND speaker='caller'",
                  [t, sid]
                )
              ).rows[0];
              let conversationId = recorded?.conversation_id;
              if (!conversationId) {
                const previous = (
                  await db.query<{ provider_session_id: string }>(
                    "SELECT provider_session_id FROM receptionist_conversations WHERE tenant_id=$1 AND channel='sms' AND remote_address=$2 AND number_id=$3 AND state='engaged' AND stream_expires>now() ORDER BY started_at DESC LIMIT 1",
                    [t, from, n.id]
                  )
                ).rows[0];
                const c = await startCall(db, t, to, from, previous?.provider_session_id ?? sid, 'sms');
                if (!c.active || !c.id) return;
                const obj = await conv(db, t, c.id);
                await engage(db, t, obj);
                await appendTurn(db, t, obj.id, sid, 'caller', body || 'Photo attached.');
                const rule = await db.query(
                  'SELECT FROM receptionist_rules WHERE tenant_id=$1 AND position(lower(keyword) in lower($2))>0',
                  [t, body]
                );
                const action = await receptionistSmsAction(
                  db,
                  t,
                  obj,
                  sid,
                  body,
                  imageIds,
                  reads,
                  !!rule.rowCount
                );
                if (action !== null) {
                  await saveReply(db, obj.id, action);
                  return;
                }
                conversationId = obj.id;
              }
              const recent = await db.query(
                "SELECT speaker,transcript_ciphertext FROM receptionist_turns WHERE tenant_id=$1 AND conversation_id=$2 AND event_key NOT IN ($3,'greeting') AND speaker IN ('caller','assistant') ORDER BY sequence DESC LIMIT 6",
                [t, conversationId, sid]
              );
              const history: { role: 'user' | 'assistant'; text: string }[] = [];
              for (const row of recent.rows.reverse())
                history.push({
                  role: row.speaker === 'caller' ? 'user' : 'assistant',
                  text: (await reveal(db, t, conversationId, row.transcript_ciphertext)).slice(0, 1200)
                });
              const lastPrompt = history.filter((r) => r.role === 'user').at(-1)?.text;
              const question =
                lastPrompt && /\b(that|those|they|it|them|same)\b/i.test(body) ? body + ' ' + lastPrompt : body;
              const evidence = await agentTool(db, t, conversationId, sid + ':info', 'knowledge', {
                question: question.slice(0, 512)
              });
              const provider =
                telephonyMode() === 'simulator'
                  ? 'simulator'
                  : (process.env.FSM_RECEPTIONIST_TEXT_PROVIDER ?? 'openai');
              if (!['openai', 'anthropic', 'gemini', 'simulator'].includes(provider))
                throw new Error('Invalid receptionist text provider');
              const facts = Array.isArray(evidence.references)
                ? evidence.references.map((x) => ({
                    label: 'Approved company information',
                    value: String(x).slice(0, 1500)
                  }))
                : [];
              if (!facts.length) {
                await saveReply(
                  db,
                  conversationId,
                  'Tell us how we can help. Text BOOK, REQUEST, RESCHEDULE, CANCEL or HUMAN.'
                );
                return;
              }
              await db.query(
                'UPDATE communication_messages SET inbound_pending=true WHERE tenant_id=$1 AND id=$2',
                [t, received.id]
              );
              return { provider: provider as AssistantProvider, conversation: conversationId, history, facts };
            })
          );
          if (completion) {
            const answer = await assistantTextRail(completion.provider).complete({
              tenantId: t,
              requestId: sid,
              purpose: 'receptionist',
              instructions:
                'Answer concisely using only the approved business reference. Never claim an action, appointment or payment was performed. Offer a callback when details are unavailable.',
              prompt: body,
              history: completion.history,
              evidence: completion.facts
            });
            await txn(pool, t, async (db) => {
              if (await takePending(db))
                await saveReply(db, completion.conversation, answer.text.slice(0, 1550));
            });
          }
        } catch {
          await txn(pool,t,db=>db.query('UPDATE communication_messages SET inbound_pending=false,inbound_issue=$3 WHERE tenant_id=$1 AND id=$2 AND inbound_pending',[t,received.id,issue]));
        }
        return xml(rep, '');
      }
      return rep.code(404).send();
    }
    for (const path of ['/webhooks/telephony/:tenant/:kind', '/webhooks/telephony/:tenant/:kind/:id'])
      api.post<{ Params: Path; Body: string }>(path, (r, rep) =>
        webhook(r.params.tenant, r.params.kind, r.params.id, r.body, r.headers, rep)
      );
    api.get<{ Params: { tenant: string; id: string } }>(
      '/v1/voice/stream/:tenant/:id',
      {
        websocket: true,
        preValidation: async (req, rep) => {
          const { tenant: t, id } = req.params;
          if (!validId(t) || !validId(id)) return rep.code(404).send();
          const mode=await vehicleTransaction(pool,t,db=>voiceMode(db,t));
          const base = phoneOrigin(mode) + `/v1/voice/stream/${t}/${id}`;
          const signature = sig(req.headers,mode);
          const ok = await vehicleTransaction(
            pool,
            t,
            async (db) =>
              (await providerVerified(db, t, base, new URLSearchParams(), signature, mode)) ||
              (await providerVerified(
                db,
                t,
                base.replace(/^http/, 'ws'),
                new URLSearchParams(),
                signature,
                mode,
              )),
          );
          if (!ok) return rep.code(403).send();
        }
      },
      (socket, req) => {
        const { tenant: t, id } = req.params;
        const recording = recordingWriter(pool, t, id);
        let agent: RealtimeVoice | undefined,
          stream = '',
          call = '',
          sequence = -1,
          pending = 0,
          ended = false,
          serial = Promise.resolve();
        const stop = () => {
          if (ended) return;
          ended = true;
          agent?.close();
          socket.close();
        };
        const guard = setTimeout(() => {
          if (!stream) stop();
        }, 6000);
        let expiry = setTimeout(stop, MAX_VOICE_SESSION_MS);
        const idle = setTimeout(stop, VOICE_INACTIVITY_TIMEOUT_MS);
        const noteAudio = (bytes: Buffer) => {
          if (!ended && hasVoiceActivity(bytes)) idle.refresh();
        };
        socket.on('close', () => {
          recording.finish().catch(() => {});
          clearTimeout(guard);
          clearTimeout(expiry);
          clearTimeout(idle);
          ended = true;
          agent?.close();
        });
        socket.on('error', stop);
        socket.on('message', (raw) => {
          if (++pending > 1000) {
            stop();
            return;
          }
          serial = serial
            .then(async () => {
              if (ended) return;
              const event = JSON.parse(raw.toString());
              if (event.event === 'connected') return;
              const seq = Number(event.sequenceNumber);
              if (!Number.isSafeInteger(seq) || seq < 1 || seq <= sequence) return;
              sequence = seq;
              if (event.event === 'start' && !stream) {
                const s = event.start;
                if (
                  !/^MZ[0-9a-f]{32}$/i.test(s.streamSid) ||
                  s.mediaFormat?.encoding !== 'audio/x-mulaw' ||
                  s.mediaFormat.sampleRate !== 8000 ||
                  s.mediaFormat.channels !== 1
                )
                  fail('INVALID_INPUT', 'Unsupported media stream.');
                const info = await txn(pool, t, async (db) => {
                  const c = await verifyStream(
                    db,
                    t,
                    id,
                    String(s.customParameters?.ticket ?? ''),
                    s.callSid
                  );
                  await agentPolicy(db, t, id, 'AP-066', c.state);
                  const settings = await configuration(db, t);
                  const data = (
                    await db.query(
                      "SELECT v.definition FROM booking_forms f JOIN booking_form_versions v ON(v.tenant_id,v.form_id,v.version)=(f.tenant_id,f.id,f.version) WHERE f.tenant_id=$1 AND f.id=$2 AND f.status='published'",
                      [t, settings.form_id]
                    )
                  ).rows[0]?.definition;
                  return {
                    startedAt: c.started_at.getTime(),
                    recording: settings.record_calls,
                    voice: c.voice_settings.voice,
                    ambient: c.voice_settings.ambient,
                    instructions: `You are the business receptionist. Obtain the caller’s own contact details, street address and postal code. Only use the available tools. Do not disclose historical customer details. Never claim a booking before the tool succeeds. Offer callback if input is missing. Approved intake questions: ${JSON.stringify(data?.pages ?? []).slice(0, 6000)}. Published services: ${JSON.stringify((data?.services ?? []).map((x: { name: string }) => x.name)).slice(0, 3000)}.`
                  };
                });
                const remaining = info.startedAt + MAX_VOICE_SESSION_MS - Date.now();
                if (ended || remaining <= 0) return stop();
                clearTimeout(expiry);
                expiry = setTimeout(stop, Math.min(remaining, MAX_VOICE_SESSION_MS));
                stream = s.streamSid;
                call = s.callSid;
                agent = await voiceAgent(
                  {
                    audio: (payload) => {
                      if (ended) return;
                      const bytes = Buffer.from(payload, 'base64');
                      noteAudio(bytes);
                      recording.push('outbound', bytes);
                      if (!ended && socket.readyState === 1 && socket.bufferedAmount < 1024 * 1024)
                        socket.send(
                          JSON.stringify({ event: 'media', streamSid: stream, media: { payload } })
                        );
                    },
                    transcript: (key, speaker, words) => {
                      if (ended) return Promise.resolve();
                      if (words.trim()) idle.refresh();
                      return txn(pool, t, async (db) => {
                        const c = await conv(db, t, id);
                        if (speaker === 'caller') await engage(db, t, c);
                        await appendTurn(db, t, id, key, speaker, words);
                      });
                    },
                    tool: (key, kind, input) => runTool(pool, t, id, key, kind, input),
                    error: stop
                  },
                  { ...info, stream }
                );
                if (ended) agent.close();
                return;
              }
              if (!agent || event.streamSid !== stream) fail('FORBIDDEN', 'Stream identity mismatch.');
              if (event.event === 'media') {
                if (
                  typeof event.media?.payload !== 'string' ||
                  event.media.payload.length > 22000 ||
                  event.media.track !== 'inbound'
                )
                  fail('INVALID_INPUT', 'Invalid audio frame.');
                const bytes = Buffer.from(event.media.payload, 'base64');
                if (!bytes.length || bytes.toString('base64') !== event.media.payload)
                  fail('INVALID_INPUT', 'Invalid audio encoding.');
                noteAudio(bytes);
                recording.push('inbound', bytes);
                await agent.append(bytes);
              } else if (event.event === 'dtmf') {
                const digit = event.dtmf?.digit;
                if (!/^[0-9*#]$/.test(digit)) fail('INVALID_INPUT', 'Invalid keypad digit.');
                idle.refresh();
                const option = await txn(pool, t, async (db) => {
                  const c = await conv(db, t, id);
                  await engage(db, t, c);
                  const o = (
                    await db.query(
                      'SELECT action,ring_group_id FROM receptionist_ivr_options WHERE tenant_id=$1 AND greeting_id=$2 AND digit=$3',
                      [t, c.greeting_id, digit],
                    )
                  ).rows[0];
                  if (o?.action === 'ring_group') {
                    const local = (
                      await db.query('SELECT e164 FROM phone_numbers WHERE tenant_id=$1 AND id=$2', [
                        t,
                        c.number_id,
                      ])
                    ).rows[0];
                    const call = await logInbound(db, t, {
                      providerCallSid: c.provider_session_id,
                      toE164: local.e164,
                      fromE164: c.remote_address,
                    });
                    await db.query(
                      "UPDATE voip_calls SET ring_group_id=$3,state='ringing' WHERE tenant_id=$1 AND id=$2 AND state IN ('ringing','in_progress')",
                      [t, call.id, o.ring_group_id],
                    );
                    await redirectVoice(
                      t,
                      c.provider_session_id,
                      await ringCall(db, t, call.id),
                      await voiceMode(db, t),
                    );
                    return 'ring_group';
                  }
                  if (!o && digit === '*' && (await configuration(db, t)).record_calls) {
                    await db.query(
                      'UPDATE receptionist_conversations SET consent_recorded_at=coalesce(consent_recorded_at,now()) WHERE tenant_id=$1 AND id=$2',
                      [t, id],
                    );
                    await appendTurn(
                      db,
                      t,
                      id,
                      'recording-consent',
                      'tool',
                      'Caller opted in to recording on the keypad.',
                    );
                    return 'recording';
                  }
                  await appendTurn(
                    db,
                    t,
                    id,
                    'ivr:' + seq,
                    'caller',
                    o ? `Key ${digit}: ${o.action}` : `Key ${digit}: no option`
                  );
                  return o?.action;
                });
                if (option === 'recording') await recording.start();
                if (option === 'callback')
                  await runTool(pool, t, id, 'ivr-callback:' + seq, 'callback', {
                    reason: 'Caller selected a callback.'
                  });
                else if (option === 'transfer')
                  await runTool(pool, t, id, 'ivr-transfer:' + seq, 'escalate', {
                    reason: 'human transfer'
                  });
                if (option !== 'ring_group')
                  await agent.digit(
                    option === 'intake' || option === 'booking'
                      ? digit + ' — caller selected ' + option
                      : digit,
                  );
              } else if (event.event === 'stop') {
                await recording.finish();
                await txn(pool, t, (db) => finishCall(db, t, call));
                stop();
              }
            })
            .catch(stop)
            .finally(() => {
              pending--;
            });
        });
      }
    );
  });
}
