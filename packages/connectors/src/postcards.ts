export interface PostalOrder {
  id: string;
  recipient_name: string;
  address_line: string;
  city: string;
  region: string;
  postal_code: string;
  country_code: string;
  front_headline: string;
  back_message: string;
}
export class PostcardRejected extends Error {}
const html = (s: string) =>
  '<html><body><p>' +
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  ) +
  '</p></body></html>';
function live(tenant: string) {
  const mode = process.env.FSM_POSTCARD_MODE ?? (process.env.NODE_ENV === 'production' ? 'lob' : 'simulator');
  if (mode === 'simulator' && process.env.NODE_ENV !== 'production') return null;
  if (mode !== 'lob') throw new Error('Configure a postcard provider.');
  const cfg = JSON.parse(process.env.FSM_LOB_ACCOUNTS ?? '{}')[tenant] as
    { apiKey: string; returnAddressId: string } | undefined;
  if (!cfg?.apiKey || !cfg.returnAddressId) throw new Error('Configure a Lob account and return address.');
  return cfg;
}
export async function submitPostcard(t: string, o: PostalOrder) {
  const cfg = live(t);
  if (!cfg) return { provider: 'local_simulator', ref: 'sim-postcard-' + o.id };
  const response = await fetch('https://api.lob.com/v1/postcards', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: 'Basic ' + Buffer.from(cfg.apiKey + ':').toString('base64'),
      'Idempotency-Key': o.id,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      to: {
        name: o.recipient_name,
        address_line1: o.address_line,
        address_city: o.city,
        address_state: o.region,
        address_zip: o.postal_code,
        address_country: o.country_code,
      },
      from: cfg.returnAddressId,
      front: html(o.front_headline),
      back: html(o.back_message),
      size: '4x6',
      use_type: 'marketing',
    }),
  });
  if (response.status === 400 || response.status === 422)
    throw new PostcardRejected('Lob rejected the postcard address or artwork.');
  if (!response.ok) throw new Error('Lob postcard submission failed (' + response.status + ').');
  const data = (await response.json()) as { id: string };
  if (!data.id) throw new Error('Missing Lob order ID.');
  return { provider: 'lob', ref: data.id };
}
export async function postcardStatus(t: string, ref: string, state: string) {
  const cfg = live(t);
  if (!cfg) return state === 'submitted' ? 'in_transit' : 'delivered';
  const response = await fetch('https://api.lob.com/v1/postcards/' + encodeURIComponent(ref), {
    headers: { Authorization: 'Basic ' + Buffer.from(cfg.apiKey + ':').toString('base64') },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Lob tracking unavailable (' + response.status + ').');
  const row = (await response.json()) as { deleted?: boolean; tracking_events?: { name: string }[] };
  const events = row.tracking_events?.map((v) => v.name.toLowerCase()) ?? [];
  if (row.deleted) return 'canceled';
  if (events.includes('returned to sender')) return 'failed';
  if (events.includes('delivered')) return 'delivered';
  return events.length ? 'in_transit' : state;
}
