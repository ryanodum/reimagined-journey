import { createHmac } from 'node:crypto';
import { equal, fail, row, str, ProviderError, type Credential, type Wire } from './partner-rails.ts';
export interface QuoEvent {
  eventId: string;
  callId: string;
  phoneId?: string;
  from?: string;
  to?: string;
  direction?: 'incoming' | 'outgoing';
  summary?: string;
  transcript?: string;
}
const clean = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
export function parseQuo(input: Wire): QuoEvent | null {
  const data = row(input.data),
    o = row(data.resource ?? data.object),
    typ = str(input.type) || str(input.event),
    eventId = str(input.id);
  if (!eventId || eventId.length > 180) return fail('Missing Quo event identity.');
  const callId = str(o.callId) || str(o.id);
  if (!callId || callId.length > 150) return null;
  const common = { eventId, callId, phoneId: str(o.phoneNumberId) || undefined };
  if (typ === 'call.summary.completed' || typ === 'callSummary') {
    const parts = [
      ...(Array.isArray(o.summary) ? o.summary : [o.summary]),
      ...(Array.isArray(o.nextSteps) ? o.nextSteps : []),
    ]
      .map(clean)
      .filter(Boolean);
    return { ...common, summary: parts.join('\n').slice(0, 20000) };
  }
  if (typ === 'call.transcript.completed' || typ === 'callTranscript') {
    const entries = Array.isArray(o.dialogue) ? o.dialogue : [];
    return {
      ...common,
      transcript: entries
        .map(row)
        .map((p) => [str(p.identifier ?? p.speaker), str(p.content)].filter(Boolean).join(': '))
        .join('\n')
        .slice(0, 64000),
    };
  }
  if (!['call.completed', 'call.ringing', 'call'].includes(typ)) return null;
  const phone = (v: unknown) => {
      const s = Array.isArray(v) ? v[0] : v;
      return /^\+[1-9][0-9]{7,14}$/.test(str(s)) ? str(s) : undefined;
    },
    participants = Array.isArray(o.participants) ? o.participants : [],
    direction = ['incoming', 'inbound'].includes(str(o.direction)) ? 'incoming' : 'outgoing';
  return {
    ...common,
    direction,
    from: phone(o.from) ?? (direction === 'incoming' ? phone(participants[0]) : undefined),
    to: phone(o.to) ?? (direction === 'outgoing' ? phone(participants[0]) : undefined),
  };
}
export function verifyQuo(secret: string, body: Buffer, header: (key: string) => string, now = Date.now()) {
  const sig = header('webhook-signature'),
    ts = header('webhook-timestamp'),
    event = header('webhook-id');
  if (sig && event && /^\d{10}$/.test(ts) && Math.abs(now - Number(ts) * 1000) < 300000) {
    const h = createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64'))
      .update(event + '.' + ts + '.')
      .update(body)
      .digest('base64');
    return sig.split(' ').some((s) => s.startsWith('v1,') && equal(s.slice(3), h));
  }
  const [scheme, version, legacy, mac] = header('openphone-signature').split(';');
  if (
    scheme !== 'hmac' ||
    version !== '1' ||
    !legacy ||
    !mac ||
    !/^\d{13}$/.test(legacy) ||
    Math.abs(now - Number(legacy)) >= 300000
  )
    return false;
  const expected = createHmac('sha256', Buffer.from(secret, 'base64'))
    .update(legacy + '.')
    .update(body)
    .digest('base64');
  return equal(expected, mac);
}
export interface QuoPort {
  call(id: string): Promise<QuoEvent[]>;
}
export class LiveQuo implements QuoPort {
  readonly c: Credential;
  constructor(c: Credential) {
    this.c = c;
  }
  async call(id: string) {
    if (!/^[A-Za-z0-9_-]{1,150}$/.test(id)) return fail('Invalid Quo call ID.');
    const root = 'https://api.openphone.com/v1',
      key = encodeURIComponent(id),
      events: QuoEvent[] = [];
    for (const [path, type] of [
      ['/calls/' + key, 'call.completed'],
      ['/call-summaries/' + key, 'call.summary.completed'],
      ['/call-transcripts/' + key, 'call.transcript.completed'],
    ]) {
      let r: Response;
      try {
        r = await fetch(root + path, {
          headers: { Authorization: this.c.access, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(14000),
        });
      } catch {
        throw new ProviderError('transient', 'Quo did not respond.');
      }
      if ((r.status === 404 || r.status === 202) && type !== 'call.completed') {
        await r.body?.cancel();
        continue;
      }
      if (!r.ok) {
        await r.body?.cancel();
        throw new ProviderError(
          r.status === 401 || r.status === 403
            ? 'authorization'
            : r.status >= 500 || r.status === 429
              ? 'transient'
              : 'invalid',
          'Quo response ' + r.status + '.',
        );
      }
      const raw = row(await r.json()),
        o = row(raw.data);
      const packet = parseQuo({
        id: 'pull/' + id + '/' + type,
        type,
        data: { object: { ...o, callId: id } },
      });
      if (packet) events.push(packet);
    }
    return events;
  }
}
export class LocalQuo implements QuoPort {
  readonly read: (k: string) => Promise<Wire | null>;
  constructor(read: LocalQuo['read']) {
    this.read = read;
  }
  async call(id: string) {
    const stored = await this.read('quo/' + id);
    if (!stored) return fail('No simulated call at that reference.');
    return (Array.isArray(stored.events) ? stored.events : [])
      .map(row)
      .map(parseQuo)
      .filter((v): v is QuoEvent => v !== null);
  }
}
