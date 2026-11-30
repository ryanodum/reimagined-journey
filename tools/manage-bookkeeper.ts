import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { assignBookkeeper } from '../packages/domains/src/bookkeeping-access.ts';
import { hashPassword } from '../packages/domains/src/identity.ts';
/** Run through the restricted operator provisioning process with an existing signed commercial agreement. */
const [tenant, mail, displayName, quote] = process.argv.slice(2);
const url = process.env.FSM_BOOTSTRAP_DATABASE_URL,
  password = process.env.FSM_NEW_BOOKKEEPER_PASSWORD;
if (!url || !tenant || !mail || !displayName || !quote)
  throw Error(
    'Supply tenant ID, operator email, operator display name and signed quote reference with admin database credentials.'
  );
const pool = new pg.Pool({ connectionString: url }),
  db = await pool.connect();
try {
  await db.query('BEGIN');
  const normalized = mail.trim().toLowerCase();
  let who = (await db.query('SELECT id FROM identities WHERE email=$1', [normalized])).rows[0];
  if (!who) {
    if (!password) throw Error('A new operator requires FSM_NEW_BOOKKEEPER_PASSWORD.');
    who = (
      await db.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3) RETURNING id', [
        randomUUID(),
        normalized,
        await hashPassword(password),
      ])
    ).rows[0];
  }
  await db.query(
    'INSERT INTO fsm.book_operators(identity_id,display_name) VALUES($1,$2) ON CONFLICT(identity_id) DO UPDATE SET display_name=EXCLUDED.display_name',
    [who.id, displayName]
  );
  const c = await assignBookkeeper(db, tenant, who.id, quote);
  await db.query('COMMIT');
  console.log('Assigned bookkeeping engagement ' + c.id);
} catch (e) {
  await db.query('ROLLBACK');
  throw e;
} finally {
  db.release();
  await pool.end();
}
