import { createHash } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyRequest, FastifyReply } from 'fastify';
import type { Readable } from 'node:stream';
import { fail, uuid, label } from '../../../packages/domains/src/field-records-access.ts';
export function uploadHeaders(req: FastifyRequest) {
  const commandId = uuid(req.headers['x-command-id']);
  let name: string;
  try {
    name = label(decodeURIComponent(String(req.headers['x-field-filename'] ?? '')), 255);
  } catch {
    fail('INVALID_INPUT', 'Invalid file name.');
  }
  const mimeType = label(req.headers['x-field-mime'], 100);
  if (
    req.headers['content-type']?.split(';')[0] !== 'application/octet-stream' ||
    /[\x00-\x1f/\\]/.test(name)
  )
    fail('INVALID_INPUT', 'Provide an attachment with a valid file name and content type.');
  return { commandId, name, mimeType };
}
export async function spoolUpload(
  reply: FastifyReply,
  stream: Readable,
  max: number,
  save: (path: string, digest: Buffer) => Promise<unknown>
) {
  const dir = await mkdtemp(join(tmpdir(), 'fsm-service-file-')),
    path = join(dir, 'upload');
  try {
    const f = await open(path, 'wx', 0o600),
      hash = createHash('sha256');
    let size = 0;
    try {
      for await (const data of stream) {
        const part = Buffer.from(data);
        size += part.length;
        if (size > max) return reply.code(413).send({ message: 'Attachment exceeds its size limit.' });
        hash.update(part);
        await f.writeFile(part);
      }
    } finally {
      await f.close();
    }
    const result = await save(path, hash.digest());
    return reply.code(201).send(result);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
