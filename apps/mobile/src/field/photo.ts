import {t} from '../locale';
import * as Picker from 'expo-image-picker';
import * as Documents from 'expo-document-picker';
import { Platform } from 'react-native';
import type { PhotoSource } from './spool.types';
export async function photo(camera: boolean): Promise<PhotoSource | null> {
  if (Platform.OS === 'web' || !camera) {
    const result = await Documents.getDocumentAsync({
      type: ['image/jpeg', 'image/png', 'image/webp'],
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (result.canceled) return null;
    const p = result.assets[0];
    return { uri: p.uri, file: p.file, name: p.name, mimeType: p.mimeType ?? 'image/jpeg' };
  }
  const access = await Picker.requestCameraPermissionsAsync();
  if (!access.granted) throw new Error(t("Camera permission is needed to capture a photo."));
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
    mimeType: p.mimeType ?? 'image/jpeg',
  };
}
