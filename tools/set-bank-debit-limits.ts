import { Client } from 'pg';
const [tenant, gateway, perCharge, perDay, perMonth] = process.argv.slice(2);
const uuid = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
if (!uuid.test(tenant ?? '') || !uuid.test(gateway ?? '') ||
    ![perCharge, perDay, perMonth].every(v => /^[1-9]\d{0,17}$/.test(v ?? '')) ||
    BigInt(perDay) < BigInt(perCharge) || BigInt(perMonth) < BigInt(perDay)) {
  throw Error('Supply workspace ID, gateway ID and approved transaction, daily and rolling 30-day limits in USD cents.');
}
const url = process.env.FSM_PROVIDER_ADMIN_DATABASE_URL;
if (!url) throw Error('Configure the payment operations database connection.');
const db = new Client({connectionString:url});
await db.connect();
try {
  await db.query('BEGIN');
  await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[tenant]);
  const updated=await db.query(`UPDATE payment_gateways SET ach_transaction_limit_minor=$3,
    ach_day_limit_minor=$4,ach_30_day_limit_minor=$5 WHERE tenant_id=$1 AND id=$2 AND enabled
    AND country='US' AND provider IN('stripe','stripe_connect') RETURNING id`,
    [tenant,gateway,perCharge,perDay,perMonth]);
  if (!updated.rowCount) throw Error('The approved US Stripe gateway was not found.');
  await db.query('COMMIT');
} catch (err) {
  await db.query('ROLLBACK');
  throw err;
} finally {
  await db.end();
}
