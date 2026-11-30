import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  verifyTwilioDelivery,
  verifyResendDelivery
} from '../../../packages/connectors/src/quote-messenger.ts';
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
type Status = 'accepted' | 'delivered' | 'failed';
async function record(
  pool: Pool,
  t: string,
  id: string | undefined,
  provider: string,
  source: string,
  status: Status,
  proof?: { payload: string; sig: string }
) {
  if (!uuid.test(t) || (id && !uuid.test(id)) || !provider || provider.length > 200) return false;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    if (
      proof &&
      !(await db.query('SELECT fsm.verify_quote_simulator_message($1,$2) ok', [proof.payload, proof.sig]))
        .rows[0].ok
    ) {
      await db.query('ROLLBACK');
      return false;
    }
    const known = (
      await db.query<{ id: string }>(
        `SELECT z.id FROM quote_message_queue z JOIN quote_deliveries d ON(d.tenant_id,d.id)=(z.tenant_id,z.delivery_id)
   WHERE z.tenant_id=$1 AND ($2::uuid IS NULL OR z.id=$2) AND (z.provider_ref=$3 OR (z.provider_ref IS NULL AND z.id=$2)) AND
   ($4='simulator' OR d.channel=CASE WHEN $4='twilio' THEN 'sms' ELSE 'email' END) LIMIT 1`,
        [t, id ?? null, provider, source]
      )
    ).rows[0];
    if (!known) {
      await db.query('ROLLBACK');
      return false;
    }
    await db.query(
      'INSERT INTO quote_provider_receipts(tenant_id,message_id,source,provider_ref,status) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [t, known.id, source, provider, status]
    );
    await db.query('COMMIT');
    return true;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export function registerQuoteWebhooks(app: FastifyInstance, pool: Pool) {
  app.register(async (api) => {
    api.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 65536 },
      (_r, v, cb) => cb(null, v)
    );
    api.removeContentTypeParser('application/json');
    api.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 65536 }, (_r, v, cb) =>
      cb(null, v)
    );
    api.post<{ Params: { tenant: string; id: string }; Body: string }>(
      '/webhooks/quotes/twilio/:tenant/:id',
      async (req, reply) => {
        const { tenant, id } = req.params,
          values = new URLSearchParams(req.body);
        if (
          !uuid.test(tenant) ||
          !uuid.test(id) ||
          !verifyTwilioDelivery(tenant, id, values, String(req.headers['x-twilio-signature'] ?? ''))
        )
          return reply.code(403).send();
        const stage = values.get('MessageStatus'),
          ref = values.get('MessageSid') ?? '';
        const status =
          stage === 'delivered'
            ? 'delivered'
            : stage === 'failed' || stage === 'undelivered'
              ? 'failed'
              : stage === 'sent' || stage === 'queued'
                ? 'accepted'
                : null;
        if (!status) return reply.code(204).send();
        return reply.code((await record(pool, tenant, id, ref, 'twilio', status)) ? 204 : 404).send();
      }
    );
    api.post<{ Params: { tenant: string }; Body: string }>(
      '/webhooks/quotes/resend/:tenant',
      async (req, reply) => {
        const { tenant } = req.params;
        if (
          !uuid.test(tenant) ||
          !verifyResendDelivery(
            tenant,
            String(req.headers['svix-id'] ?? ''),
            String(req.headers['svix-timestamp'] ?? ''),
            req.body,
            String(req.headers['svix-signature'] ?? '')
          )
        )
          return reply.code(403).send();
        let e;
        try {
          e = JSON.parse(req.body);
        } catch {
          return reply.code(400).send();
        }
        const status =
          e.type === 'email.delivered'
            ? 'delivered'
            : e.type === 'email.bounced' || e.type === 'email.failed'
              ? 'failed'
              : e.type === 'email.sent'
                ? 'accepted'
                : null;
        if (!status) return reply.code(204).send();
        const tags = e.data?.tags,
          tag = Array.isArray(tags) ? tags.find((x) => x.name === 'message_id')?.value : tags?.message_id;
        return reply
          .code(
            (await record(
              pool,
              tenant,
              typeof tag === 'string' ? tag : undefined,
              String(e.data?.email_id ?? ''),
              'resend',
              status
            ))
              ? 204
              : 404
          )
          .send();
      }
    );
    api.post<{ Params: { tenant: string; id: string }; Body: string }>(
      '/webhooks/quotes/simulator/:tenant/:id',
      async (req, reply) => {
        if (process.env.NODE_ENV === 'production' || process.env.FSM_QUOTE_MESSAGES_MODE === 'production')
          return reply.code(404).send();
        const { tenant, id } = req.params;
        if (!uuid.test(tenant) || !uuid.test(id)) return reply.code(400).send();
        const payload = tenant + '/' + id + '/delivered';
        const ok = await record(pool, tenant, id, 'sim-' + id, 'simulator', 'delivered', {
          payload,
          sig: String(req.headers['x-fsm-simulator-signature'] ?? '')
        });
        return reply.code(ok ? 204 : 403).send();
      }
    );
  });
}
