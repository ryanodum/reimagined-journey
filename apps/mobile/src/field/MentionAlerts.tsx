import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { FieldText as Text } from '../FieldText';
import { Button, Notice, s } from '../ui';
import { t } from '../locale';
import { graph, describe } from '../transport';
import { mentionToken } from './mention-permission';
type Settings = { available: boolean; enabled: boolean; mode: string };
type Mention = { id: string; body: string; readAt: string | null };
export function MentionAlerts({
  deviceId,
  online,
  openSignal,
}: {
  deviceId: string;
  online: boolean;
  openSignal: number;
}) {
  const [settings, setSettings] = useState<Settings | null>(null),
    [open, setOpen] = useState(false),
    [items, show] = useState<Mention[]>([]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    if (openSignal) setOpen(true);
  }, [openSignal]);
  useEffect(() => {
    let live = true;
    if (online)
      graph<{ fieldPushSettings: Settings }>(
        'query($d:ID!){fieldPushSettings(deviceId:$d){available enabled mode}}',
        { d: deviceId }
      )
        .then((r) => {
          if (live) setSettings(r.fieldPushSettings);
        })
        .catch((e) => {
          if (live) setError(describe(e));
        });
    return () => {
      live = false;
    };
  }, [deviceId, online]);
  useEffect(() => {
    let live = true;
    if (open && online)
      graph<{ fieldMentions: Mention[] }>('{fieldMentions{id body readAt}}')
        .then((r) => {
          if (live) show(r.fieldMentions);
        })
        .catch((e) => {
          if (live) setError(describe(e));
        });
    return () => {
      live = false;
    };
  }, [open, online, deviceId]);
  if (!settings?.available) return error ? <Notice text={error} /> : null;
  return (
    <View style={s.panel}>
      <Button
        disabled={!online || busy}
        onPress={async () => {
          setBusy(true);
          setError('');
          try {
            const token = settings.enabled ? undefined : await mentionToken(settings.mode);
            const r = await graph<{ setFieldPush: Settings }>(
              'mutation($i:FieldPushInput!){setFieldPush(input:$i){available enabled mode}}',
              { i: { deviceId, enabled: !settings.enabled, token } }
            );
            setSettings(r.setFieldPush);
          } catch (e) {
            setError(describe(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {t(settings.enabled ? 'Disable mention alerts' : 'Enable mention alerts')}
      </Button>
      <Button disabled={!online} onPress={() => setOpen((v) => !v)}>
        {t(open ? 'Close mentions' : 'Work mentions')}
      </Button>
      {open &&
        online &&
        items.map((m) => (
          <View key={m.id}>
            <Text>{m.body}</Text>
            {!m.readAt && (
              <Button
                disabled={busy}
                onPress={async () => {
                  setBusy(true);
                  try {
                    await graph('mutation($id:ID!){markMentionRead(id:$id){id}}', { id: m.id });
                    show((rows) =>
                      rows.map((row) =>
                        row.id === m.id ? { ...row, readAt: new Date().toISOString() } : row
                      )
                    );
                  } catch (e) {
                    setError(describe(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {t('Mark as read')}
              </Button>
            )}
          </View>
        ))}
      {open && online && !items.length && <Text>{t('No mentions.')}</Text>}
      {!!error && <Notice text={error} />}
    </View>
  );
}
