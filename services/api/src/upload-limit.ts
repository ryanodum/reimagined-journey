import { Readable, Transform } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { requestSource } from './source.ts';

export class UploadCapacityError extends Error {}

const activeSources = new Set<string>();
// Only callers that have verified the tenant during onRequest may attach this scope.
const tenants = new WeakMap<FastifyRequest, string>();
export function setUploadTenant(req: FastifyRequest, tenant: string) {
  tenants.set(req, tenant);
}

/** Count large bodies through response completion, including time spent decoding buffered JSON. */
export function streamedUploadLimit(threshold = 8_000_000, maxLarge = 1, idleMillis = 15_000, maxGlobal = 4) {
  let total = 0;
  const active = new Map<string, number>();
  return (
    req: FastifyRequest,
    reply: FastifyReply,
    payload: Readable,
    done: (error: Error | null, output?: Readable) => void,
  ) => {
    const source = requestSource(req);
    const tenant = tenants.get(req);
    const scope = tenant ?? source;
    const sourceKey = JSON.stringify([tenant, source]);
    let size = 0,
      reserved = false;
    const stream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        timer.refresh();
        size += chunk.length;
        if (!reserved && size > threshold) {
          if (total >= maxGlobal || (active.get(scope) ?? 0) >= maxLarge || activeSources.has(sourceKey))
            return callback(new UploadCapacityError('A large upload is already in progress.'));
          active.set(scope, (active.get(scope) ?? 0) + 1);
          activeSources.add(sourceKey);
          total++;
          reserved = true;
        }
        callback(null, chunk);
      },
    });
    Object.defineProperty(stream, 'receivedEncodedLength', { get: () => size });
    const timer = setTimeout(() => {
      stream.destroy(Object.assign(new Error('Upload timed out.'), { statusCode: 408 }));
      req.raw.destroy();
    }, idleMillis).unref();
    function cleanup() {
      clearTimeout(timer);
      if (reserved) {
        activeSources.delete(sourceKey);
        total--;
        const count = (active.get(scope) ?? 1) - 1;
        if (count) active.set(scope, count);
        else active.delete(scope);
        reserved = false;
      }
      payload.unpipe(stream);
      payload.off('error', onError);
      payload.off('end', onEnd);
      req.raw.off('aborted', onAbort);
      reply.raw.off('close', cleanup);
      reply.raw.off('finish', cleanup);
    }
    // An early response must close the connection while unread upload bytes remain.
    const keepAlive = reply.raw.shouldKeepAlive;
    reply.raw.shouldKeepAlive = false;
    const onEnd = () => {
      clearTimeout(timer);
      if (!reply.raw.headersSent) reply.raw.shouldKeepAlive = keepAlive;
    };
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
