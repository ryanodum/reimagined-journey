import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { t } from '../locale';
export async function mentionToken(mode: string) {
  if (mode === 'simulator') return undefined;
  if (Platform.OS === 'android')
    await Notifications.setNotificationChannelAsync('field-mentions', {
      name: t('Work mentions'),
      importance: Notifications.AndroidImportance.DEFAULT,
    });
  const granted = await Notifications.requestPermissionsAsync();
  if (!granted.granted) throw Error(t('Notifications permission is required.'));
  const projectId = process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
  const registration = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
  return registration.data;
}
export function onMentionOpened(f: () => void) {
  const check = (reply: Notifications.NotificationResponse | null) => {
    if (reply?.notification.request.content.data?.type === 'field_mention') {
      Notifications.clearLastNotificationResponse();
      f();
    }
  };
  check(Notifications.getLastNotificationResponse());
  const listener = Notifications.addNotificationResponseReceivedListener(check);
  return () => listener.remove();
}
