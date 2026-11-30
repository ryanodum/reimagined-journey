import { randomUUID } from 'expo-crypto';
import { graph } from '../transport';

export type Consent = 'none' | 'foreground' | 'background';
export type Fence = {
  visitId: string;
  latitude: number;
  longitude: number;
  radiusM: number;
  title: string;
};
export type LocationSettings = {
  mode: 'off' | 'remind' | 'automatic';
  radiusM: number;
  consent: Consent;
  regions: Fence[];
};
export type Fix = { latitude: number; longitude: number; accuracyM: number; observedAt: string };
export type Action = 'clock_in' | 'clock_out' | 'visit_complete';
export type LocationEvent = Action | 'geofence_enter' | 'geofence_exit';
export type LocationOutcome = {
  outcome: 'ignored' | 'reminder' | 'started' | 'stopped' | 'recorded';
  message?: string;
  timerId?: string;
};
export type Installation = {
  tenantId: string;
  memberId: string;
  deviceId: string;
  consent: Consent;
};

export async function readSettings(deviceId: string) {
  return (
    await graph<{ workLocationSettings: LocationSettings }>(
      'query($deviceId:ID!){workLocationSettings(deviceId:$deviceId)}',
      { deviceId }
    )
  ).workLocationSettings;
}
export async function setConsent(deviceId: string, consent: Consent) {
  await graph('mutation($input:WorkPermissionInput!){setWorkLocationPermission(input:$input)}', {
    input: { deviceId, commandId: randomUUID(), consent },
  });
}
export async function sendFix(
  deviceId: string,
  visitId: string,
  kind: LocationEvent,
  fix: Fix,
  sourceId?: string
) {
  return (
    await graph<{ recordWorkLocation: LocationOutcome }>(
      'mutation($input:WorkLocationEvent!){recordWorkLocation(input:$input)}',
      { input: { commandId: randomUUID(), deviceId, visitId, kind, ...fix, sourceId } }
    )
  ).recordWorkLocation;
}
