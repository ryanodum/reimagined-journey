import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { useNetworkState } from 'expo-network';

export function useFieldConnection() {
  const network = useNetworkState();
  const [browserOnline, setBrowserOnline] = useState(Platform.OS !== 'web' || navigator.onLine);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const changed = () => setBrowserOnline(navigator.onLine);
    window.addEventListener('online', changed);
    window.addEventListener('offline', changed);
    return () => {
      window.removeEventListener('online', changed);
      window.removeEventListener('offline', changed);
    };
  }, []);
  return Platform.OS === 'web'
    ? browserOnline
    : network.isConnected !== false && network.isInternetReachable !== false;
}
