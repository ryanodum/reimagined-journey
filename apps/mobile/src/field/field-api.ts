import {t,currentLanguage} from '../locale';
import { Platform } from 'react-native';
import { request, url, fieldUploadHeaders } from '../transport';
import type { FieldSnapshot, FieldAck } from '../../../../packages/contracts/src/field-offline';
import {
  SyncIssue,
  onlineOnly,
  type OfflineTransport,
} from '../../../../packages/domains/src/field-sync-store';
import type { DeviceSpool } from './spool.types';
export function snapshot(installKey: string) {
  return request<FieldSnapshot>('/v1/field/snapshot', 'POST', {
    installKey,
    platform: Platform.OS === 'web' ? 'web' : Platform.OS === 'ios' ? 'ios' : 'android',
    locale: currentLanguage(),
  });
}
export function transport(spool: DeviceSpool): OfflineTransport {
  return {
    send: (cmd) => request<FieldAck>('/v1/field/sync', 'POST', cmd),
    upload: async (v, p, file, id) => {
      const headers: Record<string, string> = {
        ...fieldUploadHeaders(),
        'Content-Type': 'application/octet-stream',
        'x-field-filename': encodeURIComponent(file.name),
        'x-field-mime': file.mimeType,
        'x-command-id': id,
      };
      const res = await spool.upload(
          url('/v1/field-records/visit/' + v + '/assets?purpose=' + p),
          headers,
          file.hash
        ),
        data = (await res.json()) as { id: string; error?: { code: string; message: string } };
      if (!res.ok)
        throw new SyncIssue(
          data.error?.code ?? String(res.status),
          data.error?.message ?? t("Could not upload the saved photo.")
        );
      return data.id;
    },
  };
}
export interface CollectibleInvoice {
  id: string;
  number: string;
  currency: string;
  balanceMinor: string;
}
export function collectible(visitId: string, deviceId: string, online: () => boolean) {
  return onlineOnly(online, () =>
    request<{ eligible: boolean; invoices: CollectibleInvoice[] }>(
      '/v1/field/visits/' + visitId + '/collectible-invoices?deviceId=' + deviceId,
      'GET'
    )
  );
}
export function collect(
  visitId: string,
  deviceId: string,
  invoiceId: string,
  commandId: string,
  online: () => boolean
) {
  return onlineOnly(online, () =>
    request<{
      id: string;
      status: 'succeeded' | 'requires_presentation' | 'processing' | 'declined';
      amountMinor: string;
      currency: string;
      clientSecret?: string;
      locationRef?: string;
    }>('/v1/field/visits/' + visitId + '/card-present', 'POST', { deviceId, invoiceId, commandId })
  );
}
