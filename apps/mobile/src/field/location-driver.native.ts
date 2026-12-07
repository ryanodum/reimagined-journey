import { arrivalOptions, watchArrival } from './arrival-location';
import { t, bindLanguage, currentLanguage } from '../locale';
import * as Location from 'expo-location';
import * as Tasks from 'expo-task-manager';
import * as Notifications from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import { getNetworkStateAsync } from 'expo-network';
import { Platform } from 'react-native';
import { backgroundViewer, request, url } from '../transport';
import {
  readSettings,
  sendFix,
  setConsent,
  type Installation,
  type Consent,
  type Action,
  type LocationSettings,
} from './location';

const task = 'fieldwork-assigned-visit-fences',
  key = 'fieldwork.location.installation';
const limit = Platform.OS === 'ios' ? 20 : 100;
Notifications.setNotificationHandler({
  async handleNotification(notification) {
    const timer =
      notification.request.content.data?.event === 'visit_timer_reminder' ||
      notification.request.content.data?.type === 'field_mention' ||
      notification.request.identifier.startsWith('field-break-');
    return {
      shouldShowBanner: timer,
      shouldShowList: timer,
      shouldPlaySound: false,
      shouldSetBadge: false,
    };
  },
});
async function installation(): Promise<Installation | null> {
  const raw = await SecureStore.getItemAsync(key);
  return raw ? (JSON.parse(raw) as Installation) : null;
}
async function online() {
  const n = await getNetworkStateAsync();
  return n.isConnected === true && n.isInternetReachable !== false;
}
async function permission(): Promise<Consent> {
  if (!(await Location.getForegroundPermissionsAsync()).granted) return 'none';
  return (await Location.getBackgroundPermissionsAsync()).granted ? 'background' : 'foreground';
}
function effective(opted: Consent, actual: Consent): Consent {
  if (opted === 'none' || actual === 'none') return 'none';
  return opted === 'background' && actual === 'background' ? 'background' : 'foreground';
}
async function stopFences() {
  if (await Location.hasStartedGeofencingAsync(task)) await Location.stopGeofencingAsync(task);
}
export async function forgetLocation() {
  await stopArrival();
  await stopFences();
  await SecureStore.deleteItemAsync(key);
}
async function fix() {
  const value = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
  if (value.coords.accuracy == null || Date.now() - value.timestamp > 60000)
    throw new Error(t('A recent accurate location is unavailable.'));
  return {
    latitude: value.coords.latitude,
    longitude: value.coords.longitude,
    accuracyM: value.coords.accuracy,
    observedAt: new Date(value.timestamp).toISOString(),
  };
}
async function apply(d: Installation, settings: LocationSettings) {
  const current = effective(d.consent, await permission());
  if (current !== 'background' || settings.mode === 'off' || !settings.regions.length) {
    await stopFences();
    return 0;
  }
  const regions = settings.regions.slice(0, limit).map((r) => ({
    identifier: r.visitId,
    latitude: r.latitude,
    longitude: r.longitude,
    radius: r.radiusM,
    notifyOnEnter: true,
    notifyOnExit: true,
  }));
  await Location.startGeofencingAsync(task, regions);
  return regions.length;
}
export async function reconcileConsentedLocation(device: Omit<Installation, 'consent'>) {
  const raw = await SecureStore.getItemAsync(arrivalTask);
  const saved = raw ? JSON.parse(raw) : null;
  if (saved && (saved.tenantId !== device.tenantId || saved.memberId !== device.memberId))
    await stopArrival();
  else if (saved?.foreground && !foregroundVisit && (await Location.getForegroundPermissionsAsync()).granted)
    await startForegroundArrival(
      saved.visitId,
      () => {},
      () => {},
    );
  const d = await installation();
  if (d?.consent === 'background') await reconcileLocation(device);
}
export async function reconcileLocation(device: Omit<Installation, 'consent'>) {
  const [d, s] = await Promise.all([installation(), readSettings(device.deviceId)]);
  if (
    !d ||
    d.deviceId !== device.deviceId ||
    d.memberId !== device.memberId ||
    d.tenantId !== device.tenantId
  ) {
    if (d) await forgetLocation();
    if (s.consent !== 'none') await setConsent(device.deviceId, 'none');
    return { ...s, consent: 'none' as Consent, armed: 0 };
  }
  const current = effective(d.consent, await permission());
  if (s.consent !== current) await setConsent(device.deviceId, current);
  const settings = s.consent === current ? s : await readSettings(device.deviceId);
  return { ...settings, armed: await apply({ ...d, consent: current }, settings) };
}
export async function changeLocationConsent(device: Omit<Installation, 'consent'>, want: Consent) {
  if (want !== 'none') {
    if (!(await Location.requestForegroundPermissionsAsync()).granted)
      throw new Error(t('Allow location access for action waypoints in device settings.'));
    if (want === 'background') {
      if (!(await Location.requestBackgroundPermissionsAsync()).granted)
        throw new Error(t('Allow background location for assigned visit reminders and timers.'));
      await Notifications.requestPermissionsAsync();
      if (Platform.OS === 'android')
        await Notifications.setNotificationChannelAsync('field-timers', {
          name: t('Visit timer reminders'),
          importance: Notifications.AndroidImportance.DEFAULT,
        });
    }
  }
  if (want !== 'background') await stopFences();
  const consent = effective(want, await permission());
  await SecureStore.setItemAsync(key, JSON.stringify({ ...device, consent }), {
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  });
  await setConsent(device.deviceId, consent);
  return reconcileLocation(device);
}
export async function actionWaypoint(
  deviceId: string,
  visitId: string,
  kind: Action,
  sourceId: string
) {
  const d = await installation();
  if (
    d?.deviceId !== deviceId ||
    effective(d.consent, await permission()) === 'none' ||
    !(await online())
  )
    return;
  await sendFix(deviceId, visitId, kind, await fix(), sourceId);
}
type FenceEvent = { eventType: Location.GeofencingEventType; region: Location.LocationRegion };
if (!Tasks.isTaskDefined(task))
  Tasks.defineTask<FenceEvent>(task, async ({ data, error }) => {
    if (error || !data?.region?.identifier) return;
    const d = await installation();
    if (!d || effective(d.consent, await permission()) !== 'background') {
      await stopFences();
      return;
    }
    if (!(await online())) return;
    const session = await backgroundViewer().catch(() => null);
    if (!session || session.state !== 'active') return;
    const actor = session.viewer;
    if (!actor || actor.tenantId !== d.tenantId || actor.memberId !== d.memberId) {
      await forgetLocation();
      return;
    }
    await bindLanguage(actor);
    const settings = await readSettings(d.deviceId);
    if (settings.consent !== 'background' || settings.mode === 'off') {
      await stopFences();
      return;
    }
    if (!settings.regions.some((r) => r.visitId === data.region.identifier)) return;
    const kind =
      data.eventType === Location.GeofencingEventType.Enter ? 'geofence_enter' : 'geofence_exit';
    const result = await sendFix(d.deviceId, data.region.identifier, kind, await fix());
    if (result.outcome === 'reminder') {
      await Notifications.scheduleNotificationAsync({
        content: {
          title: t('Visit timer'),
          body:
            currentLanguage() === 'es'
              ? kind === 'geofence_enter'
                ? '¿Iniciar el temporizador de ' +
                  (settings.regions.find((r) => r.visitId === data.region.identifier)?.title ??
                    'esta visita') +
                  '?'
                : '¿Detener el temporizador de esta visita?'
              : (result.message ?? t('Review your visit timer.')),
          data: { event: 'visit_timer_reminder', visitId: data.region.identifier },
        },
        trigger: Platform.OS === 'android' ? { channelId: 'field-timers' } : null,
      });
    }
  });

const arrivalTask = 'fieldwork-live-arrival';
let foregroundStop: (() => void) | undefined;
let foregroundVisit: string | null = null;
export async function activeArrivalVisit() {
  const raw = await SecureStore.getItemAsync(arrivalTask);
  return foregroundVisit ?? (raw ? (JSON.parse(raw).visitId as string) : null);
}
export async function stopVisitArrival(visitId: string) {
  if ((await activeArrivalVisit()) === visitId) await stopArrival();
}
async function stopArrival() {
  foregroundStop?.();
  foregroundStop = undefined;
  foregroundVisit = null;
  await SecureStore.deleteItemAsync(arrivalTask);
  if (await Location.hasStartedLocationUpdatesAsync(arrivalTask))
    await Location.stopLocationUpdatesAsync(arrivalTask);
}
if (!Tasks.isTaskDefined(arrivalTask))
  Tasks.defineTask<{locations: Location.LocationObject[]}>(arrivalTask, async ({data,error}) => {
    const raw = await SecureStore.getItemAsync(arrivalTask);
    if (!raw || error || !data?.locations.length) return;
    const share = JSON.parse(raw);
    if (Date.now() >= share.expires) return stopVisitArrival(share.visitId);
    if (!(await online())) return;
    if (!share.token) return; // An older installation can renew sharing in the foreground.
    const fix = data.locations[data.locations.length - 1],
      controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch(
        url('/v1/field/arrival/' + share.tenantId + '/' + share.shareId + '/fix'),
        {
          method: 'POST',
          signal: controller.signal,
          headers: { authorization: 'Arrival ' + share.token, 'content-type': 'application/json' },
          body: JSON.stringify({
            latitude: fix.coords.latitude,
            longitude: fix.coords.longitude,
            speedMps: fix.coords.speed != null && fix.coords.speed >= 0 ? fix.coords.speed : undefined,
            headingDeg:
              fix.coords.heading != null && fix.coords.heading >= 0 && fix.coords.heading < 360
                ? fix.coords.heading
                : undefined,
            accuracyMeters: fix.coords.accuracy ?? undefined,
            observedAt: new Date(fix.timestamp).toISOString(),
          }),
        },
      );
      if (response.status === 403 || (response.ok && !(await response.json()).active))
        await stopVisitArrival(share.visitId);
    } finally {
      clearTimeout(timeout);
    }
  });

export async function startArrivalLocation(visitId: string, ended: () => void, failed: (e: unknown) => void) {
  if (!(await Location.requestForegroundPermissionsAsync()).granted) throw Error(t('Allow location access.'));
  if (await Tasks.isAvailableAsync()) {
    try {
      if ((await Location.requestBackgroundPermissionsAsync()).granted) {
        const grant = await request<{
          tenantId: string;
          memberId: string;
          shareId: string;
          token: string;
          expiresAt: string;
        }>('/v1/field/arrival/' + visitId + '/credential', 'POST', {});
        await stopArrival();
        await SecureStore.setItemAsync(
          arrivalTask,
          JSON.stringify({ ...grant, visitId, expires: Date.parse(grant.expiresAt) }),
          {
            keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
          },
        );
        await Location.startLocationUpdatesAsync(arrivalTask, {
          ...arrivalOptions,
          pausesUpdatesAutomatically: false,
          showsBackgroundLocationIndicator: true,
          foregroundService: {
            notificationTitle: t('Live arrival tracking'),
            notificationBody: t('Sharing your location for this visit.'),
          },
        });
        return () => {
          void stopArrival().catch(failed);
        };
      }
    } catch {
      await SecureStore.deleteItemAsync(arrivalTask);
    }
  }
  await stopArrival();
  const session = await backgroundViewer();
  if (session.state !== 'active') throw Error(t('Sign in to share your location.'));
  await SecureStore.setItemAsync(
    arrivalTask,
    JSON.stringify({
      foreground: true,
      visitId,
      tenantId: session.viewer.tenantId,
      memberId: session.viewer.memberId,
    }),
    { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY },
  );
  return startForegroundArrival(visitId, ended, failed);
}
async function startForegroundArrival(visitId: string, ended: () => void, failed: (e: unknown) => void) {
  foregroundVisit = visitId;
  const stop = await watchArrival(
    visitId,
    () => {
      foregroundVisit = null;
      foregroundStop = undefined;
      void SecureStore.deleteItemAsync(arrivalTask).catch(failed);
      ended();
    },
    failed,
  );
  if (foregroundVisit !== visitId) stop();
  else foregroundStop = stop;
  return () => {
    void stopVisitArrival(visitId).catch(failed);
  };
}
