import type {FastifyRequest} from 'fastify';
import {verifiedIngressSource} from '../../../packages/contracts/src/ingress.ts';
export function requestSource(req:FastifyRequest):string {
  return verifiedIngressSource(req.headers,req.raw.socket.remoteAddress??req.ip,req.method,req.url.split('?')[0]);
}
