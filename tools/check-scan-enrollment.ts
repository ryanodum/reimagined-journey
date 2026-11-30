import { Pool } from 'pg';
const [action, tenantId, gatewayId, approval, expires] = process.argv.slice(2);
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
if (
  !['approve', 'revoke'].includes(action) ||
  ![tenantId, gatewayId].every((s) => uuid.test(s ?? '')) ||
  (action === 'approve' &&
    (!approval?.trim() || approval.length > 200 || (expires && !(Date.parse(expires) > Date.now())))) ||
  !process.env.FSM_BOOTSTRAP_DATABASE_URL
)
  throw Error(
    'Use approve TENANT_UUID GATEWAY_UUID APPROVAL_REFERENCE [EXPIRES_ISO] or revoke TENANT_UUID GATEWAY_UUID with FSM_BOOTSTRAP_DATABASE_URL.'
  );
const pool = new Pool({ connectionString: process.env.FSM_BOOTSTRAP_DATABASE_URL });
const db = await pool.connect();
try {
  await db.query('BEGIN');
  await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
  if (action === 'revoke')
    await db.query('DELETE FROM check_scan_enrollments WHERE tenant_id=$1 AND gateway_id=$2', [
      tenantId,
      gatewayId
    ]);
  else {
    const r = await db.query(
      `INSERT INTO check_scan_enrollments(tenant_id,gateway_id,approval_reference,expires_at)
    SELECT g.tenant_id,g.id,$3,$4::timestamptz FROM payment_gateways g JOIN tenants t ON t.id=g.tenant_id
    WHERE g.tenant_id=$1 AND g.id=$2 AND g.enabled AND g.provider IN('stripe','stripe_connect') AND
    g.country='US' AND t.country='US' AND g.ach_transaction_limit_minor IS NOT NULL
    ON CONFLICT(tenant_id,gateway_id) DO UPDATE SET approval_reference=excluded.approval_reference,
      expires_at=excluded.expires_at,approved_at=excluded.approved_at`,
      [tenantId, gatewayId, approval, expires ?? null]
    );
    if (!r.rowCount) throw Error('Approve an active US merchant for ACH before enrolling it.');
  }
  await db.query('COMMIT');
} catch (e) {
  await db.query('ROLLBACK');
  throw e;
} finally {
  db.release();
  await pool.end();
}
