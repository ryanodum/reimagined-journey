import { Client } from 'pg';
// Account-servicing command for recording an already agreed quote. Its terms
// are read-only to workspace owners until accepted in Subscription settings.
const [tenant, product, reference, amount, expires, basePlan, seats, term] = process.argv.slice(2);
if (
  !process.env.FSM_BOOTSTRAP_DATABASE_URL ||
  !tenant ||
  !reference ||
  !/^(bookkeeping|Custom)$/.test(product ?? '') ||
  !/^\d+$/.test(amount ?? '') ||
  !Number.isFinite(Date.parse(expires ?? '')) ||
  Date.parse(expires!) <= Date.now() ||
  (product === 'Custom' ? !basePlan || !seats || !term : basePlan || seats || term)
)
  throw new Error(
    'Supply tenant, product (bookkeeping or Custom), signed reference, monthly USD cents and future ISO expiry. Custom also requires base plan, included seats and commitment.'
  );
const db = new Client({ connectionString: process.env.FSM_BOOTSTRAP_DATABASE_URL });
await db.connect();
try {
  const r = await db.query(
    'INSERT INTO commercial_offers(tenant_id,product,signed_ref,monthly_amount,expires_at,base_plan,included_seats,commitment) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
    [tenant, product, reference, amount, expires, basePlan ?? null, seats ?? null, term ?? null]
  );
  console.log('Issued account offer ' + r.rows[0].id);
} finally {
  await db.end();
}
