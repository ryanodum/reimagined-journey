import type { Pool } from 'pg';

export async function currentReferralForm(
  pool: Pool,
  tenantId: string,
  code: string
): Promise<string | null> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN READ ONLY');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
    const { rows } = await db.query<{ public_token: string }>(
      `SELECT l.public_token FROM hub_referral_links r
      JOIN clients c ON (c.tenant_id,c.id)=(r.tenant_id,r.client_id) AND c.archived_at IS NULL
      JOIN tenants t ON t.id=r.tenant_id AND t.access_state='open'
      JOIN portal_settings s ON s.tenant_id=t.id AND s.show_referrals
      JOIN booking_forms f ON f.tenant_id=t.id AND f.status='published' AND f.is_default
      JOIN intake_links l ON (l.tenant_id,l.form_id)=(f.tenant_id,f.id)
      WHERE r.tenant_id=$1 AND r.opaque_code=$2 AND EXISTS (SELECT FROM subscriptions z WHERE z.tenant_id=t.id
        AND z.state IN ('trial','paid') AND z.valid_during @> statement_timestamp())`,
      [tenantId, code]
    );
    await db.query('COMMIT');
    return rows[0]?.public_token ?? null;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
