export function requireHubOrigin(options?: {
  production?: boolean;
  message?: string;
  onError?: (message: string) => never;
}): URL {
  const production = Boolean(options?.production) || process.env.NODE_ENV === 'production';
  const message = options?.message ?? 'Configure FSM_HUB_ORIGIN with an HTTPS Client Hub origin.';
  function fail(msg = message): never {
    if (options?.onError) options.onError(msg);
    throw new Error(msg);
  }
  const raw = (process.env.FSM_HUB_ORIGIN || process.env.FSM_PORTAL_ORIGIN || '').trim();
  if (!raw && production) fail();
  let url: URL;
  try {
    url = new URL(raw || 'http://127.0.0.1:3102');
  } catch {
    return fail();
  }
  const isLocalHttp =
    url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    (production ? url.protocol !== 'https:' : url.protocol !== 'https:' && !isLocalHttp)
  )
    fail();
  return new URL(url.origin);
}
