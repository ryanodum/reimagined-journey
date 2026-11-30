import { requireOptionalNativeModule } from 'expo';
import * as SecureStore from 'expo-secure-store';
import type { FieldSnapshot } from '../../../../packages/contracts/src/field-offline';
import { request, url } from '../transport';

type Bridge = {
  status: (owner: string) => Promise<'off' | 'enabled' | 'expired'>;
  set: (value: string) => Promise<void>;
  refresh: () => Promise<void>;
  clear: () => Promise<void>;
};
const module = requireOptionalNativeModule<Bridge>('FieldVehicle');
export const vehicleSupported = !!module;
const ownerKey = (s: FieldSnapshot) => [s.tenantId, s.memberId, s.deviceId].join('/');
let generation = 0;
const revokeKey = 'fieldwork.vehicle.revoke';
export async function clearVehicle() {
  generation++;
  await module?.clear();
}
async function finishRevocation(s: FieldSnapshot) {
  const tombstone = await SecureStore.getItemAsync(revokeKey);
  if (tombstone !== ownerKey(s)) return;
  await request('/v1/field/vehicle/disable', 'POST', { deviceId: s.deviceId });
  await SecureStore.deleteItemAsync(revokeKey);
}
export async function statusVehicle(s: FieldSnapshot) {
  return module ? await module.status(ownerKey(s)) : 'off';
}
export async function syncVehicle(s: FieldSnapshot, enable = false) {
  if (!module) return;
  const bound = generation;
  await finishRevocation(s);
  const status = await statusVehicle(s);
  if (!enable && status === 'off') return;
  if (status === 'enabled' && !enable) {
    await module.refresh();
    return;
  }
  const session = await request<{ credential: string; itinerary: unknown }>(
    '/v1/field/vehicle/enable',
    'POST',
    { deviceId: s.deviceId, consent: true }
  );
  if (bound !== generation) return;
  await module.set(
    JSON.stringify({
      owner: ownerKey(s),
      origin: new URL(url('/v1/vehicle/itinerary')).origin,
      ...session,
      verifiedAt: Date.now()
    })
  );
}
export async function revokeVehicle(s: FieldSnapshot) {
  await clearVehicle();
  await SecureStore.setItemAsync(revokeKey, ownerKey(s), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
  });
  await finishRevocation(s);
}
