import { t } from '../locale';
import {
  readSettings,
  sendFix,
  setConsent,
  type Consent,
  type Installation,
  type Action,
} from './location';
const key = 'fieldwork.action-location';
function saved(): Installation | null {
  const raw = sessionStorage.getItem(key);
  return raw ? (JSON.parse(raw) as Installation) : null;
}
async function fix(): Promise<GeolocationPosition> {
  if (!navigator.geolocation) throw new Error(t('This browser does not provide location access.'));
  return new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      maximumAge: 0,
      enableHighAccuracy: true,
      timeout: 10000,
    })
  );
}
export async function forgetLocation() {
  sessionStorage.removeItem(key);
}
export async function reconcileLocation(d: Omit<Installation, 'consent'>) {
  const settings = await readSettings(d.deviceId),
    old = saved();
  if (
    !old ||
    old.deviceId !== d.deviceId ||
    old.tenantId !== d.tenantId ||
    old.memberId !== d.memberId
  ) {
    await forgetLocation();
    if (settings.consent !== 'none') await setConsent(d.deviceId, 'none');
    return { ...settings, consent: 'none' as Consent, armed: 0 };
  }
  const perm = await navigator.permissions?.query({ name: 'geolocation' }).catch(() => null);
  const consent = perm?.state === 'denied' ? 'none' : old.consent;
  if (settings.consent !== consent) await setConsent(d.deviceId, consent);
  return { ...settings, consent, armed: 0 };
}
export async function changeLocationConsent(device: Omit<Installation, 'consent'>, want: Consent) {
  if (want === 'background')
    throw new Error(t('Use the iOS or Android app for background visit boundaries.'));
  if (want === 'foreground') await fix();
  sessionStorage.setItem(key, JSON.stringify({ ...device, consent: want }));
  await setConsent(device.deviceId, want);
  return reconcileLocation(device);
}
export async function actionWaypoint(
  deviceId: string,
  visitId: string,
  kind: Action,
  sourceId: string
) {
  const d = saved();
  if (!d || d.deviceId !== deviceId || d.consent === 'none' || !navigator.onLine) return;
  const pos = await fix();
  await sendFix(
    deviceId,
    visitId,
    kind,
    {
      observedAt: new Date(pos.timestamp).toISOString(),
      latitude: pos.coords.latitude,
      longitude: pos.coords.longitude,
      accuracyM: pos.coords.accuracy,
    },
    sourceId
  );
}

export { watchArrival as startArrivalLocation } from './arrival-location';
