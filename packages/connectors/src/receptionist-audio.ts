// Both Twilio and the realtime voice transport use 8 kHz G.711 μ-law.
export const voices = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'sage',
  'shimmer',
  'verse',
  'marin',
  'cedar'
] as const;
export const backgrounds = ['none', 'office', 'outdoors'] as const;
// The carrier plays the pre-stream greeting while the realtime agent connects.
export const voiceProfiles: Record<string, { flite: string; rate: number; carrier: string }> = {
  alloy: { flite: 'slt', rate: 1.06, carrier: 'Polly.Kendra' },
  ash: { flite: 'rms', rate: 1.04, carrier: 'Polly.Joey' },
  ballad: { flite: 'awb', rate: 0.96, carrier: 'Polly.Brian' },
  coral: { flite: 'slt', rate: 0.94, carrier: 'Polly.Kimberly' },
  echo: { flite: 'kal16', rate: 0.99, carrier: 'Polly.Matthew' },
  sage: { flite: 'awb', rate: 1.04, carrier: 'Polly.Brian' },
  shimmer: { flite: 'slt', rate: 1.12, carrier: 'Polly.Salli' },
  verse: { flite: 'kal', rate: 1, carrier: 'Polly.Joey' },
  marin: { flite: 'slt', rate: 1, carrier: 'Polly.Joanna' },
  cedar: { flite: 'rms', rate: 0.96, carrier: 'Polly.Matthew' }
};
export function linear(u: number) {
  const b = ~u & 255,
    mag = (((b & 15) << 3) + 132) << ((b >> 4) & 7);
  return b & 128 ? 132 - mag : mag - 132;
}
function mulaw(sample: number) {
  const mask = sample < 0 ? 127 : 255,
    mag = Math.min(32635, Math.abs(Math.round(sample))) + 132;
  const exponent = Math.max(0, Math.floor(Math.log2(mag)) - 7);
  return ((exponent << 4) | ((mag >> (exponent + 3)) & 15)) ^ mask;
}
export function ambientAudio(mode: string | null | undefined, send: (base64: string) => void) {
  if (!['office', 'outdoors'].includes(mode ?? '')) return send;
  let random = 12345678,
    last = 0,
    tick = 0;
  return (encoded: string) => {
    const block = Buffer.from(encoded, 'base64');
    for (let i = 0; i < block.length; i++, tick++) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      last = last * 0.94 + (random / 0x80000000 - 1) * 23;
      // Low ventilation hum indoors. Outside, use wind and an intermittent distant bird.
      const bed =
        mode === 'office'
          ? last + 24 * Math.sin((2 * Math.PI * 60 * tick) / 8000)
          : 2 * last +
            Math.max(0, Math.sin(tick / 3800) - 0.87) *
              220 *
              Math.sin(tick * (1.28 + 0.1 * Math.sin(tick / 440)));
      block[i] = mulaw(linear(block[i]) + bed);
    }
    send(block.toString('base64'));
  };
}
