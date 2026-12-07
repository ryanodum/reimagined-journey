import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  SimulatedWallet,
  walletRail,
  WalletRailError,
  type Merchant,
  type WalletRail,
  type SimulationChoice
} from '../../connectors/src/wallet.ts';
import { HubError, withWalletSession } from './client-hub.ts';

type Customer = { tenantId: string; clientId: string; contactId: string };
type Setup = {
  id: string;
  client_id: string;
  contact_id: string;
  customer_ref: string;
  session_ref: string;
  checkout_url: string | null;
  expired: boolean;
  method_id: string | null;
};
const conflict = (s: string) => new HubError('CONFLICT', s);
function id(value: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))
    throw new HubError('INVALID_INPUT', 'A valid operation ID is required.');
  return value.toLowerCase();
}
export async function walletGateway(db: PoolClient, tenant: string, key: string, active = true): Promise<Merchant> {
  const row = (
    await db.query<Merchant>(
      `SELECT tenant_id AS "tenantId",id,provider,country,credential_ref AS "credentialRef",merchant_ref AS "merchantRef"
    FROM payment_gateways WHERE tenant_id=$1 AND id=$2 AND (NOT $3::boolean OR enabled)`,
      [tenant, key, active]
    )
  ).rows[0];
  if (!row) throw conflict('The payment connection has changed.');
  return row;
}
async function lockClient(db: PoolClient, c: Customer) {
  const row = await db.query(
    'SELECT id FROM clients WHERE tenant_id=$1 AND id=$2 AND merged_into IS NULL FOR UPDATE',
    [c.tenantId, c.clientId]
  );
  if (!row.rowCount) throw new HubError('NOT_FOUND', 'Customer unavailable.');
}
function origin(mode: 'production' | 'simulator') {
  const value = process.env.FSM_PORTAL_ORIGIN ?? (mode === 'simulator' ? 'http://127.0.0.1:3102' : '');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HubError('CONFLICT', 'The payment return address is unavailable.');
  }
  if (
    (mode === 'production' && url.protocol !== 'https:') ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw conflict('The payment return address is unavailable.');
  return url.origin;
}
function unavailable(error: unknown): never {
  if (error instanceof WalletRailError) throw conflict(error.message);
  throw error;
}
async function existingSetup(
  db: PoolClient,
  c: Customer,
  merchantId: string,
  setupId: string
): Promise<Setup> {
  const row = (
    await db.query<Setup>(
      `SELECT id,client_id,contact_id,customer_ref,session_ref,checkout_url,expires_at<=clock_timestamp() AS expired,method_id FROM wallet_setups
    WHERE tenant_id=$1 AND id=$2 AND client_id=$3 AND contact_id=$4 AND gateway_id=$5`,
      [c.tenantId, id(setupId), c.clientId, c.contactId, merchantId]
    )
  ).rows[0];
  if (!row) throw new HubError('NOT_FOUND', 'Card setup unavailable.');
  if (!row.method_id && row.expired) throw conflict('Card setup expired. Start again.');
  return row;
}

// Each method must have completed setup for this particular Hub contact.
export function contactPaymentMethod(contact: '$4' | '$5') {
  return `((p.type='card' AND EXISTS(SELECT FROM wallet_setups s
    WHERE (s.tenant_id,s.client_id,s.method_id,s.contact_id)=(p.tenant_id,p.client_id,p.id,${contact})))
    OR (p.type='us_bank_account' AND EXISTS(SELECT FROM customer_bank_setups s
    WHERE (s.tenant_id,s.client_id,s.method_id,s.contact_id)=(p.tenant_id,p.client_id,p.id,${contact}) AND s.state='verified'
      AND EXISTS(SELECT FROM bank_authorizations b WHERE (b.tenant_id,b.client_id,b.method_id)=(p.tenant_id,p.client_id,p.id)
        AND b.verification_state='verified' AND b.mandate_ref=p.mandate_ref))))`;
}

// A successful setup binds the card to its portal contact. Legacy staff-vaulted cards have no setup.
function visibleCard(contactParameter: '$4' | '$5' | '$6') {
  return `(EXISTS (SELECT FROM wallet_setups s WHERE s.tenant_id=p.tenant_id AND s.method_id=p.id AND s.contact_id=${contactParameter})
    OR NOT EXISTS (SELECT FROM wallet_setups s WHERE s.tenant_id=p.tenant_id AND s.method_id=p.id))`;
}
export function listHubWallet(pool: Pool, token: string) {
  return withWalletSession(pool, token, false, async (db, c, gid) => {
    const merchant = await walletGateway(db, c.tenantId, gid);
    const methods = await db.query(
      `SELECT p.id,p.brand,p.last_four AS "lastFour",p.expiry_month AS "expiryMonth",p.expiry_year AS "expiryYear",
      COALESCE(w.default_method_id=p.id,false) AS "isDefault",
      (SELECT count(*)::int FROM service_memberships m WHERE m.tenant_id=p.tenant_id AND m.payment_method_id=p.id AND m.auto_charge AND m.state IN ('active','paused','past_due')) +
      (SELECT count(*)::int FROM autopay_instructions a WHERE a.tenant_id=p.tenant_id AND a.payment_method_id=p.id AND a.state='active') AS "autopayCount"
      FROM payment_methods p LEFT JOIN wallet_customers w ON(w.tenant_id,w.client_id,w.gateway_id)=(p.tenant_id,p.client_id,p.gateway_id)
      WHERE p.tenant_id=$1 AND p.client_id=$2 AND p.gateway_id=$3 AND p.type='card' AND p.disabled_at IS NULL
      AND ${visibleCard('$4')} ORDER BY "isDefault" DESC,p.consented_at,p.id`,
      [c.tenantId, c.clientId, gid, c.contactId]
    );
    return { mode: walletRail(db, merchant).mode, methods: methods.rows };
  });
}
// Older charge workflows may already have vaulted card tokens. Resolve their processor customer
// through the tenant-bound gateway before provisioning another customer or modifying a legacy card.
export async function ensureWalletCustomer(db: PoolClient, c: Customer, gid: string, rail: WalletRail) {
  const keys = [c.tenantId, c.clientId, gid];
  const known = (
    await db.query<{ customer_ref: string }>(
      'SELECT customer_ref FROM wallet_customers WHERE tenant_id=$1 AND client_id=$2 AND gateway_id=$3',
      keys
    )
  ).rows[0];
  if (known) return known.customer_ref;
  const previous = (
    await db.query<{ id: string; provider_token: string }>(
      `SELECT id,provider_token FROM payment_methods
    WHERE tenant_id=$1 AND client_id=$2 AND gateway_id=$3 AND type='card' AND disabled_at IS NULL ORDER BY consented_at,id LIMIT 1`,
      keys
    )
  ).rows[0];
  try {
    const ref = previous
      ? await rail.customerForCard(previous.provider_token)
      : await rail.createCustomer(c.clientId);
    if (!ref) throw conflict('The saved card could not be verified with the payment provider.');
    await db.query(
      'INSERT INTO wallet_customers(tenant_id,client_id,gateway_id,customer_ref,default_method_id) VALUES($1,$2,$3,$4,$5)',
      [...keys, ref, previous?.id ?? null]
    );
    return ref;
  } catch (error) {
    unavailable(error);
  }
}
export function startHubWalletSetup(
  pool: Pool,
  token: string,
  input: { commandId: string; consent: boolean }
) {
  return withWalletSession(pool, token, true, async (db, c, gid) => {
    if (input.consent !== true)
      throw new HubError('INVALID_INPUT', 'Confirm that the business may save this card.');
    const setupId = id(input.commandId);
    await lockClient(db, c);
    const merchant = await walletGateway(db, c.tenantId, gid),
      rail = walletRail(db, merchant);
    const prior = await db.query('SELECT 1 FROM wallet_setups WHERE tenant_id=$1 AND id=$2', [
      c.tenantId,
      setupId
    ]);
    if (prior.rowCount) {
      const s = await existingSetup(db, c, gid, setupId);
      return { setupId, mode: rail.mode, checkoutUrl: s.checkout_url };
    }
    try {
      const customer = await ensureWalletCustomer(db, c, gid, rail);
      const s = await rail.createSetup(setupId, customer, origin(rail.mode));
      await db.query(
        `INSERT INTO wallet_setups(tenant_id,id,client_id,gateway_id,contact_id,customer_ref,session_ref,checkout_url,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          c.tenantId,
          setupId,
          c.clientId,
          gid,
          c.contactId,
          customer,
          s.sessionRef,
          s.checkoutUrl,
          s.expiresAt
        ]
      );
      return { setupId, mode: rail.mode, checkoutUrl: s.checkoutUrl };
    } catch (error) {
      unavailable(error);
    }
  });
}
export function simulateHubWalletSetup(
  pool: Pool,
  token: string,
  input: { setupId: string; outcome: SimulationChoice }
) {
  return withWalletSession(pool, token, true, async (db, c, gid) => {
    const rail = walletRail(db, await walletGateway(db, c.tenantId, gid));
    if (!(rail instanceof SimulatedWallet))
      throw new HubError('NOT_FOUND', 'Payment simulation is unavailable.');
    if (!['visa', 'mastercard', 'decline', 'cancel'].includes(input.outcome))
      throw new HubError('INVALID_INPUT', 'Unknown simulation outcome.');
    const s = await existingSetup(db, c, gid, input.setupId);
    try {
      return await rail.simulate(s.id, s.customer_ref, input.outcome);
    } catch (error) {
      unavailable(error);
    }
  });
}
export function completeHubWalletSetup(pool: Pool, token: string, input: { setupId: string }) {
  return withWalletSession(pool, token, true, async (db, c, gid) => {
    await lockClient(db, c);
    const s = await existingSetup(db, c, gid, input.setupId);
    if (s.method_id) return { methodId: s.method_id };
    const rail = walletRail(db, await walletGateway(db, c.tenantId, gid));
    try {
      const verified = await rail.verifiedCard(s.id, s.customer_ref, s.session_ref);
      const method = randomUUID();
      const saved =
        (
          await db.query<{ id: string }>(
            `INSERT INTO payment_methods(tenant_id,id,client_id,gateway_id,type,provider_token,
         last_four,brand,expiry_month,expiry_year,mandate_ref,consented_at)
         SELECT $1,$2,$3,$4,'card',$5,$6,$7,$8,$9,$10,consented_at FROM wallet_setups WHERE tenant_id=$1 AND id=$11
         ON CONFLICT(tenant_id,gateway_id,provider_token) DO NOTHING RETURNING id`,
            [
              c.tenantId,
              method,
              c.clientId,
              gid,
              verified.token,
              verified.lastFour,
              verified.brand,
              verified.expiryMonth,
              verified.expiryYear,
              verified.mandateRef,
              s.id
            ]
          )
        ).rows[0] ??
        (
          await db.query<{ id: string }>(
            `SELECT id FROM payment_methods p WHERE tenant_id=$1 AND client_id=$2 AND gateway_id=$3 AND provider_token=$4 AND disabled_at IS NULL AND ${visibleCard('$5')}`,
            [c.tenantId, c.clientId, gid, verified.token, c.contactId]
          )
        ).rows[0];
      if (!saved) throw conflict('This payment method can no longer be saved.');
      await db.query(
        'UPDATE wallet_customers SET default_method_id=COALESCE(default_method_id,$4::uuid) WHERE tenant_id=$1 AND client_id=$2 AND gateway_id=$3',
        [c.tenantId, c.clientId, gid, saved.id]
      );
      await db.query('UPDATE wallet_setups SET method_id=$3 WHERE tenant_id=$1 AND id=$2', [
        c.tenantId,
        s.id,
        saved.id
      ]);
      return { methodId: saved.id };
    } catch (error) {
      unavailable(error);
    }
  });
}

async function replayChange(
  db: PoolClient,
  c: Customer,
  methodId: string,
  commandId: string,
  operation: 'set_default' | 'remove',
  replace: boolean,
  source?: string
) {
  const entry = (
    await db.query(
      'SELECT method_id,contact_id,client_id,operation,replace_autopay,source_method_id FROM wallet_changes WHERE tenant_id=$1 AND id=$2',
      [c.tenantId, id(commandId)]
    )
  ).rows[0];
  if (!entry) return false;
  if (
    entry.method_id !== methodId ||
    entry.client_id !== c.clientId ||
    entry.contact_id !== c.contactId ||
    entry.operation !== operation ||
    entry.source_method_id !== (source ?? null) ||
    entry.replace_autopay !== replace
  )
    throw conflict('This change ID was already used.');
  return true;
}
async function activeMethod(db: PoolClient, c: Customer, gid: string, method: string, requireContact = false) {
  const card = (
    await db.query<{ id: string; provider_token: string; mandate_ref: string | null; from_wallet: boolean }>(
      `SELECT p.id,p.provider_token,p.mandate_ref,
    EXISTS(SELECT FROM wallet_setups s WHERE s.tenant_id=p.tenant_id AND s.method_id=p.id) AS from_wallet
    FROM payment_methods p WHERE p.tenant_id=$1 AND p.client_id=$2 AND p.gateway_id=$3 AND p.id=$4
      AND p.type='card' AND p.disabled_at IS NULL AND ${requireContact ? contactPaymentMethod('$5') : visibleCard('$5')} FOR UPDATE OF p`,
      [c.tenantId, c.clientId, gid, method, c.contactId]
    )
  ).rows[0];
  if (!card) throw new HubError('NOT_FOUND', 'Card unavailable.');
  const rail = walletRail(db, await walletGateway(db, c.tenantId, gid));
  let customer = await ensureWalletCustomer(db, c, gid, rail);
  if (!card.from_wallet) {
    try {
      const owner = await rail.customerForCard(card.provider_token);
      if (!owner) throw conflict('The saved card could not be verified with the payment provider.');
      customer = owner;
    } catch (error) {
      unavailable(error);
    }
  }
  const defaultId = (
    await db.query<{ default_method_id: string | null }>(
      'SELECT default_method_id FROM wallet_customers WHERE tenant_id=$1 AND client_id=$2 AND gateway_id=$3',
      [c.tenantId, c.clientId, gid]
    )
  ).rows[0].default_method_id;
  return { ...card, customer_ref: customer, default_method_id: defaultId };
}
export function setHubWalletDefault(
  pool: Pool,
  token: string,
  input: { methodId: string; commandId: string; replaceAutopay: boolean; sourceMethodId?: string }
) {
  return withWalletSession(pool, token, true, async (db, c, gid) => {
    const method = id(input.methodId);
    await lockClient(db, c);
    if (typeof input.replaceAutopay !== 'boolean')
      throw new HubError('INVALID_INPUT', 'Choose whether to update automatic payments.');
    const source = input.replaceAutopay ? id(input.sourceMethodId ?? '') : undefined;
    if (await replayChange(db, c, method, input.commandId, 'set_default', input.replaceAutopay, source))
      return { methodId: method };
    const card = await activeMethod(db, c, gid, method, input.replaceAutopay);
    if (input.replaceAutopay) {
      if (!card.mandate_ref) throw conflict('This card lacks authorization for automatic payments.');
      await activeMethod(db, c, gid, source!, true);
      await db.query(
        `UPDATE autopay_instructions a SET payment_method_id=$4,consent_ref=$5
        FROM payment_methods p WHERE (p.tenant_id,p.id,p.client_id)=(a.tenant_id,a.payment_method_id,a.client_id)
          AND a.tenant_id=$1 AND a.client_id=$2 AND p.gateway_id=$3 AND p.type='card' AND a.state='active' AND p.id=$6`,
        [c.tenantId, c.clientId, gid, method, 'wallet:' + id(input.commandId),source]
      );
      await db.query(`UPDATE service_memberships SET payment_method_id=$4,updated_at=now()
        WHERE tenant_id=$1 AND client_id=$2 AND payment_method_id=$3 AND auto_charge AND state IN ('active','paused','past_due')`,
        [c.tenantId,c.clientId,source,method]);
    }
    await db.query(
      'UPDATE wallet_customers SET default_method_id=$4 WHERE tenant_id=$1 AND client_id=$2 AND gateway_id=$3',
      [c.tenantId, c.clientId, gid, method]
    );
    await db.query(
      `INSERT INTO wallet_changes(tenant_id,id,client_id,contact_id,method_id,operation,replace_autopay,source_method_id)
      VALUES($1,$2,$3,$4,$5,'set_default',$6,$7)`,
      [c.tenantId, input.commandId, c.clientId, c.contactId, method, input.replaceAutopay,source]
    );
    return { methodId: method };
  });
}
export function removeHubWalletMethod(
  pool: Pool,
  token: string,
  input: { methodId: string; commandId: string }
) {
  return withWalletSession(pool, token, true, async (db, c, gid) => {
    const method = id(input.methodId);
    await lockClient(db, c);
    if (await replayChange(db, c, method, input.commandId, 'remove', false)) return { removed: true };
    const card = await activeMethod(db, c, gid, method);
    const used = await db.query(
      "SELECT FROM autopay_instructions WHERE tenant_id=$1 AND client_id=$2 AND payment_method_id=$3 AND state='active' UNION ALL SELECT FROM service_memberships WHERE tenant_id=$1 AND client_id=$2 AND payment_method_id=$3 AND auto_charge AND state IN ('active','paused','past_due')",
      [c.tenantId, c.clientId, method]
    );
    if (used.rowCount)
      throw conflict('Choose a replacement card for automatic payments before removing this one.');
    if (card.default_method_id === method)
      await db.query(
        `UPDATE wallet_customers SET default_method_id=(SELECT id FROM payment_methods p WHERE tenant_id=$1
      AND client_id=$2 AND gateway_id=$3 AND type='card' AND disabled_at IS NULL AND id<>$4 AND ${visibleCard('$5')} ORDER BY consented_at,id LIMIT 1)
      WHERE tenant_id=$1 AND client_id=$2 AND gateway_id=$3`,
        [c.tenantId, c.clientId, gid, method,c.contactId]
      );
    await db.query('UPDATE payment_methods SET disabled_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2', [
      c.tenantId,
      method
    ]);
    await db.query(
      'INSERT INTO wallet_detachments(tenant_id,id,gateway_id,provider_token,customer_ref) VALUES($1,$2,$3,$4,$5)',
      [c.tenantId, method, gid, card.provider_token, card.customer_ref]
    );
    await db.query(
      `INSERT INTO wallet_changes(tenant_id,id,client_id,contact_id,method_id,operation) VALUES($1,$2,$3,$4,$5,'remove')`,
      [c.tenantId, input.commandId, c.clientId, c.contactId, method]
    );
    return { removed: true };
  });
}

/** Process one durable provider detachment per tenant. SKIP LOCKED permits parallel workers.
 * A crash after remote success retries against the same token and provider idempotency key. */
export async function drainWalletDetachment(pool: Pool, tenant: string): Promise<boolean> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const task = (
      await db.query<{ id: string; gateway_id: string; provider_token: string; customer_ref: string }>(
        `SELECT id,gateway_id,provider_token,customer_ref
      FROM wallet_detachments WHERE tenant_id=$1 AND detached_at IS NULL AND due_at<=clock_timestamp()
      ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [tenant]
      )
    ).rows[0];
    if (task) {
      const rail = walletRail(db, await walletGateway(db, tenant, task.gateway_id, false));
      try {
        await rail.detach(task.provider_token, task.customer_ref, task.id);
        await db.query(
          'UPDATE wallet_detachments SET detached_at=clock_timestamp(),attempts=attempts+1 WHERE tenant_id=$1 AND id=$2',
          [tenant, task.id]
        );
      } catch (error) {
        if (!(error instanceof WalletRailError)) throw error;
        await db.query(
          `UPDATE wallet_detachments SET attempts=attempts+1,
          due_at=clock_timestamp()+make_interval(secs=>LEAST(3600,5*power(2,LEAST(attempts,10))::int)) WHERE tenant_id=$1 AND id=$2`,
          [tenant, task.id]
        );
      }
    }
    await db.query('COMMIT');
    return !!task;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    db.release(discard);
  }
}
