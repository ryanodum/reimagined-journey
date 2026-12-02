import { t } from '../locale';
import { useCallback, useRef, useState } from 'react';
import { FieldText as Text } from '../FieldText';
import { Button, PermissionsAndroid, Platform, View } from 'react-native';
import { getNetworkStateAsync } from 'expo-network';
import { StripeTerminalProvider, useStripeTerminal } from '@stripe/stripe-terminal-react-native';
import { request, describe } from '../transport';
import type { PresentationProps } from './TapPresentation';

async function requireOnline() {
  const state = await getNetworkStateAsync();
  if (!state.isConnected || state.isInternetReachable === false)
    throw new Error(t('Reconnect to take a payment.'));
}
function path(props: PresentationProps) {
  return '/v1/field/visits/' + props.visitId + '/card-present/' + props.collectionId;
}
function NativePresentation(props: PresentationProps) {
  const sdk = useStripeTerminal();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
  async function refresh() {
    const current = await request<{
      status: 'succeeded' | 'declined' | 'processing' | 'requires_presentation';
    }>(path(props) + '/refresh', 'POST', {});
    if (current.status === 'requires_presentation') return false;
    props.onResult(current.status);
    return true;
  }
  async function present() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage('');
    try {
      await requireOnline();
      if (await refresh()) return;
      if (Platform.OS === 'android') {
        const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
        if (result !== PermissionsAndroid.RESULTS.GRANTED)
          throw new Error(t('Allow location access to use Tap to Pay.'));
      }
      const init = await sdk.initialize();
      if (init.error) throw new Error(init.error.message);
      if (!sdk.connectedReader) {
        const connected = await sdk.easyConnect({
          discoveryMethod: 'tapToPay',
          locationId: props.locationRef,
          simulated: false
        });
        if (connected.error) throw new Error(connected.error.message);
      }
      const fetched = await sdk.retrievePaymentIntent(props.clientSecret);
      if (!fetched.paymentIntent) throw new Error(fetched.error?.message ?? t('Payment unavailable.'));
      await requireOnline();
      const captured = await sdk.collectPaymentMethod({
        paymentIntent: fetched.paymentIntent,
        updatePaymentIntent: true
      });
      if (!captured.paymentIntent)
        throw new Error(captured.error?.message ?? t('Card presentation was interrupted.'));
      const method = captured.paymentIntent.paymentMethod;
      if (method?.interacPresentDetails || method?.type.toLowerCase().includes('interac'))
        throw new Error(t('Choose a credit card or wallet instead of Interac.'));
      if (Platform.OS === 'android' && method?.cardPresentDetails?.brand?.toLowerCase() === 'discover')
        throw new Error(t('Discover contactless requires Tap to Pay on iPhone.'));
      await requireOnline();
      const confirmed = await sdk.confirmPaymentIntent({ paymentIntent: captured.paymentIntent });
      if (await refresh()) return;
      throw new Error(confirmed.error?.message ?? t('Present the card again.'));
    } catch (error) {
      setMessage(describe(error));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <View>
      <Button
        title={busy ? t('Waiting for terminal…') : t('Present contactless card')}
        disabled={busy}
        onPress={present}
      />
      {!!message && <Text accessibilityLiveRegion="polite">{message}</Text>}
    </View>
  );
}
export function TapPresentation(props: PresentationProps) {
  const token = useCallback(async () => {
    await requireOnline();
    return (await request<{ secret: string }>(path(props) + '/token', 'POST', {})).secret;
  }, [props.visitId, props.collectionId]);
  return (
    <StripeTerminalProvider
      tokenProvider={token}
      localeConfig={{ type: 'cardLanguagePreferenceIfAvailable' }}
    >
      <NativePresentation {...props} />
    </StripeTerminalProvider>
  );
}
