import { createHash } from 'node:crypto';
import { ProviderError, fail, list, row, str, type Credential } from './partner-rails.ts';
import { PartnerSimulator } from './partner-simulator.ts';
export type RoofAddress = {
  street: string;
  city: string;
  region: string;
  postal: string;
  country: string;
  latitude: number | null;
  longitude: number | null;
};
export interface RoofProduct {
  id: number;
  name: string;
  deliveries: { id: number; name: string }[];
}
export interface RoofRequest {
  reference: string;
  address: RoofAddress;
  product: number;
  delivery: number;
}
export interface RoofEstimate {
  minimum: string;
  maximum: string;
}
export interface RoofReport {
  reference: string;
  report: string;
  status: string;
  complete: boolean;
  pitch: string | null;
  facets: number | null;
  reportUrl?: string;
  measurements: { key: string; quantity: string; unit: 'sq_ft' | 'ft' }[];
}
export interface RoofRail {
  products(): Promise<RoofProduct[]>;
  price(request: RoofRequest): Promise<RoofEstimate>;
  order(request: RoofRequest): Promise<string>;
  read(report: string): Promise<RoofReport>;
}
export function eagleHost() {
  return process.env.FSM_PARTNER_VENDOR_SANDBOX === '1'
    ? 'https://sandbox.apicenter.eagleview.com'
    : 'https://apicenter.eagleview.com';
}
const env = (key: string) =>
  process.env['FSM_EAGLEVIEW_' + key] || fail('Configure the EagleView application credentials.');
export async function eagleToken(code: string, redirect: string, old?: Credential): Promise<Credential> {
  const params = old
    ? { grant_type: 'refresh_token', refresh_token: code }
    : { grant_type: 'authorization_code', code, redirect_uri: redirect };
  const r = await fetch(eagleHost() + '/oauth2/v1/token', {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(env('CLIENT_ID') + ':' + env('CLIENT_SECRET')).toString('base64'),
    },
    body: new URLSearchParams(Object.entries(params).filter((p): p is [string, string] => p[1] != null)),
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) throw new ProviderError('authorization', 'EagleView authorization failed.');
  const token = row(await r.json());
  if (!str(token.access_token)) return fail('Invalid EagleView authorization.');
  return {
    ...old,
    access: str(token.access_token),
    refresh: str(token.refresh_token) || old?.refresh,
    expiresAt: Date.now() + Number(token.expires_in ?? 3600) * 1000,
    base: eagleHost(),
    account: old?.account ?? 'EagleView',
  };
}
function minor(v: unknown) {
  const s = String(v ?? '');
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return fail('The provider did not return a valid price range.');
  const [n, c = ''] = s.split('.');
  return (BigInt(n) * 100n + BigInt(c.padEnd(2, '0'))).toString();
}
function orderBody(i: RoofRequest) {
  const a = i.address;
  return {
    OrderReports: [
      {
        ReportAddresses: [
          {
            Address: a.street,
            City: a.city,
            State: a.region,
            Zip: a.postal,
            Country: a.country,
            AddressType: 1,
            ...(a.latitude == null ? {} : { Latitude: a.latitude, Longitude: a.longitude }),
          },
        ],
        PrimaryProductId: i.product,
        DeliveryProductId: i.delivery,
        MeasurementInstructionType: 2,
        AddOnProductIds: [],
        ReferenceId: i.reference,
      },
    ],
  };
}
export class EagleViewLive implements RoofRail {
  private account: Credential;
  private transport: typeof fetch;
  constructor(account: Credential, transport: typeof fetch = fetch) {
    this.account = account;
    this.transport = transport;
  }
  async request(path: string, body?: unknown) {
    const res = await this.transport(eagleHost() + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + this.account.access, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(18000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ProviderError(
        res.status === 401 || res.status === 403
          ? 'authorization'
          : res.status === 429 || res.status >= 500
            ? 'transient'
            : 'invalid',
        'EagleView returned ' + res.status
      );
    }
    return await res.json();
  }
  async products() {
    return list(await this.request('/v2/Product/GetAvailableProducts'))
      .filter((x) => x.IsRoofProduct && !x.isTemporarilyUnavailable)
      .map((x) => ({
        id: Number(x.productID),
        name: str(x.name),
        deliveries: list(x.deliveryProducts)
          .filter((y) => !y.isTemporarilyUnavailable)
          .map((y) => ({ id: Number(y.productID), name: str(y.name) })),
      }));
  }
  async price(i: RoofRequest) {
    const v = row(await this.request('/v2/Order/PriceOrder', orderBody(i)));
    return { minimum: minor(v.MinPrice), maximum: minor(v.MaxPrice) };
  }
  async order(i: RoofRequest) {
    const data = row(await this.request('/v2/Order/PlaceOrder', orderBody(i)));
    const ids = data.ReportIds;
    if (!Array.isArray(ids) || ids.length !== 1 || !Number.isSafeInteger(ids[0]) || ids[0] <= 0)
      return fail('EagleView order receipt requires reconciliation.');
    return String(ids[0]);
  }
  async read(report: string): Promise<RoofReport> {
    if (!/^\d{1,18}$/.test(report)) return fail('Enter the numeric EagleView report number.');
    const value = row(await this.request('/v2/Report/GetReport?reportId=' + report));
    if (String(value.ReportId) !== report || !str(value.ReferenceId))
      return fail('EagleView returned a different report.');
    const done =
      !!value.DateCompleted &&
      Number.isFinite(Date.parse(String(value.DateCompleted))) &&
      !String(value.DateCompleted).startsWith('0001-');
    const measurements: RoofReport['measurements'] = [];
    for (const [key, field, unit] of [
      ['roof_area', 'Area', 'sq_ft'],
      ['ridge_length', 'LengthRidge', 'ft'],
      ['valley_length', 'LengthValley', 'ft'],
      ['eave_length', 'LengthEave', 'ft'],
      ['rake_length', 'LengthRake', 'ft'],
    ] as const) {
      const raw = String(value[field] ?? '')
        .replaceAll(',', '')
        .trim();
      if (!raw) continue;
      if (!/^\d{1,10}(\.\d{1,4})?$/.test(raw))
        return fail('EagleView returned an unsupported measurement or unit.');
      measurements.push({ key, quantity: raw, unit });
    }
    if (done && !measurements.some((x) => x.key === 'roof_area'))
      return fail('Completed EagleView report has no roof area.');
    const facets = value.TotalRoofFacets;
    let reportUrl: string | undefined;
    if (value.ReportDownloadLink) {
      try {
        const u = new URL(String(value.ReportDownloadLink));
        if (
          u.protocol === 'https:' &&
          !u.username &&
          !u.password &&
          (!u.port || u.port === '443') &&
          (u.hostname === 'eagleview.com' || u.hostname.endsWith('.eagleview.com'))
        )
          reportUrl = u.href;
      } catch {
        /* Reporting data remains available while the provider link is missing. */
      }
    }
    return {
      reportUrl,
      reference: str(value.ReferenceId),
      report,
      status: str(value.Status),
      complete: done,
      pitch: str(value.Pitch) || null,
      facets: facets != null && /^\d+$/.test(String(facets)) ? Number(facets) : null,
      measurements,
    };
  }
}
export class EagleViewSimulator implements RoofRail {
  private sim: PartnerSimulator;
  constructor(sim: PartnerSimulator) {
    this.sim = sim;
  }
  async products() {
    return [
      { id: 11, name: 'Residential roof measurement', deliveries: [{ id: 4, name: 'Standard delivery' }] },
    ];
  }
  async price(i: RoofRequest) {
    if (i.product !== 11 || i.delivery !== 4) return fail('Unknown simulator product or delivery.');
    return { minimum: '5800', maximum: '8500' };
  }
  async order(i: RoofRequest) {
    await this.price(i);
    const report = BigInt(
      '0x' + createHash('sha256').update(i.reference).digest('hex').slice(0, 13)
    ).toString();
    if (!(await this.sim.read('roof/' + report)))
      await this.sim.write('roof/' + report, { reference: i.reference, created: i, phase: 'processing' });
    return report;
  }
  async read(report: string): Promise<RoofReport> {
    const rec = await this.sim.read('roof/' + report);
    if (!rec) return fail('Unknown simulated report.');
    const complete = rec.phase === 'complete';
    if (!complete) await this.sim.write('roof/' + report, { ...rec, phase: 'complete' });
    const area = (1000 + Number(BigInt(report) % 3000n)).toString();
    return {
      reference: String(rec.reference),
      report,
      status: complete ? 'Completed' : 'Processing',
      complete,
      pitch: complete ? '6/12' : null,
      facets: complete ? 8 : null,
      measurements: complete
        ? [
            { key: 'roof_area', quantity: area, unit: 'sq_ft' },
            { key: 'ridge_length', quantity: '48.5', unit: 'ft' },
          ]
        : [],
    };
  }
}
