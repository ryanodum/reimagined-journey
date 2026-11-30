import { requestSource } from './source.ts';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Context, Result } from '@fsm/contracts/provider-ports';
import { googlePlaces, localPlaces } from '../../../packages/connectors/src/places.ts';
import type { AddressPort } from '../../../packages/connectors/src/places.ts';

export function registerPublicAddresses(
  app: FastifyInstance,
  authorizeForm: (token: string, ip: string) => Promise<string>,
  adapter?: AddressPort
) {
  const mode =
    process.env.FSM_PLACES_MODE ?? (process.env.NODE_ENV === 'production' ? 'production' : 'simulator');
  if (!adapter && !['production', 'simulator'].includes(mode)) throw new Error('Invalid FSM_PLACES_MODE');
  const places =
    adapter ??
    (mode === 'production' ? googlePlaces(process.env.GOOGLE_PLACES_API_KEY ?? '') : localPlaces());
  const params = {
    type: 'object',
    required: ['token'],
    properties: { token: { type: 'string', minLength: 10, maxLength: 256 } }
  };
  const session = { type: 'string', format: 'uuid' };
  function context(tenant: string, key: string, id: string): Context {
    return {
      tenantId: tenant,
      connectionId: 'public-places',
      actorGrantId: 'published-intake',
      idempotencyKey: key,
      correlationId: id,
      deadline: new Date(Date.now() + 8000).toISOString()
    };
  }
  function respond<T>(reply: FastifyReply, result: Result<T>) {
    if (result.ok) return reply.send(result.value);
    const status = result.code === 'throttled' ? 429 : result.code === 'invalid_input' ? 422 : 503;
    return reply
      .code(status)
      .send({
        error: {
          code: result.code,
          message: status === 422 ? 'Choose another address.' : 'Address lookup is temporarily unavailable.'
        }
      });
  }
  app.post<{ Params: { token: string }; Body: { input: string; session: string } }>(
    '/public/forms/:token/addresses/search',
    {
      schema: {
        params,
        body: {
          type: 'object',
          required: ['input', 'session'],
          additionalProperties: false,
          properties: { input: { type: 'string', minLength: 2, maxLength: 200 }, session }
        }
      }
    },
    async (req, reply) => {
      const tenant = await authorizeForm(req.params.token, requestSource(req));
      return respond(
        reply,
        await places.autocomplete(context(tenant, req.body.session, req.id), {
          input: req.body.input.trim(),
          countries: [],
          session: req.body.session
        })
      );
    }
  );
  app.post<{ Params: { token: string }; Body: { placeId: string; session: string } }>(
    '/public/forms/:token/addresses/resolve',
    {
      schema: {
        params,
        body: {
          type: 'object',
          required: ['placeId', 'session'],
          additionalProperties: false,
          properties: { placeId: { type: 'string', minLength: 1, maxLength: 255 }, session }
        }
      }
    },
    async (req, reply) => {
      const tenant = await authorizeForm(req.params.token, requestSource(req));
      return respond(reply, await places.place(context(tenant, req.body.session, req.id), req.body));
    }
  );
}
