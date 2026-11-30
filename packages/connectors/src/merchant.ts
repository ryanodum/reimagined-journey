import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
export interface MerchantAccount {
  tenantId: string;
  id: string;
  location: string;
  account: string;
  clientId?: string;
  clientSecret?: string;
  refresh?: string;
}
export interface MerchantFeedback {
  ref: string;
  author: string;
  rating: number;
  body: string;
  reviewedAt: string;
  reply: string | null;
}
export interface MerchantDetails {
  title: string;
  description: string;
  category: string;
  services: string[];
}
export interface MerchantBenchmark {
  placeId: string;
  name: string;
  score: number;
  reviews: number;
}
export interface NewMerchant {
  tenantId: string;
  commandId: string;
  displayName: string;
  category: string;
  street: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
  phone: string;
}
export interface MerchantProvider {
  create(
    db: PoolClient,
    merchant: MerchantAccount,
    input: NewMerchant
  ): Promise<{ location: string; title: string }>;
  photo(db: PoolClient, merchant: MerchantAccount, url: string, key: string): Promise<string>;
  feedback(db: PoolClient, a: MerchantAccount): Promise<MerchantFeedback[]>;
  reply(db: PoolClient, a: MerchantAccount, ref: string, text: string): Promise<void>;
  update(db: PoolClient, a: MerchantAccount, details: MerchantDetails): Promise<void>;
  booking(db: PoolClient, a: MerchantAccount, url: string): Promise<void>;
  benchmark(db: PoolClient, a: MerchantAccount, placeId: string): Promise<MerchantBenchmark>;
}
export class LocalMerchant implements MerchantProvider {
  async create(db: PoolClient, a: MerchantAccount, i: NewMerchant) {
    const location = 'local-' + i.commandId;
    await db.query(
      'INSERT INTO retention_sim_locations(tenant_id,location_id,title,verified) VALUES($1,$2,$3,false) ON CONFLICT DO NOTHING',
      [a.tenantId, location, i.displayName]
    );
    return { location, title: i.displayName };
  }
  async photo(db: PoolClient, a: MerchantAccount, url: string, key: string) {
    const ref = 'local/profile-photo/' + key;
    await db.query(
      "INSERT INTO merchant_sim_changes(tenant_id,id,profile_id,action,details) VALUES($1,$2,$3,'profile.photo',$4) ON CONFLICT DO NOTHING",
      [a.tenantId, key, a.id, { url, ref }]
    );
    return ref;
  }

  async feedback(db: PoolClient, a: MerchantAccount) {
    return (
      await db.query<MerchantFeedback>(
        'SELECT remote_id ref,name author,rating,body,to_char(reviewed_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS"Z"\') AS "reviewedAt",reply FROM merchant_sim_reviews WHERE tenant_id=$1 AND profile_id=$2 ORDER BY reviewed_at DESC,remote_id',
        [a.tenantId, a.id]
      )
    ).rows;
  }
  async reply(db: PoolClient, a: MerchantAccount, ref: string, body: string) {
    if (
      !(
        await db.query(
          'UPDATE merchant_sim_reviews SET reply=$4 WHERE tenant_id=$1 AND profile_id=$2 AND remote_id=$3',
          [a.tenantId, a.id, ref, body]
        )
      ).rowCount
    )
      throw new Error('Review unavailable.');
  }
  async update(db: PoolClient, a: MerchantAccount, d: MerchantDetails) {
    await db.query(
      "INSERT INTO merchant_sim_changes(tenant_id,profile_id,action,details) VALUES($1,$2,'profile.update',$3)",
      [a.tenantId, a.id, d]
    );
  }
  async booking(db: PoolClient, a: MerchantAccount, url: string) {
    await db.query(
      "INSERT INTO merchant_sim_changes(tenant_id,profile_id,action,details) VALUES($1,$2,'profile.booking',$3)",
      [a.tenantId, a.id, { url }]
    );
  }
  async benchmark(db: PoolClient, a: MerchantAccount, placeId: string) {
    // Well-known local places are editable simulated remote objects, with stable observations.
    await db.query(
      "INSERT INTO merchant_sim_places(tenant_id,place_ref,name,rating,reviews) VALUES($1,'local-garden','Garden & Home Services',4.4,41),($1,'local-field','Field Services Company',4.7,63) ON CONFLICT DO NOTHING",
      [a.tenantId]
    );
    const row = (
      await db.query<MerchantBenchmark>(
        'SELECT place_ref AS "placeId",name,rating::float8 score,reviews FROM merchant_sim_places WHERE tenant_id=$1 AND place_ref=$2',
        [a.tenantId, placeId]
      )
    ).rows[0];
    if (!row) throw new Error('Unknown simulated place ID.');
    return row;
  }
}
async function read(url: string, init: RequestInit = {}) {
  const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error('Google Business returned HTTP ' + res.status + '.');
  return res.status === 204 ? {} : await res.json();
}
async function headers(a: MerchantAccount) {
  if (!a.clientId || !a.clientSecret || !a.refresh) throw new Error('Connect the merchant account.');
  const token = await read('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: a.clientId,
      client_secret: a.clientSecret,
      refresh_token: a.refresh
    })
  });
  if (!token.access_token) throw new Error('Google merchant authorization failed.');
  return { authorization: 'Bearer ' + token.access_token, 'content-type': 'application/json' };
}
const ids = (a: MerchantAccount) => {
  if (!/^\d+$/.test(a.account) || !/^\d+$/.test(a.location))
    throw new Error('Google account resource invalid.');
  return 'accounts/' + a.account + '/locations/' + a.location;
};
export class GoogleMerchant implements MerchantProvider {
  async create(_db: PoolClient, a: MerchantAccount, i: NewMerchant) {
    if (!/^\d+$/.test(a.account)) throw new Error('Configure the provider account ID.');
    const r = await read(
      'https://mybusinessbusinessinformation.googleapis.com/v1/accounts/' +
        a.account +
        '/locations?requestId=' +
        encodeURIComponent(i.commandId),
      {
        method: 'POST',
        headers: await headers(a),
        body: JSON.stringify({
          languageCode: 'en',
          title: i.displayName,
          categories: { primaryCategory: { name: i.category } },
          storefrontAddress: {
            regionCode: i.country,
            addressLines: [i.street],
            locality: i.city,
            administrativeArea: i.region,
            postalCode: i.postalCode
          },
          phoneNumbers: { primaryPhone: i.phone }
        })
      }
    );
    if (typeof r.name !== 'string' || !/^locations\/\d+$/.test(r.name))
      throw new Error('Google did not confirm the new business location.');
    return { location: r.name.split('/')[1], title: r.title ?? i.displayName };
  }
  async photo(_db: PoolClient, a: MerchantAccount, url: string, _key: string) {
    const r = await read('https://mybusiness.googleapis.com/v4/' + ids(a) + '/media', {
      method: 'POST',
      headers: await headers(a),
      body: JSON.stringify({
        mediaFormat: 'PHOTO',
        locationAssociation: { category: 'ADDITIONAL' },
        sourceUrl: url
      })
    });
    if (typeof r.name !== 'string') throw new Error('Google did not confirm the published photo.');
    return r.name;
  }

  async feedback(_db: PoolClient, a: MerchantAccount) {
    const h = await headers(a),
      reviews: MerchantFeedback[] = [],
      dups = new Set<string>(),
      ratings: { [name: string]: number } = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
    let page: string | undefined;
    do {
      const url = new URL('https://mybusiness.googleapis.com/v4/' + ids(a) + '/reviews');
      url.searchParams.set('pageSize', '50');
      if (page) url.searchParams.set('pageToken', page);
      const r = await read(url.href, { headers: h });
      for (const review of r.reviews ?? []) {
        const rating = ratings[review.starRating];
        if (!rating || typeof review.reviewId !== 'string' || dups.has(review.reviewId)) continue;
        dups.add(review.reviewId);
        reviews.push({
          ref: review.reviewId,
          author: String(review.reviewer?.displayName ?? 'Google reviewer'),
          rating,
          body: String(review.comment ?? ''),
          reviewedAt: new Date(review.createTime).toISOString(),
          reply: review.reviewReply?.comment ?? null
        });
      }
      page = r.nextPageToken;
      if (reviews.length > 20000)
        throw new Error('Google review synchronization exceeds the configured transaction capacity.');
    } while (page);
    return reviews;
  }
  async reply(_db: PoolClient, a: MerchantAccount, ref: string, text: string) {
    if (!/^[-\w]+$/.test(ref)) throw new Error('Invalid Google review identifier.');
    await read(
      'https://mybusiness.googleapis.com/v4/' + ids(a) + '/reviews/' + encodeURIComponent(ref) + '/reply',
      { method: 'PUT', headers: await headers(a), body: JSON.stringify({ comment: text }) }
    );
  }
  async update(_db: PoolClient, a: MerchantAccount, d: MerchantDetails) {
    ids(a);
    await read(
      'https://mybusinessbusinessinformation.googleapis.com/v1/locations/' +
        a.location +
        '?updateMask=title,profile,categories,serviceItems',
      {
        method: 'PATCH',
        headers: await headers(a),
        body: JSON.stringify({
          title: d.title,
          profile: { description: d.description },
          categories: { primaryCategory: { name: d.category } },
          serviceItems: d.services.map((s) => ({
            freeFormServiceItem: { category: d.category, label: { displayName: s, languageCode: 'en' } }
          }))
        })
      }
    );
  }
  async booking(_db: PoolClient, a: MerchantAccount, url: string) {
    ids(a);
    const h = await headers(a),
      base = 'https://mybusinessplaceactions.googleapis.com/v1/locations/' + a.location + '/placeActionLinks';
    const rows = await read(base, { headers: h });
    if (
      rows.placeActionLinks?.some(
        (r: { uri: string; placeActionType: string }) => r.uri === url && r.placeActionType === 'APPOINTMENT'
      )
    )
      return;
    const owned = rows.placeActionLinks?.find(
      (r: { providerType: string; placeActionType: string; isPreferred: boolean }) =>
        r.providerType === 'MERCHANT' && r.placeActionType === 'APPOINTMENT' && r.isPreferred
    );
    if (owned && /^locations\/\d+\/placeActionLinks\/[-\w]+$/.test(owned.name))
      await read('https://mybusinessplaceactions.googleapis.com/v1/' + owned.name + '?updateMask=uri', {
        method: 'PATCH',
        headers: h,
        body: JSON.stringify({ name: owned.name, uri: url })
      });
    else
      await read(base, {
        method: 'POST',
        headers: h,
        body: JSON.stringify({ uri: url, placeActionType: 'APPOINTMENT', isPreferred: true })
      });
  }
  async benchmark(_db: PoolClient, _a: MerchantAccount, placeId: string): Promise<MerchantBenchmark> {
    const key = process.env.FSM_GOOGLE_PLACES_API_KEY;
    if (!key || !/^[-\w]{3,255}$/.test(placeId))
      throw new Error('Configure Google Places and supply the Google place ID.');
    const r = await read('https://places.googleapis.com/v1/places/' + encodeURIComponent(placeId), {
      headers: { 'x-goog-api-key': key, 'x-goog-fieldmask': 'id,displayName,rating,userRatingCount' }
    });
    if (!r.id || !Number.isFinite(r.rating) || !Number.isInteger(r.userRatingCount))
      throw new Error('The place has no review benchmark.');
    return { placeId: r.id, name: r.displayName?.text ?? r.id, score: r.rating, reviews: r.userRatingCount };
  }
}
export function merchantProvider(mode: string): MerchantProvider {
  if (mode === 'simulator' && process.env.NODE_ENV !== 'production') return new LocalMerchant();
  if (mode === 'production') return new GoogleMerchant();
  throw new Error('Unsupported merchant mode.');
}
