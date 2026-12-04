import { t } from '../locale';
import * as Picker from 'expo-image-picker';
import * as Documents from 'expo-document-picker';
import { Platform } from 'react-native';
import type { PhotoSource } from './spool.types';
import { checklistPhotoMimeTypes } from '../../../../packages/contracts/src/field-records';
function sourceMime(name: string, mime: string | null | undefined, purpose: string) {
  const ext = name.toLowerCase().split('.').pop();
  const fallback: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    heic: 'image/heic',
    heif: 'image/heif',
    webp: 'image/webp',
  };
  const result =
    mime && mime !== 'application/octet-stream' ? mime.toLowerCase() : (fallback[ext ?? ''] ?? '');
  if (
    !(purpose === 'note' ? [...checklistPhotoMimeTypes, 'image/webp'] : checklistPhotoMimeTypes).includes(
      result
    )
  )
    throw Error(t('Choose a supported photo format.'));
  return result;
}
export async function photo(
  camera: boolean,
  purpose: 'note' | 'checklist' | 'receipt' = 'note'
): Promise<PhotoSource | null> {
  if (Platform.OS === 'web' || !camera) {
    const result = await Documents.getDocumentAsync({
      type: purpose === 'note' ? [...checklistPhotoMimeTypes, 'image/webp'] : checklistPhotoMimeTypes,
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (result.canceled) return null;
    const p = result.assets[0];
    return { uri: p.uri, file: p.file, name: p.name, mimeType: sourceMime(p.name, p.mimeType, purpose) };
  }
  const access = await Picker.requestCameraPermissionsAsync();
  if (!access.granted) throw new Error(t('Camera permission is needed to capture a photo.'));
  const result = await Picker.launchCameraAsync({
    mediaTypes: ['images'],
    quality: 0.9,
    exif: false,
  });
  if (result.canceled) return null;
  const p = result.assets[0];
  return {
    uri: p.uri,
    name: p.fileName ?? 'Field photo.jpg',
    mimeType: sourceMime(p.fileName ?? 'Field photo.jpg', p.mimeType, purpose),
  };
}
