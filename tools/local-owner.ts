// Seed only the empty disposable database created by dev:core.
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { hashPassword } from '../packages/domains/src/identity.ts';

const url = process.env.FSM_BOOTSTRAP_DATABASE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1') throw new Error('A local bootstrap connection is required');
const db = new Client({ connectionString: url });
const email = 'owner@fsm.test';
const password = process.env.FSM_DEMO_PASSWORD ?? randomBytes(24).toString('base64url');
const hash = await hashPassword(password);
await db.connect();
try {
  await db.query('BEGIN');
  await db.query('LOCK TABLE tenants IN EXCLUSIVE MODE');
  if ((await db.query('SELECT 1 FROM tenants LIMIT 1')).rowCount) throw new Error('Bootstrap requires an empty database');
  const tenant = await db.query<{id:string}>(`
    INSERT INTO tenants(display_name,country,currency) VALUES ('Local service company','US','USD') RETURNING id`);
  const id = tenant.rows[0].id;
  const identity = await db.query<{id:string}>('INSERT INTO identities(email,password_hash) VALUES ($1,$2) RETURNING id',[email,hash]);
  await db.query(`INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
    VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)`,[id]);
  await db.query(`INSERT INTO members(tenant_id,identity_id,display_name,role_key,state,activated_at)
    VALUES($1,$2,'Local owner','owner','active',now())`,[id,identity.rows[0].id]);
  await db.query('COMMIT');
  console.log(`Local tenant ${id}\nOwner email ${email}`);
  if (!process.env.FSM_DEMO_PASSWORD) console.log(`Temporary local password ${password}`);
} catch (error) {
  await db.query('ROLLBACK');
  throw error;
} finally {
  await db.end();
}
