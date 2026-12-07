import { registerArrivalReports } from './field-sync.ts';
import { Client, type Pool } from 'pg';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { staffThreads } from '../../../packages/domains/src/communications.ts';
import { ringingScreen } from '../../../packages/domains/src/voip.ts';

type Change = 'call' | 'sms' | 'schedule' | 'snapshot' | 'heartbeat';
type Subscriber = { tenant: string; refresh: (kind: Change) => void; close: () => void };
const forbidden = (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'FORBIDDEN';
export function registerRealtime(
  app: FastifyInstance,
  pool: Pool,
  session: (req: FastifyRequest) => Promise<ApiContext>,
) {
  registerArrivalReports(app, pool, session);
  const subscribers = new Set<Subscriber>();
  let connection: Promise<Client> | undefined;
  function listen() {
    if (!connection)
      connection = (async () => {
        const client = new Client(pool.options);
        const reset = () => {
          connection = undefined;
          for (const s of subscribers) s.close();
        };
        client.on('error', reset);
        client.on('end', reset);
        client.on('notification', (n) => {
          try {
            const event = JSON.parse(n.payload ?? '');
            if (event.kind === 'call' || event.kind === 'sms' || event.kind === 'schedule')
              for (const s of subscribers) if (s.tenant === event.tenant) s.refresh(event.kind);
          } catch {
            /* Ignore malformed invalidations. */
          }
        });
        await client.connect();
        try {
          await client.query('LISTEN fsm_communications');
        } catch (e) {
          await client.end();
          throw e;
        }
        return client;
      })().catch((e) => {
        connection = undefined;
        throw e;
      });
    return connection;
  }
  app.addHook('preClose', async () => {
    for (const s of subscribers) s.close();
  });
  app.addHook('onClose', async () => {
    if (connection) await (await connection).end();
  });
  app.get('/v1/events/stream', async (req, reply) => {
    const ctx = await session(req);
    await withStaffContext(ctx, false, async () => {});
    await listen();
    reply.hijack();
    reply.raw.socket?.setTimeout(0);
    const out = reply.raw;
    out.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'private, no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    out.write('retry: 3000\n\n');
    let closed = false,
      running = false;
    const pending = new Set<Change>();
    let previousCall: string | undefined, previousUnread: number | undefined;
    function send(kind: string, data: unknown) {
      if (!closed && !out.write('event: ' + kind + '\ndata: ' + JSON.stringify(data) + '\n\n')) close();
    }
    function close() {
      if (closed) return;
      closed = true;
      subscribers.delete(subscriber);
      clearInterval(timer);
      out.end();
    }
    async function pump() {
      if (running) return;
      running = true;
      try {
        while (!closed && pending.size) {
          const batch = new Set(pending);
          pending.clear();
          if (![...batch].some((kind) => kind === 'snapshot' || kind === 'call' || kind === 'sms')) {
            const db = await pool.connect();
            try {
              await db.query('BEGIN READ ONLY');
              await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [ctx.actor.tenantId]);
              const session = await db.query(
                `SELECT 1 FROM access_sessions s JOIN members m
                    ON (m.tenant_id,m.id)=(s.tenant_id,s.member_id) JOIN tenants t ON t.id=s.tenant_id
                    WHERE (s.tenant_id,s.member_id,s.id)=($1,$2,$3) AND m.state='active' AND t.access_state='open'
                    AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`,
                [ctx.actor.tenantId, ctx.actor.memberId, ctx.actor.sessionId],
              );
              await db.query('COMMIT');
              if (!session.rowCount) {
                close();
                return;
              }
            } catch (e) {
              await db.query('ROLLBACK');
              throw e;
            } finally {
              db.release();
            }
            if (batch.has('schedule')) send('schedule', {});
            if (batch.has('heartbeat') && !closed) out.write(': heartbeat\n\n');
            continue;
          }
          const initial = batch.has('snapshot');
          const update = await withStaffContext(ctx, 'read-snapshot', async (db, policy) => {
            const result: { call?: Awaited<ReturnType<typeof ringingScreen>>; unread?: number } = {};
            if (initial || batch.has('call')) {
              try {
                result.call = await ringingScreen(db, { actor: ctx.actor, policy });
              } catch (e) {
                if (!forbidden(e)) throw e;
                result.call = null;
              }
            }
            if (initial || batch.has('sms')) {
              try {
                let count = 0,
                  after: string | undefined;
                for (;;) {
                  const page = await staffThreads(
                    db,
                    policy,
                    { unread: true, limit: 100, after, smsOnly: true },
                    true,
                  );
                  count += page.length;
                  if (page.length < 100) break;
                  after = page.at(-1)!.id;
                }
                result.unread = count;
              } catch (e) {
                if (!forbidden(e)) throw e;
                result.unread = 0;
              }
            }
            return result;
          });
          if (batch.has('schedule')) send('schedule', {});
          if ('call' in update) {
            const value = JSON.stringify(update.call);
            if (batch.has('call') || previousCall !== value) send('call', update.call);
            previousCall = value;
          }
          if ('unread' in update) {
            if (batch.has('sms') || previousUnread !== update.unread) send('sms', { unread: update.unread });
            previousUnread = update.unread;
          }
          if (batch.has('heartbeat') && !closed) out.write(': heartbeat\n\n');
        }
      } catch {
        close();
      } finally {
        running = false;
      }
    }
    const subscriber: Subscriber = {
      tenant: ctx.actor.tenantId,
      refresh(kind) {
        pending.add(kind);
        void pump();
      },
      close,
    };
    const timer = setInterval(() => subscriber.refresh('heartbeat'), 25000);
    subscribers.add(subscriber);
    out.once('close', close);
    subscriber.refresh('snapshot');
  });
}
