import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  verifyResendDelivery,
  verifyTwilioDelivery,
} from '../../../packages/connectors/src/quote-messenger.ts';

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
async function record(pool: Pool, t: string, id: string | null, ref: string, failed: boolean) {
  if (!uuid.test(t) || (id && !uuid.test(id)) || !ref || ref.length > 255) return false;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const result = await db.query(
      `UPDATE book_notice_deliveries SET delivered_at=CASE WHEN $4 OR failure_at IS NOT NULL THEN delivered_at ELSE coalesce(delivered_at,now()) END,
 failure_at=CASE WHEN $4 AND delivered_at IS NULL THEN coalesce(failure_at,now()) ELSE failure_at END WHERE tenant_id=$1 AND ($2::uuid IS NULL OR id=$2) AND provider_ref=$3 AND state='sent' RETURNING id`,
      [t, id, ref, failed]
    );
    await db.query('COMMIT');
    return result.rowCount === 1;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export function registerBookNoticeCallbacks(app: FastifyInstance, pool: Pool) {
  app.register(async (scoped) => {
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser(
      ['application/json', 'application/x-www-form-urlencoded'],
      { parseAs: 'string', bodyLimit: 65536 },
      (_q, raw, done) => done(null, raw)
    );
    scoped.post<{ Params: { tenant: string; id: string }; Body: string }>(
      '/webhooks/books/twilio/:tenant/:id',
      async (q, r) => {
        const { id, tenant } = q.params,
          fields = new URLSearchParams(q.body);
        if (!verifyTwilioDelivery(tenant, id, fields, String(q.headers['x-twilio-signature'] ?? ''), 'books'))
          return r.code(403).send();
        const status = fields.get('MessageStatus');
        if (!['delivered', 'failed', 'undelivered'].includes(status ?? '')) return r.code(204).send();
        return r
          .code(
            (await record(pool, tenant, id, fields.get('MessageSid') ?? '', status !== 'delivered')) ? 204 : 404
          )
          .send();
      }
    );
    scoped.post<{ Params: { tenant: string }; Body: string }>(
      '/webhooks/books/resend/:tenant',
      async (q, r) => {
        const t = q.params.tenant;
        if (
          !verifyResendDelivery(
            t,
            String(q.headers['svix-id'] ?? ''),
            String(q.headers['svix-timestamp'] ?? ''),
            q.body,
            String(q.headers['svix-signature'] ?? '')
          )
        )
          return r.code(403).send();
        let event;
        try {
          event = JSON.parse(q.body);
        } catch {
          return r.code(400).send();
        }
        if (!['email.delivered', 'email.bounced', 'email.failed'].includes(event?.type))
          return r.code(204).send();
        return r
          .code(
            (await record(pool, t, null, event.data?.email_id ?? '', event.type !== 'email.delivered'))
              ? 204
              : 404
          )
          .send();
      }
    );
  });
}
