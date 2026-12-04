import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { t } from '../locale';

export async function scheduleBreakReminder(timerId: string, dueAt: Date): Promise<boolean> {
  if (dueAt.getTime() <= Date.now()) return false;
  if (Platform.OS === 'android')
    await Notifications.setNotificationChannelAsync('field-breaks', {
      name: t('Break reminders'),
      importance: Notifications.AndroidImportance.DEFAULT,
    });
  const current = await Notifications.getPermissionsAsync();
  if (!current.granted && !(await Notifications.requestPermissionsAsync()).granted) return false;
  await Notifications.scheduleNotificationAsync({
    identifier: 'field-break-' + timerId,
    content: { title: t('Break reminder'), body: t('Your planned break has ended.') },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: dueAt,
      channelId: 'field-breaks',
    },
  });
  return true;
}
export async function cancelBreakReminder(timerId: string): Promise<void> {
  await Notifications.cancelScheduledNotificationAsync('field-break-' + timerId);
}
