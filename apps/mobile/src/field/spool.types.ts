import type { StoredPhoto, PhotoSpool } from '../../../../packages/domains/src/field-sync-store';
export type PhotoSource = { uri: string; name: string; mimeType: string; file?: Blob };
export interface DeviceSpool extends PhotoSpool {
  close(): void;
  preview(hash:string): Promise<{uri:string; release:()=>void}>;
  prepare(source: PhotoSource): Promise<StoredPhoto>;
  upload(url: string, headers: Record<string, string>, hash: string, signal?: AbortSignal): Promise<Response>;
}
