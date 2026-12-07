import { watchArrival } from './arrival-location';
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
  if (activeVisit) await stopVisitArrival(activeVisit);
  sessionStorage.removeItem(arrivalKey);
  owner=undefined;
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
    if (old) await forgetLocation();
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

const arrivalKey='fieldwork.arrival';
let owner: string | undefined;
let activeVisit: string | null = null,
  stopWatch: (() => void) | undefined;
export async function activeArrivalVisit() {
  return activeVisit;
}
export async function stopVisitArrival(visit: string) {
  if (visit !== activeVisit) return;
  stopWatch?.();
  stopWatch = undefined;
  activeVisit = null;
  sessionStorage.removeItem(arrivalKey);
}
export async function startArrivalLocation(visit: string, ended: () => void, failed: (e: unknown) => void) {
  if (activeVisit) await stopVisitArrival(activeVisit);
  activeVisit = visit;
  const stop = await watchArrival(
    visit,
    () => {
      activeVisit = null;
      stopWatch = undefined;
      sessionStorage.removeItem(arrivalKey);
      ended();
    },
    failed,
  );
  if (activeVisit !== visit) stop();
  else {
    stopWatch = stop;
    sessionStorage.setItem(arrivalKey, JSON.stringify({ visit, owner }));
  }
  return () => {
    void stopVisitArrival(visit);
  };
}
export async function reconcileConsentedLocation(device: Omit<Installation, 'consent'>) {
  owner = device.tenantId + '/' + device.memberId;
  const raw = sessionStorage.getItem(arrivalKey);
  if (!raw || activeVisit) return;
  const saved = JSON.parse(raw);
  if (saved.owner !== owner) {
    sessionStorage.removeItem(arrivalKey);
    return;
  }
  await startArrivalLocation(
    saved.visit,
    () => {},
    () => {},
  );
}
