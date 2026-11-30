import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
type Enrollment = {
  tenantId: string;
  product: 'treasury' | 'capital' | 'wisetack' | 'fundbox' | 'alternative';
  mode: 'simulator' | 'production';
  partner: string;
  externalAccount: string;
  credentialRef: string;
  agreementRef: string;
  effectiveAt: string;
  expiresAt?: string;
  processorActiveSince?: string;
  treasury?: {
    financialAccountRef: string;
    participantRef: string;
    label: string;
    cardholders?: {
      memberId: string;
      ref: string;
      consentedAt: string;
      shippingName: string;
      shippingAddress: {
        line1: string;
        line2?: string;
        city: string;
        state: string;
        postal_code: string;
        country: string;
      };
    }[];
    bankDestinations?: { ref: string; label: string }[];
    cards?: { memberId: string; cardRef: string; lastFour: string }[];
  };
  gateway?: {
    provider: 'square' | 'paypal_express' | 'authorize_net' | 'stripe';
    credentialRef: string;
    merchantRef: string;
  };
};
const filename = process.argv[2],
  connectionString = process.env.FSM_BOOTSTRAP_DATABASE_URL;
if (!filename || !connectionString)
  throw Error('Supply an approved enrollment JSON file and FSM_BOOTSTRAP_DATABASE_URL.');
const cfg = JSON.parse(await readFile(filename, 'utf8')) as Enrollment;
const safe = (v: unknown) => typeof v === 'string' && v.trim().length >= 1 && v.length <= 255;
if (
  ![cfg.tenantId, cfg.agreementRef, cfg.partner, cfg.externalAccount, cfg.effectiveAt].every(safe) ||
  !['wisetack', 'fundbox', 'capital', 'treasury', 'alternative'].includes(cfg.product)
)
  throw Error('Missing partner enrollment fields.');
if (
  !['simulator', 'production'].includes(cfg.mode) ||
  (cfg.mode === 'simulator' && process.env.NODE_ENV === 'production')
)
  throw Error('Select a supported environment.');
if (cfg.mode === 'production' && !/^env:FSM_MONEY_[A-Z0-9_]+$/.test(cfg.credentialRef))
  throw Error('Use a financial partner vault reference.');
const p = new Pool({ connectionString }),
  db = await p.connect();
try {
  await db.query('BEGIN');
  await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [cfg.tenantId]);
  const business = (
    await db.query('SELECT country,currency FROM tenants WHERE id=$1 FOR UPDATE', [cfg.tenantId])
  ).rows[0];
  if (!business) throw Error('Business unavailable.');
  if (
    ['treasury', 'wisetack'].includes(cfg.product) &&
    (business.country !== 'US' || business.currency !== 'USD')
  )
    throw Error('This financial program requires a US business.');
  const a = (
    await db.query(
      `INSERT INTO financial_service_agreements(tenant_id,product,mode,partner,external_account,credential_ref,agreement_ref,effective_at,expires_at,processor_active_since)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id,product) DO UPDATE SET credential_ref=EXCLUDED.credential_ref,agreement_ref=EXCLUDED.agreement_ref,effective_at=EXCLUDED.effective_at,expires_at=EXCLUDED.expires_at,processor_active_since=EXCLUDED.processor_active_since WHERE financial_service_agreements.mode=EXCLUDED.mode AND financial_service_agreements.external_account=EXCLUDED.external_account AND financial_service_agreements.partner=EXCLUDED.partner RETURNING id`,
      [
        cfg.tenantId,
        cfg.product,
        cfg.mode,
        cfg.partner,
        cfg.externalAccount,
        cfg.credentialRef,
        cfg.agreementRef,
        cfg.effectiveAt,
        cfg.expiresAt ?? null,
        cfg.processorActiveSince ?? null,
      ]
    )
  ).rows[0];
  if (!a) throw Error('A different partner agreement exists. Reconcile historical records before changing it.');
  if (cfg.treasury) {
    const x = cfg.treasury;
    if (cfg.product !== 'treasury' || ![x.participantRef, x.financialAccountRef, x.label].every(safe))
      throw Error('Existing participant and financial account references are required.');
    const existing = (
      await db.query(
        'SELECT id FROM treasury_accounts WHERE tenant_id=$1 AND provider_ref=$2 AND participant_ref=$3',
        [cfg.tenantId, x.financialAccountRef, x.participantRef]
      )
    ).rows[0];
    let account = existing?.id;
    if (!account) {
      const chart = (
        await db.query(
          "INSERT INTO chart_accounts(tenant_id,code,name,kind,cash_flow_category) VALUES($1,$2,$3,'asset','cash') RETURNING id",
          [cfg.tenantId, 'TRE' + randomUUID().slice(0, 12), x.label]
        )
      ).rows[0];
      account = (
        await db.query(
          "INSERT INTO treasury_accounts(tenant_id,provider_ref,participant_ref,ledger_account_id,country,currency,status) VALUES($1,$2,$3,$4,'US','USD','active') RETURNING id",
          [cfg.tenantId, x.financialAccountRef, x.participantRef, chart.id]
        )
      ).rows[0].id;
    }
    for (const dest of x.bankDestinations ?? []) {
      if (!safe(dest.ref) || !safe(dest.label)) throw Error('Invalid verified destination.');
      await db.query(
        'INSERT INTO treasury_destinations(tenant_id,treasury_id,provider_ref,display_name,verified_at) VALUES($1,$2,$3,$4,now()) ON CONFLICT(tenant_id,treasury_id,provider_ref) DO UPDATE SET display_name=EXCLUDED.display_name',
        [cfg.tenantId, account, dest.ref, dest.label]
      );
    }
    for (const holder of x.cardholders ?? []) {
      const ca = holder.shippingAddress;
      if (
        !safe(holder.ref) ||
        !safe(holder.shippingName) ||
        !ca ||
        ca.country !== 'US' ||
        ![ca.line1, ca.city, ca.state, ca.postal_code].every(safe) ||
        !Number.isFinite(Date.parse(holder.consentedAt))
      )
        throw Error('Verified cardholder consent and a US shipping address are required.');
      await db.query(
        'INSERT INTO treasury_cardholders(tenant_id,treasury_id,member_id,provider_ref,consented_at,shipping_name,shipping_address) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(tenant_id,treasury_id,member_id) DO UPDATE SET consented_at=EXCLUDED.consented_at,shipping_name=EXCLUDED.shipping_name,shipping_address=EXCLUDED.shipping_address WHERE treasury_cardholders.provider_ref=EXCLUDED.provider_ref',
        [
          cfg.tenantId,
          account,
          holder.memberId,
          holder.ref,
          holder.consentedAt,
          holder.shippingName,
          JSON.stringify(ca),
        ]
      );
    }
    for (const card of x.cards ?? []) {
      if (!safe(card.cardRef) || !/^\d{4}$/.test(card.lastFour)) throw Error('Invalid issued card reference.');
      const z = await db.query(
        "INSERT INTO spend_cards(tenant_id,treasury_id,holder_id,provider_ref,last_four,daily_limit_minor,monthly_limit_minor,atm_limit_minor) SELECT $1,$2,id,$4,$5,1000000,5000000,0 FROM members WHERE tenant_id=$1 AND id=$3 AND state='active' ON CONFLICT(tenant_id,provider_ref) DO UPDATE SET last_four=EXCLUDED.last_four WHERE (spend_cards.treasury_id,spend_cards.holder_id)=(EXCLUDED.treasury_id,EXCLUDED.holder_id) RETURNING id",
        [cfg.tenantId, account, card.memberId, card.cardRef, card.lastFour]
      );
      if (!z.rowCount) throw Error('Active employee or matching cardholder required.');
    }
  }
  if (cfg.gateway) {
    const g = cfg.gateway;
    if (
      cfg.product !== 'alternative' ||
      g.merchantRef !== cfg.externalAccount ||
      !['square', 'stripe', 'paypal_express', 'authorize_net'].includes(g.provider) ||
      !safe(g.credentialRef)
    )
      throw Error('Gateway enrollment mismatch.');
    await db.query(
      `INSERT INTO payment_gateways(tenant_id,provider,merchant_ref,credential_ref,country,enabled)
 SELECT $1,$2,$3,$4,$5,false WHERE NOT EXISTS(SELECT FROM payment_gateways WHERE tenant_id=$1 AND provider=$2 AND merchant_ref=$3)`,
      [cfg.tenantId, g.provider, g.merchantRef, g.credentialRef, business.country]
    );
  }
  await db.query('COMMIT');
  console.log('Verified financial service enrollment ' + a.id);
} catch (e) {
  await db.query('ROLLBACK');
  throw e;
} finally {
  db.release();
  await p.end();
}
