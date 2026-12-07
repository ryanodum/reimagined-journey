import { Readable, Transform } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { requestSource } from './source.ts';

export class UploadCapacityError extends Error {}

const activeSources = new Set<string>();

/** Count large bodies through response completion, including time spent decoding buffered JSON. */
export function streamedUploadLimit(threshold = 8_000_000, maxLarge = 1, idleMillis = 15_000) {
  let active = 0;
  return (
    req: FastifyRequest,
    reply: FastifyReply,
    payload: Readable,
    done: (error: Error | null, output?: Readable) => void
  ) => {
    const source = requestSource(req);
    let size = 0,
      reserved = false;
    const stream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        timer.refresh();
        size += chunk.length;
        if (!reserved && size > threshold) {
          if (active >= maxLarge || activeSources.has(source))
            return callback(new UploadCapacityError('A large upload is already in progress.'));
          activeSources.add(source);
          active++;
          reserved = true;
        }
        callback(null, chunk);
      }
    });
    Object.defineProperty(stream, 'receivedEncodedLength', { get: () => size });
    const timer = setTimeout(() => {
      stream.destroy(Object.assign(new Error('Upload timed out.'), { statusCode: 408 }));
      req.raw.destroy();
    }, idleMillis).unref();
    function cleanup() {
      clearTimeout(timer);
      if (reserved) {
        activeSources.delete(source);
        active--;
        reserved = false;
      }
      payload.unpipe(stream);
      payload.off('error', onError);
      payload.off('end', onEnd);
      req.raw.off('aborted', onAbort);
      reply.raw.off('close', cleanup);
      reply.raw.off('finish', cleanup);
    }
    const onEnd = () => clearTimeout(timer);
    const onError = (error: Error) => stream.destroy(error);
    const onAbort = () => stream.destroy(new Error('Upload interrupted.'));
    payload.once('end', onEnd);
    payload.once('error', onError);
    req.raw.once('aborted', onAbort);
    reply.raw.once('close', cleanup);
    reply.raw.once('finish', cleanup);
    stream.once('error', cleanup);
    done(null, stream);
    payload.pipe(stream);
  };
}
