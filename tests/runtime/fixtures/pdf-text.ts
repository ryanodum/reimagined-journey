import { inflateSync } from 'node:zlib';
/** The platform renders these documents with PDFKit standard Helvetica and WinAnsi glyph indices.
 * Read the actual text-showing operands. Ignore image streams and other binary objects. */
export function printableText(pdf: Buffer): string {
  const text: string[] = [];
  const source = pdf.toString('latin1');
  const streamHeader = /^stream\r?\n/gm;
  for (let header = streamHeader.exec(source); header; header = streamHeader.exec(source)) {
    const dictionary = source.slice(source.lastIndexOf(' obj', header.index) + 4, header.index);
    // PDFKit writes direct lengths. A trailing CR can belong to the compressed bytes.
    const length = /\/Length\s+(\d+)\b(?!\s+\d+\s+R\b)/.exec(dictionary);
    if (!length) continue;
    const start = streamHeader.lastIndex;
    const end = start + Number(length[1]);
    if (end > pdf.length) continue;
    streamHeader.lastIndex = end;
    let stream: string;
    try {
      stream = inflateSync(pdf.subarray(start, end)).toString('latin1');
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
