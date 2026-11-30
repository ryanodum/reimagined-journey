import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import messages from './es.json';

import {applicationText,systemError,type Language} from './locale-text';
export type {Language} from './locale-text';
export type LanguagePreference = Language | 'device';
const fallback: Language = (typeof navigator !== 'undefined' && navigator.language
  ? navigator.language
  : Intl.DateTimeFormat().resolvedOptions().locale
)
  .toLowerCase()
  .startsWith('es')
  ? 'es'
  : 'en';
const prefix = 'fieldwork.ui-language.',
  subscribers = new Set<() => void>();
let scope = 'device',
  preference: LanguagePreference = 'device',
  ready = false,
  revision = 0;
function changed() {
  revision++;
  for (const notify of subscribers) notify();
}
function subscribe(fn: () => void) {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}
export function useLanguage() {
  useSyncExternalStore(
    subscribe,
    () => revision,
    () => revision
  );
  return { language: currentLanguage(), preference, ready };
}
export function currentLanguage(): Language {
  return preference === 'device' ? fallback : preference;
}
async function get(key: string) {
  return Platform.OS === 'web' ? localStorage.getItem(key) : SecureStore.getItemAsync(key);
}
async function put(key: string, value: string) {
  if (Platform.OS === 'web') localStorage.setItem(key, value);
  else await SecureStore.setItemAsync(key, value);
}
export async function bindLanguage(viewer?: { tenantId: string; memberId: string; invitedLanguage?:Language|null } | null) {
  const next = viewer ? viewer.tenantId + '.' + viewer.memberId : 'device';
  if (scope === next && ready) return;
  scope = next;
  ready = false;
  preference='device';
  changed();
  let value=await get(prefix+next);
  if(value===null&&viewer?.invitedLanguage){value=viewer.invitedLanguage;await put(prefix+next,value);}
  if (next === scope) {
    preference = value === 'es' || value === 'en' ? value : 'device';
    ready = true;
    changed();
  }
}
export async function chooseLanguage(value: LanguagePreference) {
  const target = scope;
  await put(prefix + target, value);
  if (scope === target) {
    preference = value;
    ready = true;
    changed();
  }
}
const dictionary: Record<string, string> = messages;
/** Pass application-owned copy only. Client names, notes, quote content, and form choices keep their authored wording. */
export function t(original: string) {
  return applicationText(original,currentLanguage(),dictionary);
}
export function translateError(source:string,code?:string){return systemError(source,code,currentLanguage(),dictionary);}
export function stateLabel(value: string) {
  return t(value.replaceAll('_', ' '));
}
