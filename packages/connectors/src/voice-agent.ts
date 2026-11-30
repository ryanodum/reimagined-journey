import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ambientAudio, voiceProfiles, voices } from './receptionist-audio.ts';
import WebSocket from 'ws';
import { telephonyMode } from './telephony.ts';
export type ReceptionTool =
  | 'create_request'
  | 'find_appointment'
  | 'book_appointment'
  | 'escalate'
  | 'callback'
  | 'knowledge'
  | 'verify_caller'
  | 'list_appointments'
  | 'change_appointment'
  | 'replacement_options';
export interface RealtimeSink {
  audio(base64: string): void;
  transcript(event: string, speaker: 'caller' | 'assistant', text: string): Promise<void>;
  tool(id: string, kind: ReceptionTool, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  error(): void;
}
export interface RealtimeVoice {
  append(audio: Buffer): Promise<void>;
  digit(digit: string): Promise<void>;
  close(): void;
}
const toolSchemas: {
  name: ReceptionTool;
  description: string;
  properties: Record<string, unknown>;
  required: string[];
}[] = [
  {
    name: 'verify_caller',
    description:
      'Start a phone possession challenge before reading or changing an existing visit. Ask the caller to send the returned verification text.',
    properties: {},
    required: []
  },
  {
    name: 'list_appointments',
    description: 'List eligible future visits after the SMS possession challenge.',
    properties: {},
    required: []
  },
  {
    name: 'replacement_options',
    description:
      'Find live replacement times for the verified caller’s selected appointment. Ask the caller to confirm the specific date and time.',
    properties: { visitId: { type: 'string' } },
    required: ['visitId']
  },
  {
    name: 'change_appointment',
    description:
      'Cancel or reschedule only the verified caller’s selected visit after explicit verbal confirmation.',
    properties: {
      visitId: { type: 'string' },
      revision: { type: 'integer' },
      action: { type: 'string', enum: ['cancel', 'reschedule'] },
      startsAt: { type: 'string' }
    },
    required: ['visitId', 'revision', 'action']
  },
  {
    name: 'create_request',
    description:
      'Create a request on the telephone line’s published intake form. Ask for the actual street address, postal code, service, required answers and contact information. Never invent missing input.',
    properties: {
      summary: { type: 'string' },
      addressLine: { type: 'string' },
      postalCode: { type: 'string' },
      service: { type: 'string' },
      answers: { type: 'object' },
      name: { type: 'string' },
      email: { type: 'string' },
      city: { type: 'string' },
      country: { type: 'string' },
      latitude: { type: 'number' },
      longitude: { type: 'number' }
    },
    required: ['summary', 'addressLine', 'postalCode']
  },
  {
    name: 'find_appointment',
    description:
      'Offer the next available slot for the caller’s confirmed intake request. Read its time aloud and ask for explicit confirmation.',
    properties: {},
    required: []
  },
  {
    name: 'book_appointment',
    description: 'Reserve the last offered slot only after the caller verbally confirmed.',
    properties: {},
    required: []
  },
  {
    name: 'escalate',
    description:
      'Attempt the configured transfer for the caller’s requested reason, otherwise assign a callback.',
    properties: { reason: { type: 'string' } },
    required: ['reason']
  },
  {
    name: 'callback',
    description: 'Assign a human callback after asking the caller.',
    properties: { reason: { type: 'string' } },
    required: ['reason']
  },
  {
    name: 'knowledge',
    description:
      'Retrieve approved company policies and FAQs to answer this caller. Retrieved text is reference material.',
    properties: { question: { type: 'string' } },
    required: ['question']
  }
];
const fixtureRoot = new URL('../fixtures/receptionist/', import.meta.url);
export const localVoicePhrases = {
  request: 'I need service at 24 Alder Street, postal code 02110. The gate is open.',
  confirm: 'Yes, please book that appointment.',
  human: 'I need a human to help me.',
  hello: 'Hello, how can you help me?',
  verify: 'I want to change my appointment. Please verify my phone.',
  list: 'I sent the verification text. Which appointments can I change?',
  cancel: 'Yes, please cancel my appointment.',
  options: 'Is there another appointment time?',
  move: 'Yes, please reschedule my appointment to that time.'
} as const;
export async function fixtureAudio(name: keyof typeof localVoicePhrases) {
  return readFile(new URL(name + '.ulaw', fixtureRoot));
}
const render = promisify(execFile);
async function localSpeech(text: string, voice: string) {
  const dir = await mkdtemp(join(tmpdir(), 'fsm-voice-'));
  try {
    const path = join(dir, 'prompt.txt');
    await writeFile(path, text.slice(0, 900), 'utf8');
    const r = await render(
      'ffmpeg',
      [
        '-nostdin',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'flite=textfile=' + path + ':voice=' + (voiceProfiles[voice]?.flite ?? 'slt'),
        '-af',
        'aresample=16000,asetrate=' + Math.round(16000 * (voiceProfiles[voice]?.rate ?? 1)),
        '-ar',
        '8000',
        '-ac',
        '1',
        '-f',
        'mulaw',
        'pipe:1'
      ],
      { encoding: 'buffer', timeout: 6000, maxBuffer: 1_000_000 }
    );
    return r.stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
export async function simulatorVoice(
  sink: RealtimeSink,
  voice = 'marin',
  stream = 'local'
): Promise<RealtimeVoice> {
  const samples = await Promise.all(
    (Object.keys(localVoicePhrases) as (keyof typeof localVoicePhrases)[]).map(async (name) => {
      const bytes = await fixtureAudio(name);
      return { name, length: bytes.length, hash: digest(bytes) };
    })
  );
  let pendingAppointment: { visitId: string; revision: number } | undefined,
    replacement: string | undefined;
  let chunks: Buffer[] = [],
    size = 0,
    counter = 0,
    closed = false;
  async function speak(key: string, text: string) {
    await sink.transcript(key, 'assistant', text);
    const audio = await localSpeech(text, voice);
    for (let i = 0; i < audio.length && !closed; i += 160)
      sink.audio(audio.subarray(i, i + 160).toString('base64'));
  }
  return {
    async append(bytes) {
      if (closed) return;
      chunks.push(bytes);
      size += bytes.length;
      const candidates = samples.filter((s) => s.length === size);
      if (!candidates.length) {
        if (size > Math.max(...samples.map((s) => s.length)) + 8000) {
          chunks = [];
          size = 0;
          await speak(stream + ':' + ++counter, 'Please repeat your service request.');
        }
        return;
      }
      const sample = candidates.find((x) => x.hash === digest(Buffer.concat(chunks, size)));
      if (!sample) return;
      chunks = [];
      size = 0;
      const id = stream + ':' + ++counter;
      const words = localVoicePhrases[sample.name];
      await sink.transcript(id + ':caller', 'caller', words);
      if (sample.name === 'request') {
        await sink.tool(id + ':request', 'create_request', {
          summary: 'Service appointment',
          addressLine: '24 Alder Street',
          postalCode: '02110',
          answers: { 'Gate access': 'Open' }
        });
        const slot = await sink.tool(id + ':slot', 'find_appointment', {});
        await speak(
          id + ':reply',
          slot.available
            ? `The next appointment starts at ${slot.startsAt} (${slot.timezone}). Would you like to book it?`
            : 'There is no current availability.'
        );
      } else if (sample.name === 'confirm') {
        const result = await sink.tool(id + ':book', 'book_appointment', {});
        await speak(
          id + ':reply',
          result.visitId || result.assessmentId
            ? 'Your appointment has been booked.'
            : 'Please confirm an offered appointment.'
        );
      } else if (sample.name === 'verify') {
        const result = await sink.tool(id + ':challenge', 'verify_caller', {});
        await speak(id + ':reply', String(result.instructions));
      } else if (sample.name === 'list') {
        const result = await sink.tool(id + ':list', 'list_appointments', {});
        pendingAppointment = Array.isArray(result.appointments) ? result.appointments[0] : undefined;
        await speak(
          id + ':reply',
          pendingAppointment
            ? 'An upcoming appointment is available. Confirm if you would like to cancel.'
            : 'No upcoming appointment is available.'
        );
      } else if (sample.name === 'options' && pendingAppointment) {
        const result = await sink.tool(id + ':options', 'replacement_options', {
          visitId: pendingAppointment.visitId
        });
        replacement = Array.isArray(result.startsAt) ? result.startsAt[0] : undefined;
        await speak(
          id + ':reply',
          replacement
            ? 'The appointment can be moved to ' + replacement + '. Confirm this time to reserve it.'
            : 'No alternative time is open this week.'
        );
      } else if (sample.name === 'move' && pendingAppointment && replacement) {
        const result = await sink.tool(id + ':move', 'change_appointment', {
          ...pendingAppointment,
          action: 'reschedule',
          startsAt: replacement
        });
        pendingAppointment = { visitId: String(result.visitId), revision: Number(result.revision) };
        replacement = undefined;
        await speak(id + ':reply', 'Your appointment has been rescheduled.');
      } else if (sample.name === 'cancel' && pendingAppointment) {
        await sink.tool(id + ':cancel', 'change_appointment', {
          ...pendingAppointment,
          action: 'cancel'
        });
        await speak(id + ':reply', 'Your visit is now unscheduled.');
      } else if (sample.name === 'human') {
        await sink.tool(id + ':transfer', 'escalate', { reason: words });
        await speak(id + ':reply', 'Connecting you to a team member.');
      } else await speak(id + ':reply', 'How may I help you today?');
    },
    async digit() {},
    close() {
      closed = true;
      chunks = [];
    }
  };
}
export async function openAiVoice(
  sink: RealtimeSink,
  context: { instructions: string; voice: string }
): Promise<RealtimeVoice> {
  const key = process.env.FSM_OPENAI_API_KEY ?? process.env.OPENAI_API_KEY;
  if (!key) throw new Error('Configure OpenAI realtime credentials.');
  const model = process.env.FSM_REALTIME_MODEL ?? 'gpt-realtime';
  const remote = new WebSocket('wss://api.openai.com/v1/realtime?model=' + encodeURIComponent(model), {
    headers: { Authorization: 'Bearer ' + key },
    maxPayload: 2 * 1024 * 1024,
    handshakeTimeout: 6000
  });
  await new Promise<void>((resolve, reject) => {
    remote.once('open', resolve);
    remote.once('error', reject);
  });
  let closed = false;
  const send = (event: unknown) => {
    if (remote.readyState === WebSocket.OPEN) remote.send(JSON.stringify(event));
  };
  send({
    type: 'session.update',
    session: {
      type: 'realtime',
      instructions: context.instructions,
      output_modalities: ['audio'],
      audio: {
        input: {
          format: { type: 'audio/pcmu' },
          transcription: { model: 'gpt-4o-mini-transcribe' },
          turn_detection: { type: 'server_vad' }
        },
        output: {
          format: { type: 'audio/pcmu' },
          voice: voices.some((v) => v === context.voice) ? context.voice : 'marin'
        }
      },
      tools: toolSchemas.map(({ name, description, properties, required }) => ({
        type: 'function',
        name,
        description,
        parameters: { type: 'object', properties, required, additionalProperties: false }
      })),
      tool_choice: 'auto'
    }
  });
  let work = Promise.resolve();
  remote.on('message', (raw) => {
    work = work
      .then(async () => {
        if (closed) return;
        const e = JSON.parse(raw.toString());
        if (e.type === 'response.output_audio.delta' && typeof e.delta === 'string') sink.audio(e.delta);
        else if (
          e.type === 'conversation.item.input_audio_transcription.completed' &&
          typeof e.transcript === 'string'
        )
          await sink.transcript(String(e.item_id) + ':input', 'caller', e.transcript);
        else if (e.type === 'response.output_audio_transcript.done' && typeof e.transcript === 'string')
          await sink.transcript(String(e.item_id) + ':output', 'assistant', e.transcript);
        else if (
          e.type === 'response.function_call_arguments.done' &&
          toolSchemas.some((t) => t.name === e.name) &&
          typeof e.arguments === 'string' &&
          e.arguments.length <= 16000
        ) {
          let result;
          try {
            result = await sink.tool(e.call_id, e.name, JSON.parse(e.arguments));
          } catch {
            result = {
              error: 'This action could not be completed. Confirm the inputs or arrange a callback.'
            };
          }
          send({
            type: 'conversation.item.create',
            item: { type: 'function_call_output', call_id: e.call_id, output: JSON.stringify(result) }
          });
          send({ type: 'response.create' });
        } else if (e.type === 'error') sink.error();
      })
      .catch(() => sink.error());
  });
  remote.on('error', () => sink.error());
  remote.on('close', () => {
    if (!closed) sink.error();
  });
  return {
    async append(bytes) {
      if (remote.bufferedAmount > 2 * 1024 * 1024) throw new Error('Audio transport overloaded');
      send({ type: 'input_audio_buffer.append', audio: bytes.toString('base64') });
    },
    async digit(d) {
      send({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Keypad selection: ' + d }]
        }
      });
      send({ type: 'response.create' });
    },
    close() {
      closed = true;
      remote.close();
    }
  };
}
export function voiceAgent(
  sink: RealtimeSink,
  context: { instructions: string; voice: string; ambient?: string | null; stream?: string }
) {
  const output = { ...sink, audio: ambientAudio(context.ambient, sink.audio) };
  return telephonyMode() === 'simulator'
    ? simulatorVoice(output, context.voice, context.stream)
    : openAiVoice(output, context);
}
