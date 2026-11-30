export const staffCookie = 'fieldwork_staff';
export const graphPath = '/api/graphql/2026-11-01';

export function apiOrigin() {
  const value = process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000';
  const url = new URL(value);
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw new Error('FSM_API_ORIGIN must be an HTTP origin.');
  }
  return url.origin;
}
