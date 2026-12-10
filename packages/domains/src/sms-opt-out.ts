// Match whole requests so scheduling language such as "cancel my visit" stays in the conversation.
const optOutRequests = [
  /^(?:unsubscribe(?: me)?|opt[- ]?out|opt me out|revoke (?:my )?consent)$/,
  /^stop (?:now|it|pls|stop|contacting me)$/,
  /^(?:wrong number,? stop|stop,? wrong number)$/,
  /^cancel (?:my |these |all )?(?:texts|sms|messages|text messages|notifications|subscription)$/,
  /^stop (?:texting|messaging)(?: me| this number)?(?: anymore| again)?$/,
  /^(?:do not|don't|dont) (?:text|message|contact)(?: me| this number)?(?: anymore| again)?$/,
  /^(?:no more|stop sending(?: me)?) (?:texts|messages|text messages|notifications)$/,
  /^remove me(?: from (?:your|the) (?:text |sms |mailing )?list)?$/,
  /^take me off(?: (?:your|the) (?:text |sms |mailing )?list)?$/,
];

export function classifySmsConsentReply(body: string): 'opt_out' | 'opt_in' | 'none' {
  const reply = body.trim().toLowerCase()
    .replace(/’/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .replace(/[.,!?;: ]+please$/, '');
  if (/^(?:start|unstop|resume|subscribe|yes start)$/.test(reply)) return 'opt_in';

  const politeReply = reply.replace(/^please[ ,]+/, '').replace(/[.,!?;: ]+(?:thanks|thank you)$/, '');
  if (/^(?:stop|stop ?all|cancel|end|quit|revoke)$/.test(politeReply)) return 'opt_out';
  const request = politeReply
    .replace(/^(?:can you |could you |i want to |i would like to )/, '')
    .replace(/^please[ ,]+/, '');
  return optOutRequests.some((pattern) => pattern.test(request)) ? 'opt_out' : 'none';
}

const smsFooter = ' Reply STOP to opt out.';
const optOutInstruction = /\b(?:reply|text|send)\s+['"“‘]?(?:stop|opt[- ]?out)\b|\bto\s+opt[- ]?out\b|\bopt[- ]?out\s+(?:anytime|here|at\s+any\s+time)\b|\bunsubscribe\b/i;

function abbreviatedSms(body: string, length: number): string {
  // UTF-16 slicing can leave half an emoji at the cut.
  return body.slice(0, length - 3).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '...';
}

export function appendSmsOptOutFooter(body: string, maxLength = 1600): string {
  const limit = Math.min(maxLength, 1600);
  if (!Number.isInteger(limit) || limit < smsFooter.length)
    throw new RangeError('The SMS length limit must fit the opt-out footer.');
  const instruction = optOutInstruction.exec(body);
  if (instruction) {
    if (body.length <= limit) return body;
    if (instruction.index + instruction[0].length <= limit - 3) return abbreviatedSms(body, limit);
  }
  if (body.length + smsFooter.length <= limit) return body + smsFooter;

  // Leave room for the full instruction even if template substitution expanded the body.
  const room = limit - smsFooter.length;
  if (room < 3) return smsFooter.trimStart();
  return abbreviatedSms(body, room) + smsFooter;
}
