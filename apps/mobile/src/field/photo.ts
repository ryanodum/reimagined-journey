import { t } from '../locale';
import * as Picker from 'expo-image-picker';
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
type Purpose = 'note' | 'checklist' | 'receipt';
export async function pickPhotos(camera: boolean, purpose: Purpose, limit: number): Promise<PhotoSource[]> {
  if (limit < 1) return [];
  if (camera && Platform.OS !== 'web' && !(await Picker.requestCameraPermissionsAsync()).granted)
    throw new Error(t('Camera permission is needed to capture a photo.'));
  const options = {mediaTypes: ['images'] as Picker.MediaType[], quality: 0.9, exif: false};
  const result = camera ? await Picker.launchCameraAsync(options)
    : await Picker.launchImageLibraryAsync({...options, allowsMultipleSelection:limit>1, selectionLimit:limit});
  if (result.canceled) return [];
  if (result.assets.length > limit) throw Error(t('Choose fewer photos for this record.'));
  return result.assets.map(asset => {
    const name=asset.fileName ?? asset.file?.name ?? 'Field photo.jpg';
    return {uri:asset.uri,file:asset.file,name,mimeType:sourceMime(name,asset.mimeType,purpose)};
  });
}
export async function photo(camera:boolean,purpose:Purpose='note'): Promise<PhotoSource|null> {
  return (await pickPhotos(camera,purpose,1))[0] ?? null;
}
