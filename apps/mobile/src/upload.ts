import {t} from './locale';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { fetch as nativeFetch } from 'expo/fetch';
import { Platform } from 'react-native';
import * as Crypto from 'expo-crypto';
import { checkResponseSession, sessionGeneration, type MediaKind } from './transport';
export const commandId = () => Crypto.randomUUID();
export async function pickAndSend(url: string, kind: MediaKind | 'message', bearer?: string) {
  const version = sessionGeneration();
  const selected = await DocumentPicker.getDocumentAsync({
    type: kind === 'attachment' ? '*/*' : 'image/*',
    multiple: false,
    copyToCacheDirectory: true,
  });
  if (selected.canceled) return null;
  const asset = selected.assets[0];
  const max = kind === 'message' ? 5_000_000 : kind === 'line' || kind === 'attachment' ? 100000000 : 25000000;
  if (typeof asset.size === 'number' && asset.size > max)
    throw new Error(t("Choose a file under ") + max / 1000000 + ' MB.');
  const headers: Record<string, string> = {
    'Content-Type': asset.mimeType ?? 'application/octet-stream',
    'X-File-Name': encodeURIComponent(asset.name),
    'Idempotency-Key': commandId(),
  };
  if (bearer) headers.authorization = 'Bearer ' + bearer;
  await checkResponseSession(version, 0);
  const res =
    Platform.OS === 'web' && asset.file
      ? await fetch(url, { method: 'POST', headers, body: asset.file, credentials: 'same-origin' })
      : await nativeFetch(url, { method: 'POST', headers, body: new File(asset.uri) });
  await checkResponseSession(version, res.status);
  const result = (await res.json()) as { assetId?: string; error?: { message?: string } };
  if (!res.ok || !result.assetId) throw new Error(result.error?.message ?? t("Upload failed. Try again."));
  return result.assetId;
}
