import type { PoolClient } from 'pg';
import { createHash, randomBytes } from 'node:crypto';
export type SocialDriver = 'meta' | 'google';
export type SocialChannel = 'facebook' | 'instagram' | 'google_business';
export interface SocialGrant {
  channel: SocialChannel;
  name: string;
  objectId: string;
  access: string;
  refresh?: string;
  reviewUrl?: string;
}
export interface SocialMessage {
  tenantId: string;
  id: string;
  channel: SocialChannel;
  objectId: string;
  body: string;
  photos: { id: string; url: string }[];
}
export interface SocialProvider {
  mode: 'simulator' | 'production';
  authorize(driver: SocialDriver, state: string): string;
  exchange(
    db: PoolClient,
    tenantId: string,
    consentId: string,
    driver: SocialDriver,
    code: string
  ): Promise<SocialGrant[]>;
  publish(db: PoolClient, message: SocialMessage, grant: SocialGrant): Promise<string>;
}
function redirectUri() {
  const origin = process.env.FSM_WEB_ORIGIN ?? 'http://127.0.0.1:3100';
  const url = new URL('/marketing/connect', origin);
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:')
    throw new Error('Use an HTTPS marketing callback.');
  return url.href;
}
export const socialHash = (s: string) => createHash('sha256').update(s).digest();
export class LocalSocialProvider implements SocialProvider {
  mode = 'simulator' as const;
  authorize(driver: SocialDriver, state: string) {
    const link = new URL(redirectUri());
    link.searchParams.set('state', state);
    link.searchParams.set('simulate', driver);
    return link.href;
  }
  async consent(db: PoolClient, t: string, consentId: string) {
    const code = randomBytes(32).toString('base64url');
    await db.query(
      'INSERT INTO social_sim_codes(tenant_id,id,code_digest) VALUES($1,$2,$3) ON CONFLICT(tenant_id,id) DO UPDATE SET code_digest=excluded.code_digest',
      [t, consentId, socialHash(code)]
    );
    return code;
  }
  async exchange(
    db: PoolClient,
    t: string,
    id: string,
    driver: SocialDriver,
    code: string
  ): Promise<SocialGrant[]> {
    if (
      !(
        await db.query('SELECT 1 FROM social_sim_codes WHERE tenant_id=$1 AND id=$2 AND code_digest=$3', [
          t,
          id,
          socialHash(code)
        ])
      ).rowCount
    )
      throw new Error('Invalid local consent code.');
    const name = (
      await db.query<{ display_name: string }>('SELECT display_name FROM tenants WHERE id=$1', [t])
    ).rows[0].display_name;
    return (driver === 'meta' ? ['facebook', 'instagram'] : ['google_business']).map((ch) => ({
      channel: ch as SocialChannel,
      name: name + ' · ' + ch,
      objectId: ch + '-' + t,
      access: 'local/' + id
    }));
  }
  async publish(db: PoolClient, m: SocialMessage, g: SocialGrant) {
    if (
      !g.access.startsWith('local/') ||
      g.objectId !== m.objectId ||
      (m.channel === 'instagram' && !m.photos.length)
    )
      throw new Error('Publication is unavailable for this account or image selection.');
    const ref = 'local/' + m.channel + '/' + m.id;
    await db.query(
      'INSERT INTO social_sim_publications(tenant_id,id,channel,body,asset_ids,public_ref) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
      [m.tenantId, m.id, m.channel, m.body, m.photos.map((x) => x.id), ref]
    );
    return ref;
  }
}
function config(driver: SocialDriver) {
  const id = driver === 'meta' ? process.env.FSM_META_APP_ID : process.env.FSM_GOOGLE_SOCIAL_CLIENT_ID,
    secret =
      driver === 'meta' ? process.env.FSM_META_APP_SECRET : process.env.FSM_GOOGLE_SOCIAL_CLIENT_SECRET;
  if (!id || !secret) throw new Error('Configure the provider OAuth client credentials.');
  return { id, secret };
}
function version() {
  const v = process.env.FSM_META_GRAPH_VERSION ?? 'v23.0';
  if (!/^v\d{1,3}\.\d+$/.test(v)) throw new Error('Invalid Meta Graph version.');
  return v;
}
const graph = () => 'https://graph.facebook.com/' + version() + '/';
async function read(url: string, options: RequestInit = {}) {
  const r = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('Social provider returned HTTP ' + r.status);
  return r.json();
}
function guardedId(x: unknown): string {
  if (typeof x !== 'string' || !/^\d{1,64}$/.test(x))
    throw new Error('The provider returned an invalid resource identifier.');
  return x;
}
const auth = (token: string) => ({ authorization: 'Bearer ' + token });
async function token(driver: SocialDriver, params: Record<string, string>) {
  const cfg = config(driver),
    url = driver === 'google' ? 'https://oauth2.googleapis.com/token' : graph() + 'oauth/access_token';
  const result = await read(url, {
    method: 'POST',
    body: new URLSearchParams({ ...params, client_id: cfg.id, client_secret: cfg.secret })
  });
  if (typeof result.access_token !== 'string' || !result.access_token.length)
    throw new Error('No provider access token returned.');
  return result as { access_token: string; refresh_token?: string };
}
export class RemoteSocialProvider implements SocialProvider {
  mode = 'production' as const;
  authorize(driver: SocialDriver, state: string) {
    const url = new URL(
      driver === 'meta'
        ? 'https://www.facebook.com/' + version() + '/dialog/oauth'
        : 'https://accounts.google.com/o/oauth2/v2/auth'
    );
    const params: Record<string, string> = {
      client_id: config(driver).id,
      scope:
        driver === 'meta'
          ? 'pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish,business_management'
          : 'https://www.googleapis.com/auth/business.manage',
      redirect_uri: redirectUri(),
      state,
      response_type: 'code'
    };
    if (driver === 'google') {
      params.access_type = 'offline';
      params.prompt = 'consent';
    }
    url.search = new URLSearchParams(params).toString();
    return url.href;
  }
  async exchange(
    _db: PoolClient,
    _tenant: string,
    _id: string,
    driver: SocialDriver,
    code: string
  ): Promise<SocialGrant[]> {
    const first = await token(driver, {
        grant_type: 'authorization_code',
        redirect_uri: redirectUri(),
        code
      }),
      out: SocialGrant[] = [];
    if (driver === 'meta') {
      const durable = await token('meta', {
        grant_type: 'fb_exchange_token',
        fb_exchange_token: first.access_token
      });
      let after: string | undefined;
      do {
        const url = new URL(graph() + 'me/accounts');
        url.searchParams.set('fields', 'id,name,access_token,instagram_business_account{id,username},tasks');
        url.searchParams.set('limit', '100');
        if (after) url.searchParams.set('after', after);
        const result = await read(url.href, { headers: auth(durable.access_token) });
        for (const page of result.data ?? []) {
          if (
            typeof page.access_token !== 'string' ||
            !page.tasks?.some((s: string) => ['CREATE_CONTENT', 'MANAGE'].includes(s))
          )
            continue;
          out.push({
            channel: 'facebook',
            objectId: guardedId(page.id),
            name: String(page.name).slice(0, 240),
            access: page.access_token
          });
          if (page.instagram_business_account)
            out.push({
              channel: 'instagram',
              objectId: guardedId(page.instagram_business_account.id),
              name: String(page.instagram_business_account.username ?? page.name).slice(0, 240),
              access: page.access_token
            });
        }
        after = result.paging?.next ? result.paging.cursors?.after : undefined;
      } while (after && out.length < 1000);
    } else {
      if (!first.refresh_token) throw new Error('Google must grant offline account access.');
      let page: string | undefined;
      do {
        const acct = new URL('https://mybusinessaccountmanagement.googleapis.com/v1/accounts');
        if (page) acct.searchParams.set('pageToken', page);
        const list = await read(acct.href, { headers: auth(first.access_token) });
        for (const account of list.accounts ?? []) {
          if (!/^accounts\/\d+$/.test(account.name)) continue;
          let locPage: string | undefined;
          do {
            const loc = new URL(
              'https://mybusinessbusinessinformation.googleapis.com/v1/' + account.name + '/locations'
            );
            loc.searchParams.set('readMask', 'name,title,metadata');
            loc.searchParams.set('pageSize', '100');
            if (locPage) loc.searchParams.set('pageToken', locPage);
            const result = await read(loc.href, { headers: auth(first.access_token) });
            for (const location of result.locations ?? []) {
              if (!/^locations\/\d+$/.test(location.name)) continue;
              const verified = await read(
                'https://mybusinessverifications.googleapis.com/v1/' +
                  location.name +
                  '/VoiceOfMerchantState',
                { headers: auth(first.access_token) }
              );
              if (!verified.hasVoiceOfMerchant) continue;
              out.push({
                channel: 'google_business',
                objectId: account.name + '/' + location.name,
                name: String(location.title).slice(0, 240),
                access: first.access_token,
                refresh: first.refresh_token,
                reviewUrl: location.metadata?.newReviewUri
              });
            }
            locPage = result.nextPageToken;
          } while (locPage && out.length < 1000);
        }
        page = list.nextPageToken;
      } while (page && out.length < 1000);
    }
    if (!out.length) throw new Error('No authorized publishing destinations are available.');
    return out;
  }
  async publish(_db: PoolClient, m: SocialMessage, g: SocialGrant) {
    if (m.channel !== g.channel || m.objectId !== g.objectId) throw new Error('Publication grant mismatch.');
    if (m.channel === 'google_business') {
      if (!/^accounts\/\d+\/locations\/\d+$/.test(g.objectId) || !g.refresh)
        throw new Error('Invalid Google publishing grant.');
      const bearer = await token('google', { grant_type: 'refresh_token', refresh_token: g.refresh });
      const result = await read('https://mybusiness.googleapis.com/v4/' + g.objectId + '/localPosts', {
        method: 'POST',
        headers: { ...auth(bearer.access_token), 'content-type': 'application/json' },
        body: JSON.stringify({
          languageCode: 'en-US',
          summary: m.body,
          topicType: 'STANDARD',
          ...(m.photos.length
            ? { media: m.photos.map((p) => ({ mediaFormat: 'PHOTO', sourceUrl: p.url })) }
            : {})
        })
      });
      if (typeof result.name !== 'string') throw new Error('Google did not return a post receipt.');
      return result.name;
    }
    const root = graph() + guardedId(g.objectId) + '/',
      headers = auth(g.access),
      send = (path: string, data: Record<string, string>) =>
        read(root + path, { method: 'POST', headers, body: new URLSearchParams(data) });
    if (m.channel === 'facebook') {
      const params: Record<string, string> = { message: m.body };
      for (const [i, photo] of m.photos.entries()) {
        const file = await send('photos', { url: photo.url, published: 'false' });
        params['attached_media[' + i + ']'] = JSON.stringify({ media_fbid: guardedId(file.id) });
      }
      const ref = (await send('feed', params)).id;
      if (typeof ref !== 'string' || !/^\d{1,64}(?:_\d{1,64})?$/.test(ref))
        throw new Error('Facebook did not return a post receipt.');
      return ref;
    }
    if (!m.photos.length) throw new Error('Instagram requires a photo.');
    const photos: string[] = [];
    for (const p of m.photos)
      photos.push(
        guardedId(
          (
            await send(
              'media',
              m.photos.length === 1
                ? { image_url: p.url, caption: m.body }
                : { image_url: p.url, is_carousel_item: 'true' }
            )
          ).id
        )
      );
    const creation =
      m.photos.length === 1
        ? photos[0]
        : guardedId(
            (await send('media', { media_type: 'CAROUSEL', children: photos.join(','), caption: m.body })).id
          );
    for (let i = 0; i < 15; i++) {
      const status = await read(graph() + creation + '?fields=status_code', { headers });
      if (status.status_code === 'FINISHED')
        return guardedId((await send('media_publish', { creation_id: creation })).id);
      if (['ERROR', 'EXPIRED', 'PUBLISHED'].includes(status.status_code)) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('Instagram did not confirm that its media container is ready.');
  }
}
export function socialProvider(): SocialProvider {
  const mode =
    process.env.FSM_SOCIAL_MODE ?? (process.env.NODE_ENV === 'production' ? 'production' : 'simulator');
  if (mode === 'production') return new RemoteSocialProvider();
  if (mode === 'simulator' && process.env.NODE_ENV !== 'production') return new LocalSocialProvider();
  throw new Error('Configure a supported social provider mode.');
}
