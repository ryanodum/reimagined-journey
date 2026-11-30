import pg from 'pg';
import { randomUUID, randomBytes } from 'node:crypto';
import { hashPassword } from '../packages/domains/src/identity.ts';
import { assignBookkeeper } from '../packages/domains/src/bookkeeping-access.ts';
const url = process.env.FSM_BOOTSTRAP_DATABASE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1' || process.env.NODE_ENV === 'production')
  throw Error('Local bookkeeping fixtures require a disposable loopback database.');
const pool = new pg.Pool({ connectionString: url }),
  db = await pool.connect();
try {
  await db.query('BEGIN');
  const t = (
    await db.query(
      "SELECT t.id FROM tenants t JOIN members m ON(m.tenant_id,m.role_key)=(t.id,'owner') JOIN identities i ON i.id=m.identity_id WHERE i.email='owner@fsm.test' ORDER BY t.id LIMIT 1"
    )
  ).rows[0]?.id;
  if (!t) throw Error('Local subscriber unavailable.');
  const password = process.env.FSM_DEMO_PASSWORD ?? randomBytes(20).toString('base64url'),
    email = 'bookkeeper@fsm.test';
  await db.query(
    "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount,quote_ref) SELECT $1,'bookkeeping',tstzrange(now(),null,'[)'),17500,'local-separate-agreement' WHERE NOT EXISTS(SELECT FROM addon_subscriptions WHERE tenant_id=$1 AND addon='bookkeeping' AND effective_during @> now())",
    [t]
  );
  let operator = (await db.query('SELECT id FROM identities WHERE email=$1', [email])).rows[0]?.id;
  if (!operator) {
    operator = randomUUID();
    await db.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      operator,
      email,
      await hashPassword(password),
    ]);
  }
  await db.query(
    "INSERT INTO fsm.book_operators(identity_id,display_name) VALUES($1,'Morgan Ledger') ON CONFLICT DO NOTHING",
    [operator]
  );
  const rate = (
    await db.query(
      "SELECT quote_ref FROM addon_subscriptions WHERE tenant_id=$1 AND addon='bookkeeping' AND effective_during @> now()",
      [t]
    )
  ).rows[0].quote_ref;
  await assignBookkeeper(db, t, operator, rate);
  await db.query('COMMIT');
  console.log('Local assigned bookkeeper ' + email);
  if (!process.env.FSM_DEMO_PASSWORD) console.log('Temporary local bookkeeper password ' + password);
} catch (e) {
  await db.query('ROLLBACK');
  throw e;
} finally {
  db.release();
  await pool.end();
}
