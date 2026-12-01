// Seed only the empty disposable database created by dev:core.
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { publishDemoBooking } from './local-booking.ts';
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
    INSERT INTO tenants(id,display_name,country,currency) VALUES (coalesce($1::uuid,gen_random_uuid()),'Linden Field Services','US','USD') RETURNING id`, [process.env.FSM_BOOTSTRAP_TENANT_ID ?? null]);
  const id = tenant.rows[0].id;
  const identity = await db.query<{id:string}>('INSERT INTO identities(email,password_hash) VALUES ($1,$2) RETURNING id',[email,hash]);
  await db.query(`INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
    VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now(),NULL,'[)'),49900)`,[id]);
  await db.query(`INSERT INTO members(tenant_id,identity_id,display_name,role_key,state,activated_at)
    VALUES($1,$2,'Local owner','owner','active',now())`,[id,identity.rows[0].id]);
  if (process.env.FSM_SEED_WORKSPACE === 'true') {
    await db.query(`INSERT INTO portal_settings(tenant_id,public_business_name,show_referrals) VALUES($1,'Linden Field Services',true)`,[id]);
    await db.query(`INSERT INTO payment_gateways(tenant_id,provider,country,credential_ref,merchant_ref,enabled,ach_transaction_limit_minor,ach_day_limit_minor,ach_30_day_limit_minor)
      VALUES($1,'stripe_connect','US','simulator:wallet','acct_local',true,250000,1000000,5000000)`,[id]);
  }
  if(process.env.FSM_SEED_FIELD_DAY==='true')await (await import('../apps/mobile/tests/seed-field-day.ts')).seedFieldDay(db,id);
  await db.query('COMMIT');
  if(process.env.FSM_SEED_WORKSPACE === 'true') {
    const forms=await publishDemoBooking(id,email,password);
    const site='http://127.0.0.1:'+(process.env.FSM_SITES_PORT??3101);
    console.log(`Customer booking ${site}/book/${forms.serviceToken}\nAssessment request ${site}/book/${forms.assessmentToken}`);
  }
  if(process.env.FSM_SEED_WORKSPACE === 'true'){
    console.log(`Client Hub ${process.env.FSM_HUB_ORIGIN}/?tenant=${id}
Demo customer avery@example.test`);
  }
  console.log(`Local tenant ${id}\nOwner email ${email}`);
  if (!process.env.FSM_DEMO_PASSWORD) console.log(`Temporary local password ${password}`);
} catch (error) {
  await db.query('ROLLBACK');
  throw error;
} finally {
  await db.end();
}
