import { randomUUID, createHash } from 'node:crypto';
import WebSocket from 'ws';
import { phoneOrigin, providerPath, signPhone, simCallback, telephonyMode } from './telephony.ts';
import { fixtureAudio, type localVoicePhrases } from './voice-agent.ts';
export const callSid = () => 'CA' + randomUUID().replaceAll('-', '');
export async function offerVoice(t: string, key: Buffer, to: string, from: string, sid = callSid()) {
  const response = await simCallback(key, providerPath(t, 'call'), {
    To: to,
    From: from,
    CallSid: sid,
    CallStatus: 'ringing'
  });
  const xml = await response.text();
  if (!response.ok) throw new Error(`Call callback returned ${response.status}: ${xml}`);
  const path = xml.match(/<Stream url="([^"<>]+)"/)?.[1],
    ticket = xml.match(/name="ticket" value="([a-f0-9]{64})"/)?.[1];
  return { sid, xml, path, ticket, id: path?.split('/').at(-1) };
}
export async function streamSandbox(
  t: string,
  key: Buffer,
  offer: Awaited<ReturnType<typeof offerVoice>>
) {
  if (telephonyMode() !== 'simulator' || !offer.path || !offer.ticket)
    throw new Error('No active local provider stream');
  const url = new URL(offer.path);
  const request = phoneOrigin() + url.pathname;
  const socket = new WebSocket(offer.path, {
    headers: {
      'x-fsm-telephony-signature': signPhone(key, request, new URLSearchParams(), 'simulator')
    },
    handshakeTimeout: 6000
  });
  socket.on('error', () => {});
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  const audioHash = createHash('sha256');
  let seq = 0,
    bytes = 0;
  const stream = 'MZ' + randomUUID().replaceAll('-', '');
  const send = (body: Record<string, unknown>) =>
    socket.send(JSON.stringify({ sequenceNumber: String(++seq), streamSid: stream, ...body }));
  socket.on('message', (raw) => {
    const d = JSON.parse(raw.toString());
    if (d.event === 'media') {
      const audio = Buffer.from(d.media.payload, 'base64');
      bytes += audio.length;
      audioHash.update(audio);
    }
  });
  socket.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
  send({
    event: 'start',
    start: {
      streamSid: stream,
      callSid: offer.sid,
      tracks: ['inbound'],
      customParameters: { ticket: offer.ticket },
      mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 }
    }
  });
  let tail = 0;
  return {
    digit(digit: string) {
      send({ event: 'dtmf', dtmf: { track: 'inbound_track', digit } });
    },
    async say(phrase: keyof typeof localVoicePhrases) {
      const data = await fixtureAudio(phrase);
      for (let at = 0; at < data.length; at += 160) {
        const b = data.subarray(at, at + 160);
        send({
          event: 'media',
          media: { track: 'inbound', timestamp: String(tail / 8), payload: b.toString('base64') }
        });
        tail += b.length;
      }
    },
    async close() {
      const ended = new Promise<void>((resolve, reject) => {
        const alarm = setTimeout(() => {
          socket.terminate();
          reject(new Error('Local media stream did not close'));
        }, 35000);
        socket.once('close', () => {
          clearTimeout(alarm);
          resolve();
        });
      });
      send({ event: 'stop', stop: { callSid: offer.sid } });
      await ended;
      return bytes;
    },
    end() {
      socket.terminate();
    },
    audioDigest() {
      return audioHash.copy().digest('hex');
    },
    audioBytes() {
      return bytes;
    }
  };
}
