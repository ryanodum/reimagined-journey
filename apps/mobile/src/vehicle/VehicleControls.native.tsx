import { useEffect, useState } from 'react';
import { FieldText as Text } from '../FieldText';
import { Alert, View } from 'react-native';
import type { FieldSnapshot } from '../../../../packages/contracts/src/field-offline';
import { Button, s } from '../ui';
import { describe } from '../transport';
import { t, useLanguage } from '../locale';
import { vehicleSupported, statusVehicle, syncVehicle, revokeVehicle } from './driver.native';

export function VehicleControls({ snapshot, online }: { snapshot: FieldSnapshot; online: boolean }) {
  useLanguage();
  const [enabled, setEnabled] = useState(false),
    [busy, setBusy] = useState(false),
    [issue, setIssue] = useState('');
  useEffect(() => {
    let live = true;
    if (vehicleSupported) {
      statusVehicle(snapshot)
        .then(async (status) => {
          if (live) setEnabled(status !== 'off');
          if (online) await syncVehicle(snapshot);
        })
        .catch((e) => {
          if (live) setIssue(describe(e));
        });
    }
    return () => {
      live = false;
    };
  }, [snapshot, online]);
  async function change(next: boolean) {
    setBusy(true);
    setIssue('');
    try {
      if (next) await syncVehicle(snapshot, true);
      else await revokeVehicle(snapshot);
      setEnabled(next);
    } catch (e) {
      setIssue(describe(e));
      if (!next) setEnabled(false);
    } finally {
      setBusy(false);
    }
  }
  if (!vehicleSupported) return null;
  return (
    <View style={s.panel}>
      <Text style={s.strong}>{t('Vehicle display')}</Text>
      <Text style={s.small}>
        {t(
          'Share today’s assigned visit titles and addresses with this phone’s connected vehicle. Lock the phone to hide the list.'
        )}
      </Text>
      <Button
        disabled={busy || (!enabled && !online)}
        onPress={() =>
          enabled
            ? change(false)
            : Alert.alert(
                t('Enable vehicle display?'),
                t(
                  'Your connected vehicle can show assigned visits, open directions, dial a permitted customer, and send an arrival message after you confirm.'
                ),
                [
                  { text: t('Cancel'), style: 'cancel' },
                  { text: t('Enable'), onPress: () => change(true) }
                ]
              )
        }
      >
        {enabled ? t('Disable vehicle display') : t('Enable vehicle display')}
      </Button>
      {issue && <Text style={s.small}>{issue}</Text>}
    </View>
  );
}
