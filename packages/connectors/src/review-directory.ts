import type { PoolClient } from 'pg';
export interface ReviewLocation {
  locationId: string;
  title: string;
  verified: boolean;
  reviewUrl: string;
}
export interface ReviewDirectory {
  lookup(db: PoolClient, tenantId: string, locationId: string): Promise<ReviewLocation>;
}
export function retentionOrigin() {
  const value =
      process.env.FSM_RETENTION_PUBLIC_ORIGIN ??
      process.env.FSM_API_ORIGIN ??
      'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000),
    url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' &&
      (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || process.env.NODE_ENV === 'production'))
  )
    throw new Error('Configure the retention HTTPS API origin.');
  return url.origin;
}
export class SimulatedReviewDirectory implements ReviewDirectory {
  async lookup(db: PoolClient, t: string, location: string) {
    if (location === 'local-main')
      await db.query(
        "INSERT INTO retention_sim_locations(tenant_id,location_id,title,verified) SELECT id,'local-main',display_name,true FROM tenants WHERE id=$1 ON CONFLICT DO NOTHING",
        [t]
      );
    const row = (
      await db.query(
        'SELECT title,verified FROM retention_sim_locations WHERE tenant_id=$1 AND location_id=$2',
        [t, location]
      )
    ).rows[0];
    if (!row) throw new Error('Unknown Google listing in this simulation.');
    return {
      locationId: location,
      title: row.title,
      verified: row.verified,
      reviewUrl: retentionOrigin() + '/r/google-listing/' + t + '/' + encodeURIComponent(location)
    };
  }
}
export class GoogleReviewDirectory implements ReviewDirectory {
  async lookup(_db: PoolClient, t: string, location: string) {
    if (!/^\d{1,30}$/.test(location)) throw new Error('Use the Google Business location resource ID.');
    const config = JSON.parse(process.env.FSM_GOOGLE_BUSINESS_ACCOUNTS ?? '{}')[t] as
      | { clientId: string; clientSecret: string; refreshToken: string }
      | undefined;
    if (!config?.clientId || !config.clientSecret || !config.refreshToken)
      throw new Error('Google Business credentials unavailable.');
    const token = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: config.refreshToken,
        grant_type: 'refresh_token'
      })
    });
    if (!token.ok) throw new Error('Google authorization refresh failed.');
    const { access_token } = (await token.json()) as { access_token?: string };
    if (!access_token) throw new Error('Google authorization is incomplete.');
    const request = {
      headers: { authorization: 'Bearer ' + access_token },
      redirect: 'error' as const,
      signal: AbortSignal.timeout(8000)
    };
    const [info, voice] = await Promise.all([
      fetch(
        'https://mybusinessbusinessinformation.googleapis.com/v1/locations/' +
          location +
          '?readMask=title,metadata',
        request
      ),
      fetch(
        'https://mybusinessverifications.googleapis.com/v1/locations/' + location + '/VoiceOfMerchantState',
        request
      )
    ]);
    if (!info.ok || !voice.ok) throw new Error('The connected account cannot inspect this listing.');
    const profile = (await info.json()) as {
        title: string;
        metadata?: { newReviewUri?: string; placeId?: string };
      },
      state = (await voice.json()) as { hasVoiceOfMerchant: boolean };
    const url =
      profile.metadata?.newReviewUri ??
      (profile.metadata?.placeId
        ? 'https://search.google.com/local/writereview?placeid=' +
          encodeURIComponent(profile.metadata.placeId)
        : '');
    if (!url || new URL(url).protocol !== 'https:') throw new Error('Google did not return a review link.');
    return {
      locationId: location,
      title: profile.title,
      reviewUrl: url,
      verified: state.hasVoiceOfMerchant === true
    };
  }
}
export function reviewDirectory(): ReviewDirectory {
  const mode = process.env.FSM_GOOGLE_BUSINESS_MODE ?? 'simulator';
  if (mode === 'production') return new GoogleReviewDirectory();
  if (mode === 'simulator' && process.env.NODE_ENV !== 'production') return new SimulatedReviewDirectory();
  throw new Error('Select a configured Google Business mode.');
}
