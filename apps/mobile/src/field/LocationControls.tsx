import {t} from '../locale';
import { useCallback, useEffect, useState } from 'react';
import { FieldText as Text } from '../FieldText';
import { AppState, Platform, View } from 'react-native';
import { Button, Heading, Notice, s } from '../ui';
import { describe, type Viewer } from '../transport';
import { changeLocationConsent, reconcileLocation } from './location-driver';
import type { Consent, LocationSettings } from './location';

export function LocationControls({
  viewer,
  deviceId,
  online,
}: {
  viewer: Viewer;
  deviceId: string;
  online: boolean;
}) {
  const [settings, setSettings] = useState<(LocationSettings & { armed: number }) | null>(null),
    [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const refresh = useCallback(
    async (want?: Consent) => {
      if (!online) return;
      setBusy(true);
      setError('');
      const d = { tenantId: viewer.tenantId, memberId: viewer.memberId, deviceId };
      try {
        setSettings(
          await (want === undefined ? reconcileLocation(d) : changeLocationConsent(d, want))
        );
      } catch (e) {
        setError(describe(e));
      } finally {
        setBusy(false);
      }
    },
    [viewer.tenantId, viewer.memberId, deviceId, online]
  );
  useEffect(() => {
    void refresh();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    return () => sub.remove();
  }, [refresh]);
  if (!settings) return null;
  return (
    <View style={s.panel}>
      <Button disabled={!online || busy} onPress={() => setOpen(!open)}>
        {open ? t("Hide location settings") : t("Location settings")}
      </Button>
      {open && (
        <>
          <Heading small>{t("Visit location")}</Heading>
          <Text style={s.small}>
            {t("Account timer mode · ") + t(settings.mode) + t("\nDevice permission · ") + t(settings.consent)}
          </Text>
          {settings.consent === 'background' && (
            <Text style={s.small}>
              {settings.armed +
                t(" of ") +
                settings.regions.length +
                t(" assigned visit boundaries active")}
            </Text>
          )}
          <Notice text={error} error />
          {settings.consent === 'none' && (
            <Button disabled={!online || busy} onPress={() => refresh('foreground')}>{t("Enable action waypoints")}</Button>
          )}
          {Platform.OS !== 'web' &&
            settings.mode !== 'off' &&
            settings.consent !== 'background' && (
              <Button disabled={!online || busy} onPress={() => refresh('background')}>{t("Enable visit boundaries")}</Button>
            )}
          {settings.consent !== 'none' && (
            <Button disabled={!online || busy} onPress={() => refresh('none')}>{t("Turn off location")}</Button>
          )}
        </>
      )}
    </View>
  );
}
