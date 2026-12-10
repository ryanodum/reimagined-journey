import { createHash } from 'node:crypto';
import type { Merchant } from './wallet.ts';

export type StripeTransport = (
  merchant: Merchant,
  method: 'GET' | 'POST',
  path: string,
  fields?: URLSearchParams,
  key?: string
) => Promise<Response>;

export function connectedStripe(transport: typeof fetch = fetch): StripeTransport {
  return async (merchant, method, path, fields, key) => {
    const ref = /^env:(FSM_STRIPE_SECRET_KEY(?:_[A-Z0-9_]+)?)$/.exec(merchant.credentialRef);
    const secret = ref ? process.env[ref[1]] : undefined;
    if (!secret || !/^acct_[A-Za-z0-9]+$/.test(merchant.merchantRef))
      throw new Error('Connected payment credentials are unavailable.');
    const headers = new Headers({
      authorization: 'Bearer ' + secret,
      ...(merchant.provider==='stripe'?{}:{'Stripe-Account':merchant.merchantRef}),
      'Stripe-Version': '2024-06-20'
    });
    if (key)
      headers.set(
        'Idempotency-Key',
        createHash('sha256')
          .update(merchant.id + '/' + key)
          .digest('hex')
      );
    if (method === 'POST') headers.set('Content-Type', 'application/x-www-form-urlencoded');
    return transport(new URL('/v1/' + path, 'https://api.stripe.com'), {
      method,
      headers,
      body: fields,
      redirect: 'error',
      signal: AbortSignal.timeout(8500)
    });
  };
}

type FeePolicy = Pick<Merchant, 'platformFeeBps' | 'platformFeeFixedMinor' | 'achFeeBps' | 'achFeeCapMinor'>;

export function computeApplicationFeeMinor(totalMinor: bigint, channel: string | undefined, policy: FeePolicy = {}): bigint {
  if (totalMinor <= 1n) return 0n;
  const bank = channel === 'ach' || channel === 'us_bank_account';
  const bps = BigInt(bank ? policy.achFeeBps ?? 25 : policy.platformFeeBps ?? 40);
  let fee = (totalMinor * bps + 5000n) / 10000n;
  if (bank) {
    const cap = BigInt(policy.achFeeCapMinor ?? 1500);
    if (fee > cap) fee = cap;
  } else fee += BigInt(policy.platformFeeFixedMinor ?? 0);
  return fee >= totalMinor ? totalMinor - 1n : fee;
}

export interface ConnectAccountStatus {
  accountId: string;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  disabledReason: string | null;
}
type ExpressInput = { tenantId: string; country: string; email?: string; businessName: string };
type LinkInput = { accountId: string; refreshUrl: string; returnUrl: string };
export interface ConnectPlatform {
  createExpressAccount(input: ExpressInput): Promise<string>;
  createAccountLink(input: LinkInput): Promise<string>;
  retrieveAccount(accountId: string): Promise<ConnectAccountStatus>;
}
const accountIdPattern = /^acct_[a-zA-Z0-9]+$/;
export function stripeConnectPlatform(transport: typeof fetch = fetch): ConnectPlatform {
  if (process.env.NODE_ENV !== 'production' && process.env.FSM_CONNECT_ONBOARDING_MODE === 'simulator') {
    return {
      async createExpressAccount({tenantId}) { return 'acct_sim' + tenantId.replaceAll('-', ''); },
      async createAccountLink({returnUrl}) { return returnUrl; },
      async retrieveAccount(accountId) {
        return { accountId, chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true, disabledReason: null };
      },
    };
  }
  async function request(path: string, body?: URLSearchParams, key?: string) {
    const secret = process.env.FSM_STRIPE_SECRET_KEY;
    if (!secret) throw new Error('Stripe Connect is unavailable.');
    const response = await transport(new URL('/v1/' + path, 'https://api.stripe.com'), {
      method: body ? 'POST' : 'GET', body, redirect: 'error', signal: AbortSignal.timeout(8500),
      headers: {
        authorization: 'Bearer ' + secret, 'Stripe-Version': '2024-06-20',
        ...(body ? {'Content-Type': 'application/x-www-form-urlencoded'} : {}),
        ...(key ? {'Idempotency-Key': key} : {}),
      },
    });
    if (!response.ok) throw new Error('Stripe Connect could not complete this request.');
    return response.json();
  }
  return {
    async createExpressAccount({tenantId, country, email, businessName}) {
      const fields = new URLSearchParams({
        type: 'express', country, 'business_profile[name]': businessName, 'metadata[fsm_tenant]': tenantId,
        'capabilities[card_payments][requested]': 'true', 'capabilities[transfers][requested]': 'true',
      });
      if (email) fields.set('email', email);
      if (country === 'US') fields.set('capabilities[us_bank_account_ach_payments][requested]', 'true');
      const account = await request('accounts', fields, 'fieldwork/connect/' + tenantId);
      if (!accountIdPattern.test(account.id)) throw new Error('Invalid connected account.');
      return account.id;
    },
    async createAccountLink({accountId, refreshUrl, returnUrl}) {
      if (!accountIdPattern.test(accountId)) throw new Error('Invalid connected account.');
      const link = await request('account_links', new URLSearchParams({
        type: 'account_onboarding', account: accountId, refresh_url: refreshUrl, return_url: returnUrl,
      }));
      const url = new URL(link.url);
      if (url.origin !== 'https://connect.stripe.com' || url.username || url.password)
        throw new Error('Invalid Stripe onboarding URL.');
      return url.href;
    },
    async retrieveAccount(accountId) {
      if (!accountIdPattern.test(accountId)) throw new Error('Invalid connected account.');
      const a = await request('accounts/' + accountId);
      if (a.id !== accountId || [a.charges_enabled, a.payouts_enabled, a.details_submitted].some(x => typeof x !== 'boolean'))
        throw new Error('Invalid connected account status.');
      return {accountId, chargesEnabled: a.charges_enabled, payoutsEnabled: a.payouts_enabled,
        detailsSubmitted: a.details_submitted, disabledReason: a.requirements?.disabled_reason ?? null};
    },
  };
}
