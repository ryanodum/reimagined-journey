import {t,translateError} from './locale';
import {SyncIssue} from '../../../packages/domains/src/field-sync-store';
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
let revoke: Promise<void> | undefined;
let clearing: Promise<void> | undefined;
let sessionVersion = 0;
let deadline = 0;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
const monotonicNow = () => globalThis.performance?.now() ?? Date.now();
type SessionTiming = { expiresAt: string; localExpiresAt?: number; monotonicDeadline?: number };
function localExpiry(saved: SessionTiming) {
  // Older cached sessions contain only the absolute server expiry.
  return saved.localExpiresAt ?? Date.parse(saved.expiresAt);
}
type SessionTokens = SessionTiming & { accessToken?: string; refreshToken?: string; refreshExpiresAt?: string; localRefreshExpiry?: number };
let tokens: SessionTokens | undefined;
let rotation: Promise<void> | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
const refreshRetryDelays = [5_000, 15_000, 30_000, 60_000] as const;
let refreshRetryIndex = 0;
let localOnline = true;
let offlineAuthPending = false;
const pendingListeners = new Set<(value: boolean) => void>();
function pending(value: boolean) {
  offlineAuthPending = value;
  for (const listener of pendingListeners) listener(value);
}
export function onOfflineAuthPending(listener: (value:boolean)=>void) {
  pendingListeners.add(listener);
  listener(offlineAuthPending);
  return () => { pendingListeners.delete(listener); };
}
export async function renewSessionIfDue() {
  if (tokens?.refreshExpiresAt && localExpiry(tokens) - Date.now() <= 300000) await refreshAccess();
}
export function setSessionOnline(value: boolean) {
  localOnline = value;
  if (value) void renewSessionIfDue().catch(()=>{});
}
function forgetTokens() {
  tokens = undefined;
  rotation = undefined;
  refreshRetryIndex = 0;
  clearTimeout(refreshTimer);
  pending(false);
}
function armExpiry(saved: SessionTiming) {
  clearTimeout(expiryTimer);
  if (tokens?.refreshExpiresAt) {
    const remaining = (tokens.localRefreshExpiry ?? Date.parse(tokens.refreshExpiresAt)) - Date.now();
    saved = {expiresAt: tokens.refreshExpiresAt, monotonicDeadline: monotonicNow() + remaining};
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if (localOnline) void refreshAccess().catch(()=>{});
      else pending(true);
    }, Math.max(0, localExpiry(tokens) - Date.now() - 300000));
    (refreshTimer as unknown as {unref?:()=>void}).unref?.();
  }
  deadline = saved.monotonicDeadline ?? monotonicNow() + (localExpiry(saved) - Date.now());
  const tick = () => {
    if (deadline <= monotonicNow()) void expireSession().catch(() => {});
    else {
      expiryTimer = setTimeout(tick, Math.min(2147483647, deadline - monotonicNow()));
      (expiryTimer as unknown as { unref?: () => void }).unref?.();
    }
  };
  tick();
}
export function enforceSessionExpiry() {
  if (deadline && deadline <= monotonicNow()) {
    void expireSession().catch(() => {});
    return true;
  }
  return reauthRequired;
}
type HandoffPrompt = () => Promise<boolean>;
let handoffPrompt: HandoffPrompt | undefined;
export function onOwnerHandoff(prompt: HandoffPrompt) {
  handoffPrompt = prompt;
  return () => {
    if (handoffPrompt === prompt) handoffPrompt = undefined;
  };
}
const local = /^http:\/\/(?:127\.0\.0\.1|localhost|10\.0\.2\.2)(?::\d+)?$/.test(base);
export function url(path: string) {
  if (web) return '/mobile-api' + path;
  if (!base.startsWith('https://') && !(__DEV__ && local))
    throw new Error(t("Configure a secure field API origin."));
  return base + path;
}
class SignInRequired extends Error {readonly code='UNAUTHENTICATED';}
let reauthRequired = false;
const expirationListeners = new Set<() => void>();
export function onSessionExpired(listener: () => void) {
  expirationListeners.add(listener);
  if (reauthRequired) listener();
  return () => { expirationListeners.delete(listener); };
}
export function sessionGeneration() { return sessionVersion; }
export async function expireSession(version=sessionVersion) {
  if (version!==sessionVersion) return;
  clearTimeout(expiryTimer);
  deadline = 0;
  sessionVersion++;
  bearer = undefined;
  forgetTokens();
  reauthRequired = true;
  for (const listener of expirationListeners) listener();
  if (web) { sessionStorage.removeItem(key+'.timing'); localStorage.setItem(key+'.expired','1'); }
  else await deleteNativeCredential();
  const owner = await previousOwner();
  if (owner) await savePresentation(owner, null);
}
export async function checkResponseSession(version:number,status:number) {
  if (status===401 && version===sessionVersion) {
    if (tokens?.refreshExpiresAt) {
      await refreshAccess();
      throw new TypeError(t('Session renewed. Retry this request.'));
    }
    await expireSession(version);
  }
  if (version!==sessionVersion) throw new SignInRequired(t('Your session has expired. Sign in again.'));
}
function storedTokens(data: SessionTokens) {
  const {accessToken, refreshToken, refreshExpiresAt, expiresAt} = data;
  const skew = localExpiry(data) - Date.parse(expiresAt);
  return {accessToken, refreshToken, refreshExpiresAt, expiresAt, localExpiresAt: localExpiry(data),
    localRefreshExpiry: refreshExpiresAt ? Date.parse(refreshExpiresAt) + skew : undefined};
}
// Serialize SecureStore mutations across slow native callbacks, owner changes and logout.
let credentialWrites: Promise<void> = Promise.resolve();
function mutateCredential(action:()=>Promise<void>) {
  const current = credentialWrites.then(action);
  credentialWrites = current.catch(()=>{});
  return current;
}
function deleteNativeCredential() {
  return mutateCredential(async()=>{await SecureStore.deleteItemAsync(key);});
}
async function persistTokens(data: SessionTokens, version = sessionVersion) {
  const stored = storedTokens(data);
  if (web) sessionStorage.setItem(key+'.timing', JSON.stringify(stored));
  else await mutateCredential(async()=>{
    if (version === sessionVersion)
      await SecureStore.setItemAsync(key, JSON.stringify(stored), {keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});
  });
  if (version !== sessionVersion) throw new SignInRequired();
  refreshRetryIndex = 0;
  tokens = stored;
  bearer = stored.accessToken;
}
async function loadTokens() {
  const version = sessionVersion;
  await credentialWrites;
  const raw = web ? sessionStorage.getItem(key+'.timing') : await SecureStore.getItemAsync(key);
  if (version!==sessionVersion) throw new SignInRequired();
  if (raw?.startsWith('{')) {
    tokens = JSON.parse(raw);
    bearer = tokens?.accessToken;
  } else {
    tokens = undefined;
    bearer = raw ?? undefined;
  }
}
function refreshAccess(discoveredWebCookie = false): Promise<void> {
  if (rotation) return rotation;
  const version = sessionVersion, previous = tokens;
  if (!previous?.refreshExpiresAt && !(web && discoveredWebCookie)) return Promise.resolve();
  const rotate = async () => {
    if (previous?.refreshExpiresAt && (previous.localRefreshExpiry ?? Date.parse(previous.refreshExpiresAt)) <= Date.now()) {
      await expireSession(version);
      throw new SignInRequired(t('Your session has expired. Sign in again.'));
    }
    try {
      if (!localOnline) throw new TypeError(t('Connection required'));
      const response = await fetch(url('/v1/session/refresh'), {
        method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify(web ? {} : {refreshToken:previous?.refreshToken}),
        credentials:web ? 'same-origin' : 'omit', signal:AbortSignal.timeout(12_000),
      });
      if (version!==sessionVersion) throw new SignInRequired();
      if (response.status===401) {
        await expireSession(version);
        throw new SignInRequired(t('Your session has expired. Sign in again.'));
      }
      if (!response.ok) throw new TypeError(t('Session renewal is temporarily unavailable.'));
      const data = await response.json() as SessionTokens;
      if (version!==sessionVersion) throw new SignInRequired();
      if (!data.refreshExpiresAt || !data.expiresAt || (!web && (!data.refreshToken || !data.accessToken)))
        throw new TypeError(t('The server returned an unreadable response.'));
      const serverNow = Date.parse(response.headers.get('date') ?? '');
      if (Number.isFinite(serverNow)) data.localExpiresAt = Date.now() + Date.parse(data.expiresAt) - serverNow;
      await persistTokens(data,version);
      if (version!==sessionVersion) throw new SignInRequired();
      armExpiry(data);
      pending(false);
    } catch (error) {
      if (version===sessionVersion && !(error instanceof SignInRequired)) {
        pending(true);
        clearTimeout(refreshTimer);
        if (localOnline) {
          const delay = refreshRetryDelays[refreshRetryIndex];
          refreshRetryIndex = Math.min(refreshRetryIndex + 1, refreshRetryDelays.length - 1);
          refreshTimer=setTimeout(()=>{void refreshAccess(discoveredWebCookie).catch(()=>{});},delay);
          (refreshTimer as unknown as {unref?:()=>void}).unref?.();
        }
      }
      throw error;
    }
  };
  const work = web && navigator.locks ? navigator.locks.request(key+'.rotation', rotate) : rotate();
  rotation = work.finally(()=>{if (version===sessionVersion) rotation=undefined;});
  return rotation;
}
export async function request<T>(
  path: string,
  method: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const login = path === '/v1/session/login' || path === '/v1/security/confirm-login';
  if (login) {
    await finishPendingWipe();
    if (revoke) await revoke;
  }
  const version = sessionVersion;
  if (web && !login && path !== '/v1/credential/recover' && localStorage.getItem(key + '.signed-out'))
    throw new SignInRequired(t('Your session has expired. Sign in again.'));
  const authenticated = !login && !path.startsWith('/v1/credential/');
  if (authenticated) await renewSessionIfDue();
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (!web && bearer) headers.authorization = 'Bearer ' + bearer;
  if (!web && ['/v1/session/login', '/v1/session/switch-location'].includes(path)) {
    const trust = await SecureStore.getItemAsync(key + '.device');
    if (trust) headers['x-fieldwork-device-trust'] = trust;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort);
  const timeout = setTimeout(abort, path.split('?')[0] === '/v1/field/snapshot' ? 60000 : 25000);
  try {
    const send = () => fetch(url(path), {
      signal: controller.signal,
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: web ? 'same-origin' : 'omit',
    });
    const sent = tokens;
    let response = await send();
    if (response.status===401 && authenticated && version===sessionVersion && tokens?.refreshExpiresAt) {
      if (sent===tokens) await refreshAccess();
      if (version!==sessionVersion) throw new SignInRequired();
      if (!web && bearer) headers.authorization='Bearer '+bearer;
      response = await send();
      // An endpoint may deny this credential even after successful renewal.
      await checkResponseSession(version, 0);
    } else await checkResponseSession(version, login ? 0 : response.status);
    let output;
    if (response.status !== 204) {
      try {
        output = await response.json();
      } catch {
        if (response.ok) throw new Error(t('The server returned an unreadable response.'));
      }
    }
    output ??= {};
    if (!response.ok) {
      throw new SyncIssue(
        response.status === 413 ? '413' : (output.error?.code ?? String(response.status)),
        login && response.status === 400 ? t('Check your sign-in information and try again.') :
        translateError(
          output.error?.message ?? 'The server could not complete this request.',
          output.error?.code ?? String(response.status),
        ),
      );
    }
    if (typeof output.expiresAt === 'string' && (login || path === '/v1/session/switch-location' || path === '/v1/field/session-expiry')) {
      const wall = Date.now();
      const server = Date.parse(output.serverNow ?? response.headers.get('date') ?? '');
      const ttl = Date.parse(output.expiresAt) - (Number.isFinite(server) ? server : wall);
      output.localExpiresAt = wall + (Number.isFinite(ttl) ? ttl : 0);
      output.monotonicDeadline = monotonicNow() + (Number.isFinite(ttl) ? ttl : 0);
    }
    return output as T;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}
function clear() {
  if (!clearing) clearing = clearLocal().finally(()=>{clearing=undefined;});
  return clearing;
}
export function onBrowserSignout(hideCustomerData: () => void, report: (error:unknown) => void) {
  if (!web) return;
  const listener=(event: StorageEvent)=>{
    if (event.key===key+'.expired' && event.newValue==='1') {
      void expireSession().catch(report);
    }
    if (event.key===key+'.owner' && event.oldValue && event.newValue && event.oldValue!==event.newValue) {
      sessionVersion++;
      forgetTokens();
      sessionStorage.removeItem(key+'.timing');
      sessionStorage.removeItem(key+'.viewer');
      hideCustomerData();
    }
    if (event.key===key+'.signed-out' && event.newValue==='1') {
      hideCustomerData();
      void clear().catch(report);
    }
  };
  window.addEventListener('storage',listener);
  return ()=>window.removeEventListener('storage',listener);
}
const wipeKey = key+'.pending-wipe';
async function pendingViewer() {
  return web ? localStorage.getItem(wipeKey) : SecureStore.getItemAsync(wipeKey);
}
async function finishPendingWipe() {
  if (clearing) await clearing;
  else if (await pendingViewer()) await clear();
}
async function clearLocal() {
  clearTimeout(expiryTimer);
  deadline = 0;
  sessionVersion++;
  bearer = undefined;
  forgetTokens();
  if (web) sessionStorage.removeItem(key+'.timing');
  if (web) localStorage.setItem(key+'.signed-out','1');
  const raw = web ? sessionStorage.getItem(key+'.viewer') : await SecureStore.getItemAsync(key+'.viewer');
  const pending=await pendingViewer();
  const viewer: StorageOwner | undefined = pending ? JSON.parse(pending) : raw ? JSON.parse(raw).viewer : await previousOwner() ?? undefined;
  if (viewer) {
    const scope=JSON.stringify({tenantId:viewer.tenantId,memberId:viewer.memberId});
    if (web) localStorage.setItem(wipeKey,scope);
    else await SecureStore.setItemAsync(wipeKey,scope,{keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});
  }
  if (web) {
    sessionStorage.removeItem(key+'.viewer');
  } else {
    await Promise.all([deleteNativeCredential(),SecureStore.deleteItemAsync(key+'.viewer')]);
  }
  await eraseCustomerData(viewer);
  if (web) {localStorage.removeItem(wipeKey);localStorage.removeItem(key+'.owner');localStorage.removeItem(key+'.expired');}
  else await SecureStore.deleteItemAsync(wipeKey);
}
async function eraseCustomerData(viewer?: StorageOwner) {
  if (viewer) await savePresentation(viewer,null);
  const {eraseFieldStorage}=await import('./field/local');
  const {erasePaymentIntents}=await import('./payment-intents');
  const {clearVehicle}=await import('./vehicle/driver');
  const {forgetLocation}=await import('./field/location-driver');
  if (web) for (const name of Object.keys(sessionStorage)) {
    if (name.startsWith('field-nav:')) sessionStorage.removeItem(name);
  }
  const results = await Promise.allSettled([eraseFieldStorage(viewer),erasePaymentIntents(viewer),clearVehicle(),forgetLocation()]);
  for (const result of results) if (result.status==='rejected') throw result.reason;

}
export interface Viewer {
  memberId: string;
  tenantId: string;
  roleKey: string;
  invitedLanguage?:'en'|'es'|null;
}
export type StorageOwner = Pick<Viewer,'tenantId'|'memberId'>;
async function loadViewer(){
 const viewer=await request<Viewer>('/v1/me','GET');
 const language=await request<{locale:'en'|'es'|null}>('/v1/session/invited-language','GET');
 return {...viewer,invitedLanguage:language.locale};
}
async function previousOwner(): Promise<StorageOwner | null> {
  const owner = web && localStorage.getItem(key+'.owner');
  if (owner) return JSON.parse(owner);
  const raw = web ? sessionStorage.getItem(key+'.viewer') : await SecureStore.getItemAsync(key+'.viewer');
  return raw ? JSON.parse(raw).viewer : null;
}
async function bindOwner(record: Viewer, confirmed = false) {
  const old = await previousOwner();
  if (old && (old.tenantId !== record.tenantId || old.memberId !== record.memberId)) {
    if (!confirmed) {
      const { fieldStorage } = await import('./field/local');
      const { pendingPaymentCount } = await import('./payment-intents');
      const { store } = await fieldStorage(old);
      const pending =
        (handoffPrompt ? await store.unsyncedCount() : (await store.queue(true)).length) +
        (await pendingPaymentCount(old));
      if (pending && !(await handoffPrompt?.())) {
        await expireSession();
        throw new Error(t('Sign back in as the previous worker to sync pending work.'));
      }
    }
    const pending = JSON.stringify({ tenantId: old.tenantId, memberId: old.memberId });
    if (web) localStorage.setItem(wipeKey, pending);
    else
      await SecureStore.setItemAsync(wipeKey, pending, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
    await eraseCustomerData(old);
    if (web) localStorage.removeItem(wipeKey);
    else await SecureStore.deleteItemAsync(wipeKey);
  }
  if (web)
    localStorage.setItem(
      key + '.owner',
      JSON.stringify({ tenantId: record.tenantId, memberId: record.memberId }),
    );
}
async function remembered() {
  const raw = web ? sessionStorage.getItem(key+'.viewer') : await SecureStore.getItemAsync(key+'.viewer');
  if (!raw || reauthRequired || clearing || (!web && !bearer)) return null;
  const saved = JSON.parse(raw) as SessionTiming & {viewer:Viewer};
  if ((tokens?.localRefreshExpiry ?? localExpiry(tokens ?? saved)) <= Date.now()) return null;
  if (web) {
    const owner = await previousOwner();
    if (!owner || owner.tenantId !== saved.viewer.tenantId || owner.memberId !== saved.viewer.memberId) return null;
  }
  return saved.viewer;
}
export async function restore() {
  await finishPendingWipe();
  const cached = web
    ? sessionStorage.getItem(key + '.viewer')
    : await SecureStore.getItemAsync(key + '.viewer');
  await loadTokens();
  if (cached) {
    const saved = JSON.parse(cached);
    if (!((tokens?.localRefreshExpiry ?? localExpiry(tokens ?? saved)) > Date.now())) {
      await expireSession();
      return null;
    }
    armExpiry(saved);
  }
  try {
    if (web && localStorage.getItem(key + '.signed-out')) {
      if (localStorage.getItem(key + '.revoke') && navigator.onLine) queueRevoke({});
      return null;
    }
    if (web && localStorage.getItem(key + '.expired')) {
      await expireSession();
      return null;
    }
    if (web && !tokens?.refreshExpiresAt) {
      const session = await request<{authenticated:boolean;refreshable?:boolean}>('/session','GET');
      if (session.refreshable) await refreshAccess(true);
      else if (!session.authenticated) {
        if (await previousOwner()) await expireSession();
        return null;
      }
    }
    if (!web) {
      if (!bearer) {
        if (await previousOwner()) await expireSession();
        return null;
      }
    }
    const record = await loadViewer();
    const previous = cached ? (JSON.parse(cached).viewer as StorageOwner) : null;
    const changed =
      !previous || previous.memberId !== record.memberId || previous.tenantId !== record.tenantId;
    if (changed) {
      const timing = await request<SessionTiming>('/v1/field/session-expiry', 'GET');
      await bindOwner(record);
      armExpiry(timing);
      if (enforceSessionExpiry()) return null;
      const saved = JSON.stringify({ viewer: record, expiresAt: timing.expiresAt, localExpiresAt: localExpiry(timing) });
      if (web) sessionStorage.setItem(key + '.viewer', saved);
      else
        await SecureStore.setItemAsync(key + '.viewer', saved, {
          keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
        });
    } else await bindOwner(record);
    return record;
  } catch (e) {
    if (e instanceof SignInRequired) return null;
    if (e instanceof TypeError || offlineAuthPending || (e instanceof Error && ['AbortError','TimeoutError'].includes(e.name))) {
      const saved = await remembered();
      if (saved) return saved;
    }
    throw e;
  }
}
// Background fence work may use an unlocked session without refreshing identity over the network.
export async function backgroundViewer() {
  if (clearing || reauthRequired || await pendingViewer()) return {state:'missing' as const};
  const raw = await SecureStore.getItemAsync(key + '.viewer');
  if (!raw) return { state: 'missing' as const };
  const saved = JSON.parse(raw) as { expiresAt: string; viewer: Viewer };
  await loadTokens();
  if (!((tokens?.localRefreshExpiry ?? localExpiry(tokens ?? saved)) > Date.now())) return { state: 'expired' as const };
  if (!bearer) return { state: 'expired' as const };
  return { state: 'active' as const, viewer: saved.viewer };
}
export function fieldUploadHeaders(){return !web&&bearer?{authorization:'Bearer '+bearer}:{} as Record<string,string>;}
export class SmsSignIn extends Error {handle:string;masked:string;constructor(handle:string,masked:string){super('Verify your sign-in by SMS.');this.handle=handle;this.masked=masked;}}
export async function confirmSmsLogin(handle:string,code:string,remember:boolean){const data=await request<{accessToken?:string;expiresAt:string;deviceProof?:string}>('/v1/security/confirm-login','POST',{handle,code,remember});if(!web&&data.deviceProof)await SecureStore.setItemAsync(key+'.device',data.deviceProof,{keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});return installSession(data);}
export type WorkspaceChoice = {id:string; displayName:string};
export class ChooseWorkspace extends Error {
  choices: WorkspaceChoice[];
  constructor(choices: WorkspaceChoice[]) { super('Choose your company'); this.choices = choices; }
}
function presentationKey(viewer: StorageOwner) {
  return key + '.presentation.' + viewer.tenantId + '.' + viewer.memberId;
}
export async function savedPresentation(viewer: Viewer) {
  const name = presentationKey(viewer);
  return web ? sessionStorage.getItem(name) : SecureStore.getItemAsync(name);
}
export async function savePresentation(viewer: StorageOwner, quoteId: string | null) {
  const name = presentationKey(viewer);
  if (web) {
    if (quoteId) sessionStorage.setItem(name, quoteId);
    else sessionStorage.removeItem(name);
  } else if (quoteId) {
    await SecureStore.setItemAsync(name, quoteId, {keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});
  } else await SecureStore.deleteItemAsync(name);
}
export function lastWorkspace() {
  return web ? Promise.resolve(localStorage.getItem(key+'.workspace')) : SecureStore.getItemAsync(key+'.workspace');
}
export async function rememberWorkspace(id:string) {
  if (web) localStorage.setItem(key+'.workspace',id);
  else await SecureStore.setItemAsync(key+'.workspace',id);
}
export async function login(tenantId: string | undefined, email: string, password: string) {
  const data = await request<{ accessToken?: string;expiresAt:string;requiresWorkspaceSelection?:boolean;workspaces?:WorkspaceChoice[];verificationRequired?:boolean;handle?:string;maskedPhone?:string }>('/v1/session/login', 'POST', {
    tenantId,
    email,
    password,
    deviceRef: 'fieldwork-' + Platform.OS,
  });
  if (data.requiresWorkspaceSelection && data.workspaces) throw new ChooseWorkspace(data.workspaces);
  if(data.verificationRequired&&data.handle)throw new SmsSignIn(data.handle,data.maskedPhone??'');
  return installSession(data);
}
function queueRevoke(headers: Record<string,string>) {
  if (revoke) return;
  const controller = new AbortController();
  const timeout = setTimeout(()=>controller.abort(),5000);
  revoke=fetch(url('/v1/session/logout'), {method:'POST',headers:{...headers,'content-type':'application/json'},body:'{}',
    credentials:web?'same-origin':'omit',signal:controller.signal}).then(response=>{
      if(web && (response.ok || response.status===401))localStorage.removeItem(key+'.revoke');
    }).catch(()=>{}).finally(()=>{clearTimeout(timeout);revoke=undefined;});
}
export class UnsyncedWork extends Error {
  readonly count: number;
  constructor(count: number) { super(`Discard ${count} unsynced field actions or drafts?`); this.count = count; }
}
async function guardUnsynced(confirmDiscardUnsynced: boolean) {
  const owner = await previousOwner();
  if (owner && !confirmDiscardUnsynced) {
    const {fieldStorage} = await import('./field/local');
    const {pendingPaymentCount} = await import('./payment-intents');
    const count = await (await fieldStorage(owner)).store.unsyncedCount() + await pendingPaymentCount(owner);
    if (count) throw new UnsyncedWork(count);
  }
}
export async function logout(confirmDiscardUnsynced = false) {
  await guardUnsynced(confirmDiscardUnsynced);
  const headers: Record<string,string> = {};
  if (!web && bearer) headers.authorization='Bearer '+bearer;
  if (web) localStorage.setItem(key+'.revoke','1');
  const erase = clear();
  queueRevoke(headers);
  await erase;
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
    if (issue.extensions?.code === 'CONFLICT') throw new QuoteConflict(translateError(issue.message, 'CONFLICT'));
    throw new SyncIssue(issue.extensions?.code ?? 'GRAPHQL',translateError(issue.message,issue.extensions?.code));
  }
  if (!response.data) throw new Error(t("No response received."));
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
  return t(e instanceof Error ? e.message : 'Unable to complete the request.');
}

async function installSession(
  data: SessionTokens & { viewer?: Viewer },
  confirmed = false,
) {
  sessionVersion++;
  forgetTokens();
  if (web) sessionStorage.removeItem(key+'.timing');
  if (!web) {
    if (!data.accessToken) throw new Error(t('Missing session credential.'));
    // Disconnect the old credential before switching the cached viewer on disk.
    await deleteNativeCredential();
    bearer = data.accessToken;
  }
  if (web) {
    localStorage.removeItem(key + '.signed-out');
    localStorage.removeItem(key + '.revoke');
  }
  clearTimeout(expiryTimer);
  deadline = 0;
  // A process restart during incoming-owner authentication must return to the lock screen.
  if (web) localStorage.setItem(key + '.expired', '1');
  const record = data.viewer ?? (await loadViewer());
  await bindOwner(record, confirmed);
  reauthRequired = false;
  sessionVersion++;
  const saved = JSON.stringify({ viewer: record, expiresAt: data.expiresAt, localExpiresAt: localExpiry(data) });
  if (web) {
    sessionStorage.setItem(key + '.viewer', saved);
    localStorage.removeItem(key + '.expired');
  } else {
    await SecureStore.setItemAsync(key + '.viewer', saved, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  }
  await persistTokens(data);
  armExpiry(data);
  if (enforceSessionExpiry()) throw new SignInRequired(t('Your session has expired. Sign in again.'));
  return record;
}
export async function switchLocation(tenantId:string, {confirmDiscardUnsynced = false} = {}){
  await guardUnsynced(confirmDiscardUnsynced);
  const data=await request<{accessToken?:string;expiresAt:string;viewer:Viewer;requiresWorkspaceSelection?:boolean;workspaces?:WorkspaceChoice[];verificationRequired?:boolean;handle?:string;maskedPhone?:string}>('/v1/session/switch-location','POST',{tenantId});
  if (data.requiresWorkspaceSelection && data.workspaces) throw new ChooseWorkspace(data.workspaces);
  if(data.verificationRequired&&data.handle)throw new SmsSignIn(data.handle,data.maskedPhone??'');
  return installSession(data, confirmDiscardUnsynced);
}
