import type { Pool, PoolClient } from 'pg';
import { fieldParent, fieldDecision } from '../../../packages/domains/src/field-records-access.ts';
import { authorize, authorizeNamed } from '../../../packages/policy/src/index.ts';
import type { FieldParent } from '../../../packages/contracts/src/field-records.ts';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from '../../api/src/staff-context.ts';
type Row = {
  event_kind?: 'field_dispatch' | 'field_reschedule' | 'field_lead';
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
type Payload = { title: string; body: string; data: { type: 'field_mention' } | { type:'field_lead'; requestId:string } | { type:'field_dispatch'|'field_reschedule'; visitId:string }; channelId: string };
type Result = { state: 'queued' | 'ticket' | 'delivered' | 'failed'; ticket?: string; error?: string };
type ExpoReply = { status?: string; id?: string; details?: { error?: string } };
interface FieldPushRail {
  deliver(db: PoolClient, t: string, r: Row, message: Payload): Promise<Result>;
}
const simulator: FieldPushRail = {
  async deliver(db, t, r, message) {
    if (r.event_kind) {
      await db.query('UPDATE fsm.field_dispatch_jobs SET push_mailbox_payload=$3 WHERE tenant_id=$1 AND id=$2',
        [t,r.mention_id,message]);
      return {state:'delivered'};
    }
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
          checking ? { ids: [r.ticket] } : { ...message, ...(r.event_kind ? {_contentAvailable:true} : {}), to: r.token, sound: 'default', ttl: 3600 }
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
  if (r.event_kind === 'field_lead') {
    return (row.role === 'owner' || row.role === 'admin') && authorizeNamed(policy, 'intakeRequest', {
      featureId:'OPS022',surface:'api',operation:'read',target:{tenantId:t,id:r.parent_id}
    }).allowed;
  }
  try {
    const parent = await fieldParent(
      db,
      { policy, actor: { tenantId: t, memberId: r.member_id, roleKey: row.role } },
      { kind: r.kind, id: r.parent_id }
    );
    if (r.event_kind) return authorize(parent.policy, {
      featureId:'OPS065',surface:'api',operation:'read',target:parent.target
    }).allowed;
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
        d.revoked_at IS NULL AND a.revoked_at IS NULL AND a.member_id=m.member_id AND EXISTS (SELECT FROM note_links nl
          WHERE nl.tenant_id=m.tenant_id AND nl.note_id=m.note_id AND nl.record_kind=m.parent_kind AND nl.record_id=m.parent_id)) eligible,
      p.created_at<now()-interval '23 hours' expired FROM field_mention_pushes p
      JOIN note_mentions m ON(m.tenant_id,m.id)=(p.tenant_id,p.mention_id)
      JOIN field_push_subscriptions s ON (s.tenant_id,s.device_id)=(p.tenant_id,p.device_id) JOIN field_devices d ON(d.tenant_id,d.id)=(s.tenant_id,s.device_id)
      JOIN access_sessions a ON(a.tenant_id,a.id)=(s.tenant_id,s.session_id)
      WHERE p.tenant_id=$1 AND p.state IN('queued','ticket') AND p.next_attempt<=now()
      ORDER BY p.next_attempt,p.mention_id LIMIT 1 FOR UPDATE OF p,s SKIP LOCKED`,
        [t]
      )
    ).rows[0] ?? (await db.query<Row>(`
      SELECT p.id mention_id,p.topic event_kind,s.device_id,s.member_id,'visit' kind,
        coalesce(p.payload->>'visitId',p.payload->>'requestId')::uuid parent_id,d.locale,s.mode,s.token,p.push_ticket ticket,
        CASE WHEN p.push_ticket IS NULL THEN 'queued' ELSE 'ticket' END state,
        p.attempt_count attempts,p.recorded_at<now()-interval '23 hours' expired,
        (s.enabled AND s.revision=(p.payload->>'revision')::bigint AND s.member_id=(p.payload->>'memberId')::uuid
         AND s.member_id=d.member_id AND d.revoked_at IS NULL AND a.member_id=s.member_id AND a.revoked_at IS NULL
         AND (CASE WHEN p.topic='field_lead' THEN a.expires_at>now() ELSE EXISTS (SELECT FROM visits v JOIN schedule_items i ON (i.tenant_id,i.id)=(v.tenant_id,v.schedule_item_id)
           JOIN schedule_assignments sa ON (sa.tenant_id,sa.schedule_item_id)=(i.tenant_id,i.id)
           WHERE v.tenant_id=p.tenant_id AND v.id=(p.payload->>'visitId')::uuid AND sa.member_id=s.member_id AND i.state='open') END)) eligible
      FROM fsm.field_dispatch_jobs p JOIN field_push_subscriptions s ON s.tenant_id=p.tenant_id AND s.device_id=(p.payload->>'deviceId')::uuid
      JOIN field_devices d ON (d.tenant_id,d.id)=(s.tenant_id,s.device_id)
      JOIN access_sessions a ON (a.tenant_id,a.id)=(s.tenant_id,s.session_id)
      WHERE p.tenant_id=$1 AND p.published_at IS NULL AND p.dead_at IS NULL AND p.next_attempt_at<=now()
      ORDER BY p.next_attempt_at,p.id LIMIT 1 FOR UPDATE OF p,s SKIP LOCKED`,[t])).rows[0];
    if (!r) {
      await db.query('COMMIT');
      return false;
    }
    const keys = [t, r.mention_id, r.device_id];
    if ((r.mode === 'simulator' && process.env.NODE_ENV === 'production') || r.expired || !(await allowed(db, t, r))) {
      if (r.event_kind) await db.query("UPDATE fsm.field_dispatch_jobs SET dead_at=now(),last_error_code='cancelled' WHERE tenant_id=$1 AND id=$2",[t,r.mention_id]);
      else await db.query(
        "UPDATE field_mention_pushes SET state='cancelled' WHERE tenant_id=$1 AND mention_id=$2 AND device_id=$3",
        keys
      );
    } else {
      const rail = r.mode === 'simulator' ? simulator : expo;
      const spanish = r.locale.startsWith('es');
      const payload: Payload = r.event_kind === 'field_lead' ? {
        title:'Fieldwork', channelId:'dispatch',
        body:spanish ? 'Recibiste una nueva solicitud de servicio.' : 'You received a new service request.',
        data:{type:'field_lead',requestId:r.parent_id},
      } : r.event_kind ? {
        title:'Fieldwork', channelId:'dispatch',
        body:r.event_kind==='field_dispatch'
          ? (spanish ? 'Tienes una nueva visita asignada.' : 'You have a newly assigned visit.')
          : (spanish ? 'El horario de tu visita cambió.' : 'Your visit schedule has changed.'),
        data:{type:r.event_kind,visitId:r.parent_id},
      } : {
        title: 'Fieldwork',
        body: r.locale.startsWith('es')
          ? 'Te mencionaron en una nota de trabajo.'
          : 'You were mentioned in a work note.',
        channelId: 'field-mentions',
        data: { type: 'field_mention' },
      };
      const o = await rail.deliver(db, t, r, payload);
      const delay = o.state === 'ticket' ? 900 : Math.min(1200,15 * 2 ** Math.min(r.attempts,8));
      if (r.event_kind) await db.query(`UPDATE fsm.field_dispatch_jobs SET
        attempt_count=attempt_count+1,next_attempt_at=now()+make_interval(secs=>$3),
        push_ticket=CASE WHEN $4='ticket' THEN coalesce($5,push_ticket) END,last_error_code=$6,
        published_at=CASE WHEN $4='delivered' THEN now() END, dead_at=CASE WHEN $4='failed' THEN now() END
        WHERE tenant_id=$1 AND id=$2`,[t,r.mention_id,delay,o.state,o.ticket??null,o.error??null]);
      else await db.query(
        `UPDATE field_mention_pushes SET state=$4,ticket=coalesce($5,ticket),last_error=$6,attempts=attempts+1,
        next_attempt=now()+make_interval(secs=>$7) WHERE tenant_id=$1 AND mention_id=$2 AND device_id=$3`,
        [
          ...keys,
          o.state,
          o.ticket ?? null,
          o.error ?? null,
          delay,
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
