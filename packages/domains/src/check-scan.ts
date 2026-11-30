import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { validRouting } from '../../connectors/src/customer-bank.ts';
import { HubError } from './client-hub.ts';
const invalid = () =>
  new HubError(
    'INVALID_INPUT',
    'The check could not be read clearly. Retake the photo or enter the bank details manually.'
  );
function recognize(input: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('tesseract', ['stdin', 'stdout', '-l', 'eng', '--psm', '6'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        PATH: process.env.PATH,
        LANG: 'C.UTF-8',
        OMP_THREAD_LIMIT: '1',
        ...(process.env.TESSDATA_PREFIX ? { TESSDATA_PREFIX: process.env.TESSDATA_PREFIX } : {})
      }
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    let text = '';
    child.stdout.on('data', (part: Buffer) => {
      text += part.toString('utf8');
      if (text.length > 20000) child.kill('SIGKILL');
    });
    child.stdin.on('error', () => {});
    child.once('error', () => {
      clearTimeout(timer);
      reject(invalid());
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(text);
      else reject(invalid());
    });
    child.stdin.end(input);
  });
}
export function micrNumbers(text: string) {
  const candidates = new Map<string, { routing: string; account: string }>();
  for (const line of text.split(/\r?\n/)) {
    // The sequence may have the check number before or after the routing/account pair.
    const groups = line.replace(/[Oo]/g, '0').match(/[0-9]+/g) ?? [];
    const indices = groups.map((g, index) => (validRouting(g) ? index : -1)).filter((i) => i !== -1);
    if (indices.length !== 1) continue;
    const index = indices[0],
      account = groups[index + 1];
    if (
      !account ||
      !/^\d{4,17}$/.test(account) ||
      groups.length > 4 ||
      groups.slice(index + 2).some((g) => g.length > 6)
    )
      continue;
    const key = groups[index] + '/' + account;
    candidates.set(key, { routing: groups[index], account });
  }
  if (candidates.size !== 1) throw invalid();
  return [...candidates.values()][0];
}
export async function scanCheck(bytes: Buffer) {
  let rendered: Buffer | undefined;
  try {
    if (!bytes.length || bytes.length > 5_000_000) throw invalid();
    const info = await sharp(bytes, { limitInputPixels: 12_000_000, failOn: 'error' }).metadata();
    if (
      !['jpeg', 'png'].includes(info.format ?? '') ||
      (info.pages ?? 1) !== 1 ||
      !info.width ||
      !info.height
    )
      throw invalid();
    // Normalize orientation before working on the MICR band. The image only exists in process memory and pipes.
    const normalized = await sharp(bytes, { limitInputPixels: 12_000_000, failOn: 'error' })
      .rotate()
      .resize({ width: 2200, height: 1800, fit: 'inside' })
      .grayscale()
      .normalise()
      .toBuffer({ resolveWithObject: true });
    try {
      const top = Math.floor(normalized.info.height * 0.65);
      rendered = await sharp(normalized.data)
        .extract({ left: 0, top, width: normalized.info.width, height: normalized.info.height - top })
        .sharpen()
        .png()
        .toBuffer();
      return micrNumbers(await recognize(rendered));
    } finally {
      normalized.data.fill(0);
    }
  } catch {
    throw invalid();
  } finally {
    bytes.fill(0);
    rendered?.fill(0);
  }
}
