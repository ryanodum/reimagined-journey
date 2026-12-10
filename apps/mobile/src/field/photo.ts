import { t } from '../locale';
import * as Picker from 'expo-image-picker';
import { requireOptionalNativeModule } from 'expo';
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
// Use the image manipulator when linked in the native build. Older builds
// still capture at the picker's reduced JPEG quality.
type ImageContext = {
  resize(size:{width?:number;height?:number}): void;
  renderAsync(): Promise<{ saveAsync(options:{format:'jpeg';compress:number}): Promise<{uri:string}>; release():void }>;
  release():void;
};
async function resize(source:PhotoSource, asset:Picker.ImagePickerAsset): Promise<PhotoSource> {
  const longest = Math.max(asset.width,asset.height);
  if (!Number.isFinite(longest) || longest <= 2048) return source;
  const name=source.name.replace(/\.[^.]+$/, '')+'.jpg';
  if (Platform.OS==='web' && typeof createImageBitmap==='function' && source.file) {
    let bitmap:ImageBitmap;
    try { bitmap=await createImageBitmap(source.file); } catch { return source; }
    try {
      const scale=Math.min(1,2048/Math.max(bitmap.width,bitmap.height));
      const canvas=document.createElement('canvas');
      canvas.width=Math.max(1,Math.round(bitmap.width*scale));
      canvas.height=Math.max(1,Math.round(bitmap.height*scale));
      const ctx=canvas.getContext('2d');
      if (!ctx) return source;
      ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
      const file=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/jpeg',0.8));
      return file ? {uri:source.uri,name,file,mimeType:'image/jpeg'} : source;
    } finally { bitmap.close(); }
  }
  if (Platform.OS==='web') return source;
  const module=requireOptionalNativeModule<{manipulate(uri:string):ImageContext}>('ExpoImageManipulator');
  if (!module) return source;
  const context=module.manipulate(asset.uri);
  try {
    context.resize(asset.width>=asset.height ? {width:2048} : {height:2048});
    const result=await context.renderAsync();
    try {
      const {uri}=await result.saveAsync({format:'jpeg',compress:0.8});
      return {uri,name,mimeType:'image/jpeg'};
    } finally { result.release(); }
  } finally { context.release(); }
}
export async function pickPhotos(camera: boolean, purpose: Purpose, limit: number): Promise<PhotoSource[]> {
  if (limit < 1) return [];
  if (camera && Platform.OS !== 'web' && !(await Picker.requestCameraPermissionsAsync()).granted)
    throw new Error(t('Camera permission is needed to capture a photo.'));
  const options = {mediaTypes: ['images'] as Picker.MediaType[], quality: 0.8, exif: false};
  const result = camera ? await Picker.launchCameraAsync(options)
    : await Picker.launchImageLibraryAsync({...options, allowsMultipleSelection:limit>1, selectionLimit:limit});
  if (result.canceled) return [];
  if (result.assets.length > limit) throw Error(t('Choose fewer photos for this record.'));
  const photos: PhotoSource[] = [];
  for (const asset of result.assets) {
    const name=asset.fileName ?? asset.file?.name ?? 'Field photo.jpg';
    const source = {uri:asset.uri,file:asset.file,name,mimeType:sourceMime(name,asset.mimeType,purpose)};
    try {
      photos.push(await resize(source, asset));
    } catch {
      photos.push(source);
    }
  }
  return photos;
}
export async function photo(camera:boolean,purpose:Purpose='note'): Promise<PhotoSource|null> {
  return (await pickPhotos(camera,purpose,1))[0] ?? null;
}
