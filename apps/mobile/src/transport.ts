import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { pickAndSend } from './upload';
const web = Platform.OS === 'web';
const base = (
  process.env.EXPO_PUBLIC_FSM_API_ORIGIN ??
  (Platform.OS === 'android' ? 'http://10.0.2.2:4000' : 'http://127.0.0.1:4000')
).replace(/\/$/, '');
const key = 'com.fieldwork.fsm.access';
let bearer: string | undefined;
const local = /^http:\/\/(?:127\.0\.0\.1|localhost|10\.0\.2\.2)(?::\d+)?$/.test(base);
function url(path: string) {
  if (web) return '/mobile-api' + path;
  if (!base.startsWith('https://') && !(__DEV__ && local))
    throw new Error('Configure a secure field API origin.');
  return base + path;
}
class SignInRequired extends Error {}
async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (!web && bearer) headers.authorization = 'Bearer ' + bearer;
  const response = await fetch(url(path), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: web ? 'same-origin' : 'omit',
  });
  const output = response.status === 204 ? {} : await response.json();
  if (!response.ok) {
    if (response.status === 401 && !path.endsWith('/login')) {
      await clear();
      throw new SignInRequired('Your session has expired. Sign in again.');
    }
    throw new Error(output.error?.message ?? 'The server could not complete this request.');
  }
  return output as T;
}
async function clear() {
  bearer = undefined;
  if (!web) await SecureStore.deleteItemAsync(key);
}
export interface Viewer {
  memberId: string;
  tenantId: string;
  roleKey: string;
}
export async function restore() {
  if (web && !(await request<{ authenticated: boolean }>('/session', 'GET')).authenticated) return null;
  if (!web) {
    bearer = (await SecureStore.getItemAsync(key)) ?? undefined;
    if (!bearer) return null;
  }
  try {
    return await request<Viewer>('/v1/me', 'GET');
  } catch (e) {
    if (e instanceof SignInRequired) return null;
    throw e;
  }
}
export async function login(tenantId: string, email: string, password: string) {
  const data = await request<{ accessToken?: string }>('/v1/session/login', 'POST', {
    tenantId,
    email,
    password,
    deviceRef: 'fieldwork-' + Platform.OS,
  });
  if (!web) {
    if (!data.accessToken) throw new Error('Missing session credential.');
    await SecureStore.setItemAsync(key, data.accessToken, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    bearer = data.accessToken;
  }
  return request<Viewer>('/v1/me', 'GET');
}
export async function logout() {
  try {
    await request('/v1/session/logout', 'POST', {});
  } finally {
    await clear();
  }
}
export class QuoteConflict extends Error {}
export async function graph<T>(query: string, variables: Record<string, unknown> = {}) {
  const response = await request<{ data?: T; errors?: { message: string; extensions?: { code: string } }[] }>(
    '/api/graphql/2026-11-01',
    'POST',
    { query, variables }
  );
  if (response.errors?.length) {
    const issue = response.errors[0];
    if (issue.extensions?.code === 'CONFLICT') throw new QuoteConflict(issue.message);
    throw new Error(issue.message);
  }
  if (!response.data) throw new Error('No response received.');
  return response.data;
}
export type MediaKind = 'line' | 'gallery' | 'intro' | 'attachment';
export function imageSource(quoteId: string, assetId: string, documentLogo = false) {
  const uri = url('/v1/quotes/' + quoteId + (documentLogo ? '/document-logo' : '/media/' + assetId));
  return web ? { uri } : { uri, headers: { authorization: 'Bearer ' + bearer } };
}
export function upload(quoteId: string, kind: MediaKind) {
  return pickAndSend(url('/v1/quotes/' + quoteId + '/media/' + kind), kind, web ? undefined : bearer);
}
export function describe(e: unknown) {
  return e instanceof Error ? e.message : 'Unable to complete the request.';
}
