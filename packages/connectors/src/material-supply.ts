import type { PoolClient } from 'pg';
import { fail, ProviderError, row, str, type Credential } from './partner-rails.ts';
export type Supplier = 'home_depot' | 'ply';
export type LocationKind = 'warehouse' | 'truck' | 'store' | 'online';
export type Movement = 'reserve' | 'release' | 'consume' | 'receive';
export interface Offer {
  sku: string;
  name: string;
  store: string;
  kind: LocationKind;
  specifications: Record<string, string>;
  latitude: number | null;
  longitude: number | null;
  unitPriceMinor: string;
  available: string;
  currency: string;
}
export interface StockChange {
  commandId: string;
  offerId: string;
  sku: string;
  store: string;
  quantity: string;
  kind: Movement;
  remoteReservation?: string | null;
  jobId?: string;
}
export interface MaterialSupplyPort {
  offers(search: string): Promise<Offer[]>;
  move(change: StockChange): Promise<{ accepted: boolean; reference: string }>;
}
export const quantityPattern = /^\d{1,10}(\.\d{1,4})?$/;
const locationKinds = ['warehouse', 'truck', 'store', 'online'];
export class SimulatorSupply implements MaterialSupplyPort {
  readonly db: PoolClient;
  readonly tenant: string;
  readonly provider: Supplier;
  readonly currency: string;
  constructor(db: PoolClient, tenant: string, provider: Supplier, currency: string) {
    this.db = db;
    this.tenant = tenant;
    this.provider = provider;
    this.currency = currency;
  }
  async offers(search: string) {
    const hd = this.provider === 'home_depot',
      products: { sku: string; name: string; specifications: Record<string, string>; price: number }[] = [
        {
          sku: 'PVC-34',
          name: '¾-inch Schedule 40 pipe',
          specifications: { Material: 'PVC', Length: '10 ft', Diameter: '¾ in' },
          price: 1299,
        },
        {
          sku: 'VALVE-1',
          name: 'One-inch brass ball valve',
          specifications: { Material: 'Brass', Connection: 'Threaded', Diameter: '1 in' },
          price: 2499,
        },
      ];
    const locations = hd
      ? [
          { store: 'West Austin', kind: 'store', lat: 30.28, lon: -97.8, stock: 12, delta: 0 },
          { store: 'East Austin', kind: 'store', lat: 30.3, lon: -97.68, stock: 22, delta: 85 },
          { store: 'Dallas', kind: 'store', lat: 32.77, lon: -96.8, stock: 40, delta: 110 },
          { store: 'National online average', kind: 'online', lat: null, lon: null, stock: 0, delta: 200 },
        ]
      : [
          { store: 'Main warehouse', kind: 'warehouse', lat: null, lon: null, stock: 15, delta: 0 },
          { store: 'Truck 03', kind: 'truck', lat: null, lon: null, stock: 3, delta: 0 },
        ];
    return products
      .filter((p) => (p.sku + ' ' + p.name).toLowerCase().includes(search.toLowerCase()))
      .flatMap((p) =>
        locations.map((l) => ({
          sku: p.sku,
          name: p.name,
          specifications: p.specifications,
          store: l.store,
          kind: l.kind as LocationKind,
          latitude: l.lat,
          longitude: l.lon,
          available: String(hd && p.sku === 'VALVE-1' && l.kind === 'store' ? 0 : l.stock),
          unitPriceMinor: String(p.price + l.delta),
          currency: this.currency,
        })),
      ) as Offer[];
  }
  async move(c: StockChange) {
    if (this.provider !== 'ply') return fail('This catalog does not manage stock.');
    const old = (
      await this.db.query(
        'SELECT kind,offer_id,quantity::text,accepted FROM supplier_sim_movements WHERE tenant_id=$1 AND command_id=$2',
        [this.tenant, c.commandId],
      )
    ).rows[0];
    if (old) {
      if (old.kind !== c.kind || old.offer_id !== c.offerId || Number(old.quantity) !== Number(c.quantity))
        throw new ProviderError('conflict', 'This stock command was used with different input.');
      return { accepted: old.accepted as boolean, reference: c.remoteReservation ?? c.commandId };
    }
    let stock: string, condition: string;
    switch (c.kind) {
      case 'reserve':
        stock = 'stock_reserved=stock_reserved+$3';
        condition = 'on_hand-stock_reserved>=$3';
        break;
      case 'release':
        stock = 'stock_reserved=stock_reserved-$3';
        condition = 'stock_reserved>=$3';
        break;
      case 'consume':
        stock = 'stock_reserved=stock_reserved-$3,on_hand=on_hand-$3';
        condition = 'stock_reserved>=$3 AND on_hand>=$3';
        break;
      case 'receive':
        stock = 'on_hand=on_hand+$3';
        condition = 'true';
        break;
    }
    const accepted =
      (
        await this.db.query(
          `UPDATE supplier_offers SET ${stock},observed_at=now() WHERE tenant_id=$1 AND id=$2 AND ${condition}`,
          [this.tenant, c.offerId, c.quantity],
        )
      ).rowCount === 1;
    await this.db.query(
      'INSERT INTO supplier_sim_movements(tenant_id,command_id,offer_id,kind,quantity,accepted) VALUES($1,$2,$3,$4,$5,$6)',
      [this.tenant, c.commandId, c.offerId, c.kind, c.quantity, accepted],
    );
    return { accepted, reference: c.remoteReservation ?? c.commandId };
  }
}
type Operation = {
  method: 'GET' | 'POST';
  path: string;
  input: Record<string, string>;
  items?: string;
  output: Record<string, string>;
  idempotencyHeader?: string;
};
type Contract = {
  origin: string;
  header: string;
  prefix: string;
  catalog: Operation;
  movements?: Partial<Record<Movement, Operation>>;
};
function cleanMap(v: unknown) {
  const x = row(v);
  return Object.fromEntries(
    Object.entries(x).map(([k, d]) => {
      if (typeof d !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(d))
        return fail('Supply a documented provider field mapping.');
      return [k, d];
    }),
  );
}
export function supplierContract(provider: Supplier): Contract {
  let x: Record<string, unknown>;
  try {
    x = row(JSON.parse(process.env['FSM_' + provider.toUpperCase() + '_CONTRACT'] ?? ''));
  } catch {
    return fail('A vendor-issued material API contract is required for production installation.');
  }
  const origin = new URL(str(x.origin)),
    suffix = provider === 'ply' ? 'getply.com' : 'homedepot.com';
  if (
    origin.protocol !== 'https:' ||
    origin.username ||
    origin.password ||
    origin.port ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    !(origin.hostname === suffix || origin.hostname.endsWith('.' + suffix))
  )
    return fail('Supply an approved HTTPS vendor origin.');
  const header = str(x.header);
  if (!/^(authorization|x-api-key|api-key)$/i.test(header))
    return fail('Supply the approved partner credential header.');
  function op(raw: unknown, movement = false): Operation {
    const o = row(raw),
      path = str(o.path),
      method = o.method;
    if (
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.includes('\\') ||
      new URL(path, origin).origin !== origin.origin ||
      !['GET', 'POST'].includes(String(method)) ||
      (movement && method !== 'POST')
    )
      return fail('Supply an approved operation path and method.');
    const output = cleanMap(o.output),
      input = cleanMap(o.input);
    for (const k of movement
      ? ['accepted', 'reference']
      : ['sku', 'name', 'store', 'kind', 'unitPriceMinor', 'available', 'currency'])
      if (!output[k]) return fail('Incomplete supply response mapping: ' + k);
    if (
      movement &&
      (!/^[A-Za-z][\w-]{0,59}$/.test(str(o.idempotencyHeader)) ||
        !input.quantity ||
        !input.sku ||
        !input.store)
    )
      return fail('A documented stock operation needs idempotency and quantity/location mappings.');
    return {
      method: method as 'GET' | 'POST',
      path,
      output,
      input,
      items: str(o.items),
      idempotencyHeader: str(o.idempotencyHeader),
    };
  }
  const movements: Contract['movements'] = {};
  if (provider === 'ply')
    for (const k of ['reserve', 'release', 'consume', 'receive'] as const)
      movements[k] = op(row(x.movements)[k], true);
  return {
    origin: origin.origin,
    header,
    prefix: typeof x.prefix === 'string' ? x.prefix : '',
    catalog: op(x.catalog),
    movements,
  };
}
function pick(raw: unknown, key: string | undefined): unknown {
  return key ? key.split('.').reduce((v: unknown, k) => row(v)[k], raw) : raw;
}
export class LicensedSupply implements MaterialSupplyPort {
  readonly config: Contract;
  readonly credential: Credential;
  constructor(provider: Supplier, credential: Credential) {
    this.config = supplierContract(provider);
    this.credential = credential;
  }
  async call(op: Operation, values: Record<string, unknown>, key?: string) {
    const payload: Record<string, unknown> = {};
    for (const [k, name] of Object.entries(op.input)) if (values[k] != null) payload[name] = values[k];
    const u = new URL(op.path, this.config.origin),
      headers: Record<string, string> = {
        [this.config.header]: this.config.prefix + this.credential.access,
        accept: 'application/json',
      };
    if (key && op.idempotencyHeader) headers[op.idempotencyHeader] = key;
    if (op.method === 'GET') for (const [k, v] of Object.entries(payload)) u.searchParams.set(k, String(v));
    else headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(u, {
        method: op.method,
        headers,
        body: op.method === 'POST' ? JSON.stringify(payload) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(18000),
      });
    } catch {
      throw new ProviderError('transient', 'The supplier did not respond.');
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new ProviderError(
        [401, 403].includes(res.status)
          ? 'authorization'
          : res.status === 409
            ? 'conflict'
            : res.status === 429 || res.status >= 500
              ? 'transient'
              : 'invalid',
        'The supplier rejected the operation (' + res.status + ').',
      );
    }
    const bytes = await res.text();
    if (bytes.length > 4_000_000) return fail('Narrow the material search.');
    let data: unknown;
    try {
      data = JSON.parse(bytes);
    } catch {
      return fail('The supplier returned an invalid catalog response.');
    }
    return data;
  }
  async offers(search: string): Promise<Offer[]> {
    const op = this.config.catalog,
      items = pick(await this.call(op, { search, account: this.credential.account }), op.items);
    if (!Array.isArray(items) || items.length > 1000) return fail('Narrow the material search.');
    return items.map((v) => {
      const g = (s: string) => pick(v, op.output[s]),
        sku = str(g('sku')),
        store = str(g('store')),
        name = str(g('name')),
        kind = str(g('kind')) as LocationKind,
        available = String(g('available')),
        price = String(g('unitPriceMinor')),
        currency = str(g('currency'));
      if (
        !sku ||
        !name ||
        !store ||
        sku.length > 150 ||
        !locationKinds.includes(kind) ||
        !quantityPattern.test(available) ||
        !/^\d{1,16}$/.test(price) ||
        !/^[A-Z]{3}$/.test(currency)
      )
        return fail('Invalid SKU, stock, currency or minor-unit price.');
      const coord = (k: string, limit: number) => {
        const a = g(k);
        if (a == null) return null;
        const n = Number(a);
        if (!Number.isFinite(n) || Math.abs(n) > limit) return fail('Invalid store coordinates.');
        return n;
      };
      const latitude = coord('latitude', 90),
        longitude = coord('longitude', 180);
      if ((latitude === null) !== (longitude === null) || (kind === 'store' && latitude === null))
        return fail('Store coordinates are required for local pricing.');
      const specifications = Object.fromEntries(
        Object.entries(row(g('specifications'))).filter(
          (e): e is [string, string] => typeof e[1] === 'string',
        ),
      );
      return {
        sku,
        store,
        name,
        kind,
        available,
        currency,
        unitPriceMinor: price,
        latitude,
        longitude,
        specifications,
      };
    });
  }
  async move(c: StockChange) {
    const op = this.config.movements?.[c.kind];
    if (!op) return fail('This supplier does not publish this approved stock operation.');
    const data = await this.call(op, { ...c, account: this.credential.account }, c.commandId),
      accepted = pick(data, op.output.accepted),
      reference = str(pick(data, op.output.reference));
    if (typeof accepted !== 'boolean' || (accepted && !reference))
      return fail('Supplier confirmation was incomplete.');
    return { accepted, reference };
  }
}
