import type { Pool, PoolClient } from 'pg';
import { HubError, withWalletSession, verifyBankAccess } from './client-hub.ts';
import { ensureWalletCustomer, walletGateway } from './wallet.ts';
import { walletRail, type Merchant } from '../../connectors/src/wallet.ts';
import {
  customerBankRail,
  LocalCustomerBank,
  BankRailError,
  validAmounts,
  type BankVerification,
  type BankContext,
  type BankDetails,
  type BankEntry,
  type DebitAcceptance,
  type CustomerBankRail
} from '../../connectors/src/customer-bank.ts';
import { scanCheck } from './check-scan.ts';
const invalid = (msg: string): never => {
  throw new HubError('INVALID_INPUT', msg);
};
const unavailable = (): never => {
  throw new HubError('NOT_FOUND', 'Bank authorization unavailable.');
};
type Customer = { tenantId: string; clientId: string; contactId: string };
type Row = {
  id: string;
  client_id: string;
  contact_id: string;
  entry_mode: BankEntry;
  customer_ref: string;
  public_link_token: string | null;
  setup_ref: string | null;
  state: string;
  method_id: string | null;
  last_four: string | null;
  scan_reviewed_at: Date | null;
  expired: boolean;
  verification_ref: string | null;
};
const makeContext = (r: Row, g: Merchant): BankContext => ({
  tenant: g.tenantId,
  client: r.client_id,
  setup: r.id,
  customer: r.customer_ref,
  merchant: g
});
export async function safeBank<T>(f: () => Promise<T>) {
  try {
    return await f();
  } catch (e) {
    if (e instanceof BankRailError) throw new HubError('CONFLICT', e.message);
    throw e;
  }
}
async function row(db: PoolClient, c: Customer, g: string, id: string) {
  const result = (
    await db.query<Row>(
      'SELECT *,expires_at<=now() expired FROM customer_bank_setups WHERE tenant_id=$1 AND id=$2 AND client_id=$3 AND contact_id=$4 AND gateway_id=$5 FOR UPDATE',
      [c.tenantId, id, c.clientId, c.contactId, g]
    )
  ).rows[0];
  if (!result) return unavailable();
  return result;
}
const status = (r: Row, rail: CustomerBankRail) => ({
  id: r.id,
  entry: r.entry_mode,
  state: r.state,
  lastFour: r.last_four,
  methodId: r.method_id,
  mode: rail.mode,
  linkToken: r.state === 'input' ? r.public_link_token : null
});
async function persist(db: PoolClient, c: Customer, g: Merchant, r: Row, v: BankVerification) {
  if (r.setup_ref && r.setup_ref !== v.ref)
    throw new HubError('CONFLICT', 'Bank verification references differ.');
  let auth = r.verification_ref;
  if (!auth)
    auth = (
      await db.query(
        'INSERT INTO bank_authorizations(tenant_id,client_id,entry_mode,mandate_ref,verification_state,authorized_at) VALUES($1,$2,$3,$4,$5,now()) RETURNING id',
        [c.tenantId, c.clientId, r.entry_mode, v.mandate ?? v.ref, v.state]
      )
    ).rows[0].id;
  let method: string | null = null;
  if (v.state === 'verified') {
    if (!v.method || !v.mandate || !/^\d{4}$/.test(v.lastFour)) return unavailable();
    const stored = (
      await db.query(
        'SELECT id,client_id,disabled_at FROM payment_methods WHERE tenant_id=$1 AND gateway_id=$2 AND provider_token=$3',
        [c.tenantId, g.id, v.method]
      )
    ).rows[0];
    if (stored && (stored.client_id !== c.clientId || stored.disabled_at)) return unavailable();
    method =
      stored?.id ??
      (
        await db.query(
          "INSERT INTO payment_methods(tenant_id,client_id,gateway_id,type,provider_token,last_four,brand,mandate_ref,consented_at) VALUES($1,$2,$3,'us_bank_account',$4,$5,'US bank account',$6,now()) RETURNING id",
          [c.tenantId, c.clientId, g.id, v.method, v.lastFour, v.mandate]
        )
      ).rows[0].id;
  }
  await db.query(
    'UPDATE bank_authorizations SET verification_state=$3,method_id=$4,mandate_ref=$5 WHERE tenant_id=$1 AND id=$2',
    [c.tenantId, auth, v.state, method, v.mandate ?? v.ref]
  );
  await db.query(
    'UPDATE customer_bank_setups SET setup_ref=$3,state=$4,method_id=$5,verification_ref=$6,last_four=$7,consented_at=coalesce(consented_at,now()),public_link_token=NULL WHERE tenant_id=$1 AND id=$2',
    [c.tenantId, r.id, v.ref, v.state, method, auth, v.lastFour || null]
  );
}
export function bankOverview(pool: Pool, token: string) {
  return withWalletSession(pool, token, false, async (db, c, gid) => {
    const g = await walletGateway(db, c.tenantId, gid);
    let ach = true,
      scan = true;
    try {
      await verifyBankAccess(db, c, 'FIN-057', gid);
    } catch (e) {
      if (!(e instanceof HubError) || e.code !== 'FORBIDDEN') throw e;
      ach = false;
    }
    if (ach) {
      try {
        await verifyBankAccess(db, c, 'FIN-058', gid);
      } catch (e) {
        if (!(e instanceof HubError) || e.code !== 'FORBIDDEN') throw e;
        scan = false;
      }
    } else scan = false;
    return {
      available: ach,
      canScan: scan,
      mode: ach ? customerBankRail(db, g).mode : null,
      setups: (
        await db.query(
          "SELECT s.id,s.entry_mode entry,s.state,s.last_four AS \"lastFour\",s.method_id AS \"methodId\" FROM customer_bank_setups s WHERE s.tenant_id=$1 AND s.client_id=$2 AND s.contact_id=$3 AND s.gateway_id=$4 AND ((s.state='pending' AND $5 AND s.expires_at>now() AND (s.entry_mode<>'check_scan' OR $6)) OR s.state='verified') ORDER BY s.created_at DESC",
          [c.tenantId, c.clientId, c.contactId, gid, ach, scan]
        )
      ).rows
    };
  });
}
export function beginBank(pool: Pool, token: string, input: { commandId: string; entry: BankEntry }) {
  return withWalletSession(pool, token, true, async (db, c, gid) => {
    if (!['manual', 'plaid', 'check_scan'].includes(input.entry))
      return invalid('Choose a bank verification method.');
    await verifyBankAccess(db, c, input.entry === 'check_scan' ? 'FIN-058' : 'FIN-057', gid);
    await db.query('SELECT id FROM clients WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
      c.tenantId,
      c.clientId
    ]);
    const g = await walletGateway(db, c.tenantId, gid),
      rail = customerBankRail(db, g);
    const previous = (
      await db.query('SELECT 1 FROM customer_bank_setups WHERE tenant_id=$1 AND id=$2', [
        c.tenantId,
        input.commandId
      ])
    ).rowCount;
    if (!previous) {
      const customer = await ensureWalletCustomer(db, c, gid, walletRail(db, g));
      await db.query(
        'INSERT INTO customer_bank_setups(tenant_id,id,client_id,contact_id,gateway_id,entry_mode,customer_ref) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [c.tenantId, input.commandId, c.clientId, c.contactId, gid, input.entry, customer]
      );
    }
    const s = await row(db, c, gid, input.commandId);
    if (s.entry_mode !== input.entry || s.expired)
      throw new HubError('CONFLICT', 'Start a new bank authorization.');
    if (s.entry_mode === 'plaid' && s.state === 'input' && !s.public_link_token) {
      const link = await safeBank(() => rail.link(makeContext(s, g)));
      await db.query('UPDATE customer_bank_setups SET public_link_token=$3 WHERE tenant_id=$1 AND id=$2', [
        c.tenantId,
        s.id,
        link
      ]);
      s.public_link_token = link;
    }
    return status(s, rail);
  });
}
async function withBank<T>(
  pool: Pool,
  token: string,
  setup: string,
  fn: (db: PoolClient, c: Customer, g: Merchant, r: Row, rail: CustomerBankRail) => Promise<T>,
  revoke = false
) {
  return withWalletSession(pool, token, true, async (db, c, gid) => {
    const r = await row(db, c, gid, setup);
    if (!revoke) await verifyBankAccess(db, c, r.entry_mode === 'check_scan' ? 'FIN-058' : 'FIN-057', gid);
    if (r.expired && r.state !== 'verified')
      throw new HubError('CONFLICT', 'The bank verification has expired.');
    const g = await walletGateway(db, c.tenantId, gid);
    return safeBank(() => fn(db, c, g, r, customerBankRail(db, g)));
  });
}
export function canScanCheck(pool: Pool, token: string, setup: string) {
  return withBank(pool, token, setup, async (_db, _c, _g, r) => {
    if (r.entry_mode !== 'check_scan' || r.state !== 'input') return unavailable();
    return true;
  });
}
export function reviewCheck(pool: Pool, token: string, setup: string, photo: Buffer) {
  return withBank(pool, token, setup, async (db, c, _g, r) => {
    if (r.entry_mode !== 'check_scan' || r.state !== 'input') return unavailable();
    const details = await scanCheck(photo);
    await db.query('UPDATE customer_bank_setups SET scan_reviewed_at=now() WHERE tenant_id=$1 AND id=$2', [
      c.tenantId,
      setup
    ]);
    return details;
  });
}
export function simulatePlaid(
  pool: Pool,
  token: string,
  setup: string,
  choice: 'checking' | 'savings' | 'cancel'
) {
  return withBank(pool, token, setup, async (_db, _c, g, r, rail) => {
    if (r.entry_mode !== 'plaid' || r.state !== 'input' || !(rail instanceof LocalCustomerBank))
      return unavailable();
    return rail.present(makeContext(r, g), choice);
  });
}
export interface BankConfirm {
  consent: boolean;
  holder: string;
  holderType: BankDetails['holderType'];
  details?: { routing: string; account: string; kind: BankDetails['kind'] };
  publicToken?: string;
  accountId?: string;
}
export function authorizeBank(pool: Pool, token: string, setup: string, i: BankConfirm, a: DebitAcceptance) {
  return withBank(pool, token, setup, async (db, c, g, r, rail) => {
    if (i.consent !== true)
      return invalid('The account holder must authorize electronic debit and future use.');
    if (r.state !== 'input') return status(r, rail);
    if (r.entry_mode === 'check_scan' && !r.scan_reviewed_at)
      return invalid('Review a photographed check before authorizing this account.');
    const context = makeContext(r, g);
    let details: BankDetails;
    if (r.entry_mode === 'plaid') {
      if (!i.publicToken || !i.accountId || !r.public_link_token || i.details)
        return invalid('Complete the bank login first.');
      details = await rail.fromPlaid(
        context,
        r.public_link_token,
        i.publicToken,
        i.accountId,
        i.holder,
        i.holderType
      );
    } else {
      if (!i.details || i.publicToken || i.accountId) return invalid('Enter and review the bank details.');
      details = { ...i.details, holder: i.holder, holderType: i.holderType };
    }
    const result = await rail.create(context, r.entry_mode, details, a);
    await persist(db, c, g, r, result);
    return status(await row(db, c, g.id, r.id), rail);
  });
}
export function verifyBank(pool: Pool, token: string, setup: string, amounts?: number[] | string) {
  return withBank(pool, token, setup, async (db, c, g, r, rail) => {
    if (r.state !== 'pending' || !r.setup_ref) return status(r, rail);
    if (amounts && (typeof amounts === 'string' ? !/^SM[A-Z0-9]{4}$/.test(amounts) : !validAmounts(amounts)))
      return invalid('Enter the two deposited amounts in cents.');
    const result = amounts
      ? await rail.verify(makeContext(r, g), r.setup_ref, amounts as [number, number] | string)
      : await rail.read(makeContext(r, g), r.setup_ref);
    await persist(db, c, g, r, result);
    return status(await row(db, c, g.id, r.id), rail);
  });
}
export function revokeBank(pool: Pool, token: string, setup: string) {
  return withBank(
    pool,
    token,
    setup,
    async (db, c, g, r, rail) => {
      if (r.state === 'revoked') return status(r, rail);
      if (r.state !== 'verified' || !r.method_id) return invalid('This bank account is unavailable.');
      await db.query('SELECT id FROM clients WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
        c.tenantId,
        c.clientId
      ]);
      if (
        (
          await db.query(
            "SELECT 1 FROM autopay_instructions WHERE tenant_id=$1 AND payment_method_id=$2 AND state='active'",
            [c.tenantId, r.method_id]
          )
        ).rowCount
      )
        throw new HubError('CONFLICT', 'Choose a replacement for active automatic payments first.');
      await db.query('UPDATE payment_methods SET disabled_at=now() WHERE tenant_id=$1 AND id=$2', [
        c.tenantId,
        r.method_id
      ]);
      await db.query(
        "UPDATE bank_authorizations SET verification_state='revoked' WHERE tenant_id=$1 AND id=$2",
        [c.tenantId, r.verification_ref]
      );
      await db.query("UPDATE customer_bank_setups SET state='revoked' WHERE tenant_id=$1 AND id=$2", [
        c.tenantId,
        setup
      ]);
      // Local use stops atomically; the existing retrying wallet detachment worker removes the verified processor method.
      const method = (
        await db.query('SELECT provider_token FROM payment_methods WHERE tenant_id=$1 AND id=$2', [
          c.tenantId,
          r.method_id
        ])
      ).rows[0];
      await db.query(
        'INSERT INTO wallet_detachments(tenant_id,id,gateway_id,provider_token,customer_ref) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
        [c.tenantId, r.method_id, g.id, method.provider_token, r.customer_ref]
      );
      return status({ ...r, state: 'revoked' }, rail);
    },
    true
  );
}
