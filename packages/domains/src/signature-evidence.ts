import { isIP } from 'node:net';
import { str, invalid } from './quotes-access.ts';
import type { AttachSignature, SignatureAttribution } from './quotes-types.ts';

export function signatureAttribution({ipAddress, userAgent}: SignatureAttribution) {
  if (ipAddress != null && (typeof ipAddress !== 'string' || !isIP(ipAddress) || ipAddress.includes('%')))
    invalid('Invalid signature source address.');
  if (userAgent != null && (typeof userAgent !== 'string' || /[\u0000-\u001f\u007f]/.test(userAgent)))
    invalid('Invalid signature user agent.');
  return {ipAddress:ipAddress ?? null, userAgent:userAgent ? Array.from(userAgent).slice(0,512).join('') : null};
}

export function signatureEvidence(input: AttachSignature) {
  const signer = str(input.name, 255);
  if (input.consent !== true) invalid('Consent is required for an electronic signature.');
  if (input.method === 'typed') {
    if (input.strokes?.length) invalid('Typed signatures cannot contain strokes.');
    return { signer, method: 'typed' as const, strokes: null, svgPath: undefined };
  }
  const strokes = input.strokes;
  if (
    input.method !== 'drawn' ||
    !Array.isArray(strokes) ||
    !strokes.length ||
    strokes.length > 200 ||
    strokes.reduce((n, s) => n + (Array.isArray(s) ? s.length : 10001), 0) > 5000
  )
    invalid('Invalid drawn signature.');
  let length = 0;
  const paths = strokes.map((stroke) => {
    if (stroke.length < 2) invalid('A stroke requires at least two points.');
    return stroke
      .map((p, i) => {
        if (!p || ![p.x, p.y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1))
          invalid('Signature point outside the canvas.');
        if (i > 0) length += Math.hypot(p.x - stroke[i - 1].x, p.y - stroke[i - 1].y);
        return (i ? 'L' : 'M') + Math.round(p.x * 1000) + ' ' + Math.round(p.y * 400);
      })
      .join(' ');
  });
  if (length <= 0.005) invalid('Draw a visible signature.');
  return { signer, method: 'drawn' as const, strokes, svgPath: paths.join(' ') };
}
