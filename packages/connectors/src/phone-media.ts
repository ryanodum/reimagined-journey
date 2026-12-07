import type { PoolClient } from 'pg';
import { telephonyMode } from './telephony.ts';
import { twilioAccount } from './vehicle-sms.ts';
async function limited(res: Response) {
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > 5_000_000)
    throw new Error('Provider media unavailable');
  const reader = res.body.getReader(),
    chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const b = await reader.read();
      if (b.done) break;
      bytes += b.value.length;
      if (bytes > 5_000_000) throw new Error('Provider image exceeds 5 MB');
      chunks.push(Buffer.from(b.value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, bytes);
}
export async function receivePhoneMedia(
  db: PoolClient,
  tenant: string,
  sid: string,
  ref: string,
  expected: string
) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(expected))
    throw new Error('Unsupported provider image');
  if (telephonyMode() !== 'simulator') return downloadPhoneMedia(tenant, sid, ref, expected);
  const bytes = await readSimulatedPhoneMedia(db, tenant, sid, ref, expected);
  await db.query('DELETE FROM comms_sim_inbound_media WHERE tenant_id=$1 AND message_sid=$2 AND id=$3', [
    tenant,
    sid,
    ref.slice(4)
  ]);
  return bytes;
}
export async function readSimulatedPhoneMedia(
  db: PoolClient,
  tenant: string,
  sid: string,
  ref: string,
  expected: string
) {
  const match = /^sim:([0-9a-f-]{36})$/i.exec(ref);
  if (!match) throw new Error('Missing local media reference');
  const r = (
    await db.query<{ bytes: Buffer }>(
      'SELECT bytes FROM comms_sim_inbound_media WHERE tenant_id=$1 AND id=$2 AND message_sid=$3 AND media_type=$4 AND expires_at>now()',
      [tenant, match[1], sid, expected]
    )
  ).rows[0];
  if (!r) throw new Error('Unknown provider media');
  return r.bytes;
}
export async function downloadPhoneMedia(tenant: string, sid: string, ref: string, expected: string) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(expected))
    throw new Error('Unsupported provider image');
  const account = twilioAccount(tenant);
  if (!account?.accountSid || !account.authToken) throw new Error('Missing provider credentials');
  const canonical = `https://api.twilio.com/2010-04-01/Accounts/${account.accountSid}/Messages/${sid}/Media/`;
  if (!ref.startsWith(canonical) || !/^ME[0-9a-f]{32}$/i.test(ref.slice(canonical.length)))
    throw new Error('Invalid tenant media source');
  let r = await fetch(ref, {
    headers: {
      authorization: 'Basic ' + Buffer.from(account.accountSid + ':' + account.authToken).toString('base64')
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(6000)
  });
  if ([301, 302, 303, 307, 308].includes(r.status)) {
    const u = new URL(r.headers.get('location') ?? '');
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      (!u.hostname.endsWith('.twiliocdn.com') && !u.hostname.endsWith('.twilio.com'))
    )
      throw new Error('Untrusted provider media location');
    r = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(6000) });
  }
  return limited(r);
}
