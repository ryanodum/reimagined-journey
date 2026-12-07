import {t,currentLanguage} from '../locale';
import { Platform } from 'react-native';
import { request, url, fieldUploadHeaders, sessionGeneration, checkResponseSession } from '../transport';
import type { FieldAck, UnchangedFieldDay, ValidatedFieldDay } from '../../../../packages/contracts/src/field-offline';
import {
  SyncIssue,
  onlineOnly,
  type OfflineTransport,
} from '../../../../packages/domains/src/field-sync-store';
import type { DeviceSpool } from './spool.types';
export async function snapshot(
  installKey: string,
  previous?: ValidatedFieldDay,
  recoveryVisitIds: string[] = [],
): Promise<ValidatedFieldDay> {
  // Older APIs and same-origin proxies ignore this representation preference and
  // return the full day using the original request body.
  const preference = previous?.contentHash ?? 'include';
  const path = '/v1/field/snapshot?contentHash=' + encodeURIComponent(preference);
  const response = await request<ValidatedFieldDay | UnchangedFieldDay>(path, 'POST', {
    installKey,
    ...(recoveryVisitIds.length ? { recoveryVisitIds } : {}),
    platform: Platform.OS === 'web' ? 'web' : Platform.OS === 'ios' ? 'ios' : 'android',
    locale: currentLanguage(),
  });
  if ('unchanged' in response) {
    if (!previous || response.contentHash !== previous.contentHash)
      throw new SyncIssue('CONFLICT', 'The field day could not be verified.');
    return { ...previous, asOf: response.asOf };
  }
  return response;
}
export function transport(spool: DeviceSpool): OfflineTransport {
  return {
    send: (cmd, signal) => request<FieldAck>('/v1/field/sync', 'POST', cmd, signal),
    upload: async (v, p, file, id, signal) => {
      const version = sessionGeneration();
      const headers: Record<string, string> = {
        ...fieldUploadHeaders(),
        'Content-Type': 'application/octet-stream',
        'x-field-filename': encodeURIComponent(file.name),
        'x-field-mime': file.mimeType,
        'x-command-id': id,
      };
      const res = await spool.upload(
        url('/v1/field/sync/visit/' + v + '/assets?purpose=' + p),
        headers,
        file.hash,
        signal,
      );
      await checkResponseSession(version, res.status);
      const data = (await res.json().catch(() => ({}))) as {
        id: string;
        error?: { code: string; message: string };
      };
      if (!res.ok)
        throw new SyncIssue(
          res.status === 413 ? '413' : (data.error?.code ?? String(res.status)),
          data.error?.message ?? t('Could not upload the saved photo.'),
        );
      if (!data.id) throw new Error(t('Could not upload the saved photo.'));
      return data.id;
    },
  };
}
export interface CollectibleInvoice {
  commandId?: string;
  collectionId?: string;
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
