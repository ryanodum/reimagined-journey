import * as Tasks from 'expo-task-manager';
import * as Network from 'expo-network';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { backgroundViewer, sessionGeneration, setSessionOnline, renewSessionIfDue } from '../transport';
import { fieldStorage } from './local';
import { transport } from './field-api';

const task = 'fieldwork-offline-sync';
async function flush() {
  const network = await Network.getNetworkStateAsync();
  if (!network.isConnected || network.isInternetReachable === false) return false;
  const version = sessionGeneration();
  const identity = await backgroundViewer();
  if (identity.state !== 'active' || version !== sessionGeneration()) return false;
  setSessionOnline(true);
  const {store,spool} = await fieldStorage(identity.viewer);
  if (!(await store.queue(true)).length || version !== sessionGeneration()) return false;
  await renewSessionIfDue();
  if (version !== sessionGeneration()) return false;
  await store.sync(transport(spool), () => version === sessionGeneration());
  return true;
}
if (!Tasks.isTaskDefined(task)) Tasks.defineTask(task, async ({error}) => {
  const result = Notifications.BackgroundNotificationTaskResult;
  if (error) return result.Failed;
  try { return await flush() ? result.NewData : result.NoData; }
  catch { return result.Failed; }
});
export async function registerBackgroundSync() {
  if (Platform.OS === 'android') await Notifications.setNotificationChannelAsync('dispatch', {
    name:'Dispatch', importance:Notifications.AndroidImportance.DEFAULT,
  });
  if (await Tasks.isAvailableAsync() && !(await Tasks.isTaskRegisteredAsync(task)))
    await Notifications.registerTaskAsync(task);
  let connected = true;
  const listener = Network.addNetworkStateListener(state => {
    const next = !!state.isConnected && state.isInternetReachable !== false;
    if (next && !connected) void flush().catch(()=>{});
    connected = next;
  });
  return () => listener.remove();
}
