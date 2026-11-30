import { Pool } from 'pg';
import { activeAgreement } from '../packages/domains/src/money-services-access.ts';
import { receiveMoneyEvent } from '../packages/domains/src/money-services-events.ts';
const url = process.env.FSM_BOOTSTRAP_DATABASE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1' || process.env.NODE_ENV === 'production')
  throw Error('Financial fixtures require a disposable local database.');
const pool = new Pool({ connectionString: url }),
  db = await pool.connect();
try {
  await db.query('BEGIN');
  const current = (
    await db.query(
      "SELECT m.tenant_id AS tenant,m.id AS member FROM identities i JOIN members m ON m.identity_id=i.id WHERE i.email='owner@fsm.test' AND m.role_key='owner' AND m.state='active' ORDER BY m.tenant_id LIMIT 1"
    )
  ).rows[0];
  if (!current) throw Error('Create the disposable local owner first.');
  const t = current.tenant;
  await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
  if (
    !(
      await db.query(
        "SELECT FROM financial_service_agreements WHERE tenant_id=$1 AND mode='production' LIMIT 1",
        [t]
      )
    ).rowCount
  ) {
    await db.query("UPDATE tenants SET created_at=least(created_at,now()-interval '4 months') WHERE id=$1", [
      t,
    ]);
    const stripe = (await db.query('SELECT id FROM payment_gateways WHERE tenant_id=$1 AND enabled', [t]))
      .rows[0];
    if (!stripe)
      await db.query(
        "INSERT INTO payment_gateways(tenant_id,provider,country,credential_ref,merchant_ref,enabled) SELECT id,'stripe_connect',country,'simulator:wallet','demo-primary',true FROM tenants WHERE id=$1",
        [t]
      );
    for (const product of ['wisetack', 'capital', 'treasury', 'fundbox', 'alternative']) {
      await db.query(
        `INSERT INTO financial_service_agreements(tenant_id,product,mode,partner,external_account,credential_ref,agreement_ref,effective_at,processor_active_since)
 VALUES($1,$2,'simulator','local',$3,'simulator:money','Local financial approval',now()-interval '4 months',now()-interval '4 months') ON CONFLICT(tenant_id,product) DO NOTHING`,
        [t, product, product === 'alternative' ? 'local-square' : 'local-' + product]
      );
    }
    const exists = (
      await db.query(
        "SELECT id FROM treasury_accounts WHERE tenant_id=$1 AND participant_ref='existing-local-participant'",
        [t]
      )
    ).rows[0];
    if (!exists) {
      const chart = (
        await db.query(
          "INSERT INTO chart_accounts(tenant_id,code,name,kind,cash_flow_category) VALUES($1,'LOCALTREAS','Local business account','asset','cash') RETURNING id",
          [t]
        )
      ).rows[0];
      const account = (
        await db.query(
          "INSERT INTO treasury_accounts(tenant_id,provider_ref,participant_ref,ledger_account_id,country,currency,status) VALUES($1,'fa_demo','existing-local-participant',$2,'US','USD','active') RETURNING id",
          [t, chart.id]
        )
      ).rows[0];
      await db.query(
        "INSERT INTO treasury_destinations(tenant_id,treasury_id,provider_ref,display_name,verified_at) VALUES($1,$2,'pm_demo','Business checking ending 1904',now())",
        [t, account.id]
      );
      await db.query(
        "INSERT INTO treasury_cardholders(tenant_id,treasury_id,member_id,provider_ref,consented_at,shipping_name,shipping_address) VALUES($1,$2,$3,'ich_demo',now(),'Local Owner',$4)",
        [
          t,
          account.id,
          current.member,
          JSON.stringify({
            line1: '10 Test Lane',
            city: 'Boston',
            state: 'MA',
            postal_code: '02101',
            country: 'US',
          }),
        ]
      );
      await db.query(
        "INSERT INTO spend_cards(tenant_id,treasury_id,holder_id,provider_ref,last_four,daily_limit_minor,monthly_limit_minor,atm_limit_minor) VALUES($1,$2,$3,'ic_demo','2571',1000000,5000000,30000)",
        [t, account.id, current.member]
      );
      await receiveMoneyEvent(db, await activeAgreement(db, t, 'treasury'), {
        eventId: 'local-initial-balance',
        ref: 'fa_demo',
        type: 'balance',
        amountMinor: '2500000',
        currency: 'USD',
        at: new Date().toISOString(),
      });
    }
    await db.query(
      "INSERT INTO payment_gateways(tenant_id,provider,country,credential_ref,merchant_ref,enabled) SELECT $1,'square','US','simulator:alternative','local-square',false WHERE NOT EXISTS(SELECT FROM payment_gateways WHERE tenant_id=$1 AND merchant_ref='local-square')",
      [t]
    );
  }
  await db.query('COMMIT');
  console.log('Financial simulator ready for ' + t);
} catch (e) {
  await db.query('ROLLBACK');
  throw e;
} finally {
  db.release();
  await pool.end();
}
