import type { PoolClient } from 'pg';
import { fail, uuid, type FieldRecordContext } from './field-records-access.ts';
import { fieldWorkspaceAccess } from './field-records.ts';

export const pushMode = () => (process.env.NODE_ENV === 'production' || process.env.FSM_FIELD_PUSH_MODE === 'expo' ? 'expo' : 'simulator');
export async function fieldPushSettings(
  db: PoolClient,
  c: FieldRecordContext,
  { deviceId }: { deviceId: string }
) {
  const device = uuid(deviceId);
  const active = (
    await db.query(
      'SELECT FROM field_devices WHERE tenant_id=$1 AND id=$2 AND member_id=$3 AND revoked_at IS NULL',
      [c.actor.tenantId, device, c.actor.memberId]
    )
  ).rowCount;
  const available = !!active && (await fieldWorkspaceAccess(db, c)).mentions;
  const subscription =
    available &&
    (
      await db.query(
        'SELECT enabled FROM field_push_subscriptions WHERE tenant_id=$1 AND device_id=$2 AND member_id=$3 AND mode=$4 AND EXISTS (SELECT FROM access_sessions a WHERE a.tenant_id=$1 AND a.id=session_id AND a.revoked_at IS NULL)',
        [c.actor.tenantId, device, c.actor.memberId, pushMode()],
      )
    ).rows[0];
  return { available, enabled: !!subscription?.enabled, mode: pushMode() };
}
export async function setFieldPush(
  db: PoolClient,
  c: FieldRecordContext,
  i: { deviceId: string; enabled: boolean; token?: string }
) {
  const { mode, available } = await fieldPushSettings(db, c, i);
  const { tenantId, memberId, sessionId } = c.actor;
  if (!i.enabled) {
    await db.query(
      'UPDATE field_push_subscriptions SET enabled=false,revision=revision+1 WHERE tenant_id=$1 AND device_id=$2 AND member_id=$3 AND enabled',
      [tenantId, i.deviceId, memberId]
    );
    return { available, mode, enabled: false };
  }
  if (!available) fail('FORBIDDEN', 'Mention alerts are unavailable for this device.');
  const token = mode === 'simulator' ? 'simulator:' + i.deviceId : i.token;
  if (!token || (mode === 'expo' && !/^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]{10,200}\]$/.test(token)))
    fail('INVALID_INPUT', 'Register a valid Expo push token.');
  await db.query(
    `INSERT INTO field_push_subscriptions(tenant_id,device_id,member_id,session_id,mode,token,enabled)
    VALUES($1,$2,$3,$4,$5,$6,true) ON CONFLICT(tenant_id,device_id) DO UPDATE SET member_id=excluded.member_id,
    session_id=excluded.session_id,mode=excluded.mode,token=excluded.token,enabled=true,revision=field_push_subscriptions.revision+1
    WHERE NOT field_push_subscriptions.enabled OR field_push_subscriptions.member_id <> excluded.member_id OR (field_push_subscriptions.session_id,field_push_subscriptions.token,
    field_push_subscriptions.mode) IS DISTINCT FROM (excluded.session_id,excluded.token,excluded.mode)`,
    [tenantId, i.deviceId, memberId, sessionId, mode, token]
  );
  return { available, mode, enabled: true };
}
