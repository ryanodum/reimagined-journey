import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { request } from 'node:https';

export interface HookAttempt {
  endpoint: string;
  body: string;
  eventId: string;
  secret: Buffer;
  timestamp: number;
}
export interface DeveloperEventRail {
  send(attempt: HookAttempt): Promise<number>;
}
export const signEvent = (secret: Buffer, timestamp: number, body: string) =>
  createHmac('sha256', secret)
    .update(timestamp + '.' + body)
    .digest('hex');
function headers(a: HookAttempt) {
  return {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(a.body)),
    'x-fieldwork-event-id': a.eventId,
    'x-fieldwork-signature': 't=' + a.timestamp + ',v1=' + signEvent(a.secret, a.timestamp, a.body),
  };
}
const reserved = new BlockList();
for (const [base, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  reserved.addSubnet(base, prefix, 'ipv4');
for (const [base, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  reserved.addSubnet(base, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
export const routable = (address: string) =>
  isIP(address) === 4
    ? !reserved.check(address, 'ipv4')
    : isIP(address) === 6 && globalV6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');

export const developerEventRails: Record<'production' | 'simulator', DeveloperEventRail> = {
  production: {
    async send(a) {
      const url = new URL(a.endpoint);
      if (url.protocol !== 'https:' || url.username || url.password || url.hash)
        throw new Error('Invalid callback destination.');
      const hostname = url.hostname.replace(/^\[|\]$/g, ''),
        addresses = isIP(hostname)
          ? [{ address: hostname, family: isIP(hostname) }]
          : await lookup(hostname, { all: true });
      if (!addresses.length || addresses.some((r) => !routable(r.address)))
        throw new Error('Callback destination is unavailable.');
      const first = addresses[0];
      return new Promise<number>((resolve, reject) => {
        const req = request(
          url,
          {
            method: 'POST',
            headers: headers(a),
            agent: false,
            signal: AbortSignal.timeout(10000),
            lookup: (_name, options, callback) => {
              if (typeof options === 'object' && options.all) {
                callback(null, [first]);
              } else callback(null, first.address, first.family);
            },
          },
          (res) => {
            const status = res.statusCode ?? 500;
            res.destroy();
            resolve(status);
          },
        );
        req.on('error', reject);
        req.end(a.body);
      });
    },
  },
  simulator: {
    async send(a) {
      const response = await fetch(a.endpoint, {
        method: 'POST',
        headers: headers(a),
        body: a.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(10000),
      });
      await response.body?.cancel();
      return response.status;
    },
  },
};
