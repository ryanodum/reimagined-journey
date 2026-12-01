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
const local = /^http:\/\/(?:127\.0\.0\.1|localhost|10\.0\.2\.2)(?::\d+)?$/.test(base);
export function url(path: string) {
  if (web) return '/mobile-api' + path;
  if (!base.startsWith('https://') && !(__DEV__ && local))
    throw new Error(t("Configure a secure field API origin."));
  return base + path;
}
class SignInRequired extends Error {readonly code='UNAUTHENTICATED';}
export async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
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
  const output = response.status === 204 ? {} : await response.json();
  if (!response.ok) {
    if (response.status === 401 && !path.endsWith('/login')) {
      await clear();
      throw new SignInRequired(t('Your session has expired. Sign in again.'));
    }
    throw new SyncIssue(output.error?.code??String(response.status),translateError(output.error?.message??"The server could not complete this request.",output.error?.code??String(response.status)));
  }
  return output as T;
}
async function clear() {
  const {clearVehicle}=await import('./vehicle/driver');
  await clearVehicle().catch(()=>{});
  bearer = undefined;
  const {forgetLocation}=await import('./field/location-driver');
  await forgetLocation().catch(()=>{});
  if(web)sessionStorage.removeItem(key+'.viewer');else {await SecureStore.deleteItemAsync(key);await SecureStore.deleteItemAsync(key+'.viewer');}
}
export interface Viewer {
  memberId: string;
  tenantId: string;
  roleKey: string;
  invitedLanguage?:'en'|'es'|null;
}
async function loadViewer(){
 const viewer=await request<Viewer>('/v1/me','GET');
 const language=await request<{locale:'en'|'es'|null}>('/v1/session/invited-language','GET');
 return {...viewer,invitedLanguage:language.locale};
}
async function remembered(){const raw=web?sessionStorage.getItem(key+'.viewer'):await SecureStore.getItemAsync(key+'.viewer');if(!raw)return null;const value=JSON.parse(raw) as {expiresAt:string;viewer:Viewer};return Date.parse(value.expiresAt)>Date.now()?value.viewer:null;}
export async function restore(){
 try{if(web&&!(await request<{authenticated:boolean}>('/session','GET')).authenticated){await clear();return null;}
 if(!web){bearer=(await SecureStore.getItemAsync(key))??undefined;if(!bearer)return null;}
 return await loadViewer();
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
  if (!web) {
    if (!data.accessToken) throw new Error(t("Missing session credential."));
    await SecureStore.setItemAsync(key, data.accessToken, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    bearer = data.accessToken;
  }
  const record=data.viewer??await loadViewer();
  const saved=JSON.stringify({viewer:record,expiresAt:data.expiresAt});
  if(web)sessionStorage.setItem(key+'.viewer',saved);else await SecureStore.setItemAsync(key+'.viewer',saved,{keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});
  return record;
}
export async function switchLocation(tenantId:string){
  const data=await request<{accessToken?:string;expiresAt:string;viewer:Viewer;verificationRequired?:boolean;handle?:string;maskedPhone?:string}>('/v1/session/switch-location','POST',{tenantId});
  if(data.verificationRequired&&data.handle)throw new SmsSignIn(data.handle,data.maskedPhone??'');
  const {forgetLocation}=await import('./field/location-driver');
  const {clearVehicle}=await import('./vehicle/driver');
  await Promise.all([forgetLocation(),clearVehicle()].map(operation=>operation.catch(()=>{})));
  return installSession(data);
}
