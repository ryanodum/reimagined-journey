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
  sessionVersion++;
  bearer = undefined;
  reauthRequired = true;
  for (const listener of expirationListeners) listener();
  if (web) localStorage.setItem(key+'.expired','1');
  else await SecureStore.deleteItemAsync(key);
}
export async function checkResponseSession(version:number,status:number) {
  if (status===401) await expireSession(version);
  if (version!==sessionVersion) throw new SignInRequired(t('Your session has expired. Sign in again.'));
}
export async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
  const login = path === '/v1/session/login' || path === '/v1/security/confirm-login';
  if (login) {
    await finishPendingWipe();
    if (revoke) await revoke;
  }
  const version = sessionVersion;
  if (web && !login && localStorage.getItem(key+'.signed-out')) throw new SignInRequired(t('Your session has expired. Sign in again.'));
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (!web && bearer) headers.authorization = 'Bearer ' + bearer;
  if(!web&&['/v1/session/login','/v1/session/switch-location'].includes(path)){const trust=await SecureStore.getItemAsync(key+'.device');if(trust)headers['x-fieldwork-device-trust']=trust;}
  const response = await fetch(url(path), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: web ? 'same-origin' : 'omit',
  });
  await checkResponseSession(version, login ? 0 : response.status);
  const output = response.status === 204 ? {} : await response.json();
  if (!response.ok) {
    throw new SyncIssue(output.error?.code??String(response.status),translateError(output.error?.message??"The server could not complete this request.",output.error?.code??String(response.status)));
  }
  return output as T;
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
  sessionVersion++;
  bearer = undefined;
  if (web) localStorage.setItem(key+'.signed-out','1');
  const raw = web ? sessionStorage.getItem(key+'.viewer') : await SecureStore.getItemAsync(key+'.viewer');
  const pending=await pendingViewer();
  const viewer: StorageOwner | undefined = raw ? JSON.parse(raw).viewer : pending ? JSON.parse(pending) : await previousOwner() ?? undefined;
  if (viewer) {
    const scope=JSON.stringify({tenantId:viewer.tenantId,memberId:viewer.memberId});
    if (web) localStorage.setItem(wipeKey,scope);
    else await SecureStore.setItemAsync(wipeKey,scope,{keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});
  }
  if (web) {
    sessionStorage.removeItem(key+'.viewer');
    for (const name of Object.keys(sessionStorage)) if (name.startsWith('field-nav:')) sessionStorage.removeItem(name);
  } else {
    await Promise.all([SecureStore.deleteItemAsync(key),SecureStore.deleteItemAsync(key+'.viewer')]);
  }
  await eraseCustomerData(viewer);
  if (web) {localStorage.removeItem(wipeKey);localStorage.removeItem(key+'.owner');localStorage.removeItem(key+'.expired');}
  else await SecureStore.deleteItemAsync(wipeKey);
}
async function eraseCustomerData(viewer?: StorageOwner) {
  const {eraseFieldStorage}=await import('./field/local');
  const {erasePaymentIntents}=await import('./payment-intents');
  const {clearVehicle}=await import('./vehicle/driver');
  const {forgetLocation}=await import('./field/location-driver');
  await Promise.all([eraseFieldStorage(viewer),erasePaymentIntents(viewer),clearVehicle(),forgetLocation()]);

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
async function bindOwner(record: Viewer) {
  const old = await previousOwner();
  if (old && (old.tenantId !== record.tenantId || old.memberId !== record.memberId)) {
    const pending=JSON.stringify({tenantId:old.tenantId,memberId:old.memberId});
    if (web) localStorage.setItem(wipeKey,pending);
    else await SecureStore.setItemAsync(wipeKey,pending,{keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});
    await eraseCustomerData(old);
    if (web) localStorage.removeItem(wipeKey); else await SecureStore.deleteItemAsync(wipeKey);
  }
  if (web) localStorage.setItem(key+'.owner', JSON.stringify({tenantId:record.tenantId,memberId:record.memberId}));
}
async function remembered(){const raw=web?sessionStorage.getItem(key+'.viewer'):await SecureStore.getItemAsync(key+'.viewer');if(!raw)return null;const value=JSON.parse(raw) as {expiresAt:string;viewer:Viewer};return Date.parse(value.expiresAt)>Date.now()?value.viewer:null;}
export async function restore(){
 await finishPendingWipe();
 try{if(web&&localStorage.getItem(key+'.signed-out')){
   if(localStorage.getItem(key+'.revoke')&&navigator.onLine)queueRevoke({});
   return null;
 }
 if(web && localStorage.getItem(key+'.expired')) {await expireSession();return null;}
 if(web&&!(await request<{authenticated:boolean}>('/session','GET')).authenticated){if(await previousOwner()) await expireSession();return null;}
 if(!web){bearer=(await SecureStore.getItemAsync(key))??undefined;if(!bearer){if(await previousOwner()) await expireSession();return null;}}
 const record=await loadViewer();
 await bindOwner(record);
 return record;
 }catch(e){if(e instanceof SignInRequired)return null;if(e instanceof TypeError){const saved=await remembered();if(saved)return saved;}throw e;}
}
export function fieldUploadHeaders(){return !web&&bearer?{authorization:'Bearer '+bearer}:{} as Record<string,string>;}
export class SmsSignIn extends Error {handle:string;masked:string;constructor(handle:string,masked:string){super('Verify your sign-in by SMS.');this.handle=handle;this.masked=masked;}}
export async function confirmSmsLogin(handle:string,code:string,remember:boolean){const data=await request<{accessToken?:string;expiresAt:string;deviceProof?:string}>('/v1/security/confirm-login','POST',{handle,code,remember});if(!web&&data.deviceProof)await SecureStore.setItemAsync(key+'.device',data.deviceProof,{keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});return installSession(data);}
export async function login(tenantId: string, email: string, password: string) {
  const data = await request<{ accessToken?: string;expiresAt:string;verificationRequired?:boolean;handle?:string;maskedPhone?:string }>('/v1/session/login', 'POST', {
    tenantId,
    email,
    password,
    deviceRef: 'fieldwork-' + Platform.OS,
  });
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
    throw new Error(translateError(issue.message,issue.extensions?.code));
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

async function installSession(data:{accessToken?:string;expiresAt:string;viewer?:Viewer}){
  sessionVersion++;
  if (!web) {
    if (!data.accessToken) throw new Error(t("Missing session credential."));
    // Disconnect the old credential before switching the cached viewer on disk.
    await SecureStore.deleteItemAsync(key);
    bearer = data.accessToken;
  }
  if(web){localStorage.removeItem(key+'.signed-out');localStorage.removeItem(key+'.revoke');}
  const record=data.viewer??await loadViewer();
  await bindOwner(record);
  reauthRequired = false;
  sessionVersion++;
  const saved=JSON.stringify({viewer:record,expiresAt:data.expiresAt});
  if(web) {
    sessionStorage.setItem(key+'.viewer',saved);
    localStorage.removeItem(key+'.expired');
  } else {
    await SecureStore.setItemAsync(key+'.viewer',saved,{keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});
    await SecureStore.setItemAsync(key,data.accessToken!,{keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});
  }
  return record;
}
export async function switchLocation(tenantId:string, {confirmDiscardUnsynced = false} = {}){
  await guardUnsynced(confirmDiscardUnsynced);
  const data=await request<{accessToken?:string;expiresAt:string;viewer:Viewer;verificationRequired?:boolean;handle?:string;maskedPhone?:string}>('/v1/session/switch-location','POST',{tenantId});
  if(data.verificationRequired&&data.handle)throw new SmsSignIn(data.handle,data.maskedPhone??'');
  return installSession(data);
}
