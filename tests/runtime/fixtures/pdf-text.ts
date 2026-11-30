import { inflateSync } from 'node:zlib';
/** The platform renders these documents with PDFKit standard Helvetica and WinAnsi glyph indices.
 * Read the actual text-showing operands. Ignore image streams and other binary objects. */
export function printableText(pdf: Buffer): string {
  const text: string[] = [];
  for (const match of pdf.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let stream: string;
    try {
      stream = inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1');
    } catch {
      continue;
    }
    for (const shown of stream.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
      const segments = [...shown[1].matchAll(/<([\da-f]+)>/gi)].map((m) =>
        Buffer.from(m[1], 'hex').toString('latin1')
      );
      if (segments.length) text.push(segments.join(''));
    }
  }
  return text.join('\n');
}
