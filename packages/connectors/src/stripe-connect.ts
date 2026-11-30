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
