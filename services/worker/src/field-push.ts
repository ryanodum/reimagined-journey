import type { Pool, PoolClient } from 'pg';
import { fieldParent, fieldDecision } from '../../../packages/domains/src/field-records-access.ts';
import { authorizeNamed } from '../../../packages/policy/src/index.ts';
import type { FieldParent } from '../../../packages/contracts/src/field-records.ts';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from '../../api/src/staff-context.ts';
type Row = {
  mention_id: string;
  device_id: string;
  member_id: string;
  state: 'queued' | 'ticket';
  mode: 'simulator' | 'expo';
  token: string;
  ticket: string | null;
  eligible: boolean;
  locale: string;
  kind: FieldParent['kind'];
  parent_id: string;
  attempts: number;
  expired: boolean;
};
type Payload = { title: string; body: string; data: { type: 'field_mention' }; channelId: string };
type Result = { state: 'queued' | 'ticket' | 'delivered' | 'failed'; ticket?: string; error?: string };
type ExpoReply = { status?: string; id?: string; details?: { error?: string } };
interface FieldPushRail {
  deliver(db: PoolClient, t: string, r: Row, message: Payload): Promise<Result>;
}
const simulator: FieldPushRail = {
  async deliver(db, t, r, message) {
    await db.query(
      'INSERT INTO field_push_mailbox(tenant_id,mention_id,device_id,payload) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [t, r.mention_id, r.device_id, message]
    );
    return { state: 'delivered' };
  },
};
const expo: FieldPushRail = {
  async deliver(_db, _t, r, message) {
    const checking = r.state === 'ticket';
    try {
      const res = await fetch('https://exp.host/--/api/v2/push/' + (checking ? 'getReceipts' : 'send'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.EXPO_ACCESS_TOKEN
            ? { Authorization: 'Bearer ' + process.env.EXPO_ACCESS_TOKEN }
            : {}),
        },
        body: JSON.stringify(
          checking ? { ids: [r.ticket] } : { ...message, to: r.token, sound: 'default', ttl: 3600 }
        ),
        signal: AbortSignal.timeout(7000),
      });
      if (res.status === 429 || res.status >= 500) return { state: r.state, error: 'upstream_unavailable' };
      if (!res.ok) return { state: 'failed', error: 'provider_rejected' };
      const { data } = (await res.json()) as { data: ExpoReply | Record<string, ExpoReply> };
      const reply: ExpoReply | undefined = checking
        ? (data as Record<string, ExpoReply>)[r.ticket!]
        : (data as ExpoReply);
      if (!reply || typeof reply !== 'object') return { state: r.state, error: 'receipt_pending' };
      if (reply.status === 'ok') {
        if (checking) return { state: 'delivered' };
        if (reply.id) return { state: 'ticket', ticket: reply.id };
      }
      if (reply.details?.error === 'MessageRateExceeded') return { state: 'queued', error: 'rate_limited' };
      return {
        state: 'failed',
        error: reply.details?.error === 'DeviceNotRegistered' ? 'device_unregistered' : 'provider_rejected',
      };
    } catch {
      return { state: r.state, error: 'upstream_unavailable' };
    }
  },
};
async function allowed(db: PoolClient, t: string, r: Row) {
  if (!r.eligible) return false;
  const row = (
    await db.query<LiveRow>(
      `SELECT statement_timestamp() AS "asOf",statement_timestamp()+interval '5 minutes' AS "expiresAt",${memberPolicyColumns}
    FROM tenants t JOIN members m ON m.tenant_id=t.id WHERE t.id=$1 AND m.id=$2 AND m.state='active'`,
      [t, r.member_id]
    )
  ).rows[0];
  if (!row || row.access !== 'open') return false;
  const policy = {
    ...policyFromMemberRow(row, t, r.member_id, 'authenticated_service', true),
    transaction: db,
  };
  try {
    const parent = await fieldParent(
      db,
      { policy, actor: { tenantId: t, memberId: r.member_id, roleKey: row.role } },
      { kind: r.kind, id: r.parent_id }
    );
    fieldDecision(parent, 'OPS068', 'read', 'readFieldNotes');
    return authorizeNamed(policy, 'myFieldMentions', {
      featureId: 'OPS071',
      surface: 'api',
      operation: 'read',
      target: { tenantId: t, id: r.member_id, ownerId: r.member_id },
    }).allowed;
  } catch (e) {
    if (['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) return false;
    throw e;
  }
}
export async function drainFieldPush(pool: Pool, t: string) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const r = (
      await db.query<Row>(
        `SELECT p.*,m.parent_kind kind,m.parent_id,m.member_id,d.locale,s.mode,s.token,
      (m.read_at IS NULL AND s.enabled AND s.revision=p.subscription_revision AND s.member_id=m.member_id AND d.member_id=m.member_id AND
        d.revoked_at IS NULL AND a.revoked_at IS NULL AND a.expires_at>now() AND a.member_id=m.member_id AND EXISTS (SELECT FROM note_links nl
          WHERE nl.tenant_id=m.tenant_id AND nl.note_id=m.note_id AND nl.record_kind=m.parent_kind AND nl.record_id=m.parent_id)) eligible,
      p.created_at<now()-interval '23 hours' expired FROM field_mention_pushes p
      JOIN note_mentions m ON(m.tenant_id,m.id)=(p.tenant_id,p.mention_id)
      JOIN field_push_subscriptions s ON (s.tenant_id,s.device_id)=(p.tenant_id,p.device_id) JOIN field_devices d ON(d.tenant_id,d.id)=(s.tenant_id,s.device_id)
      JOIN access_sessions a ON(a.tenant_id,a.id)=(s.tenant_id,s.session_id)
      WHERE p.tenant_id=$1 AND p.state IN('queued','ticket') AND p.next_attempt<=now()
      ORDER BY p.next_attempt,p.mention_id LIMIT 1 FOR UPDATE OF p SKIP LOCKED`,
        [t]
      )
    ).rows[0];
    if (!r) {
      await db.query('COMMIT');
      return false;
    }
    const keys = [t, r.mention_id, r.device_id];
    if ((r.mode === 'simulator' && process.env.NODE_ENV === 'production') || r.expired || !(await allowed(db, t, r))) {
      await db.query(
        "UPDATE field_mention_pushes SET state='cancelled' WHERE tenant_id=$1 AND mention_id=$2 AND device_id=$3",
        keys
      );
    } else {
      const rail = r.mode === 'simulator' ? simulator : expo;
      const payload: Payload = {
        title: 'Fieldwork',
        body: r.locale.startsWith('es')
          ? 'Te mencionaron en una nota de trabajo.'
          : 'You were mentioned in a work note.',
        channelId: 'field-mentions',
        data: { type: 'field_mention' },
      };
      const o = await rail.deliver(db, t, r, payload);
      await db.query(
        `UPDATE field_mention_pushes SET state=$4,ticket=coalesce($5,ticket),last_error=$6,attempts=attempts+1,
        next_attempt=now()+make_interval(secs=>$7) WHERE tenant_id=$1 AND mention_id=$2 AND device_id=$3`,
        [
          ...keys,
          o.state,
          o.ticket ?? null,
          o.error ?? null,
          o.state === 'ticket' ? 900 : Math.min(1200, 15 * 2 ** Math.min(r.attempts, 8)),
        ]
      );
      if (o.error === 'device_unregistered')
        await db.query(
          'UPDATE field_push_subscriptions SET enabled=false,revision=revision+1 WHERE tenant_id=$1 AND device_id=$2 AND token=$3',
          [t, r.device_id, r.token]
        );
    }
    await db.query('COMMIT');
    return true;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
