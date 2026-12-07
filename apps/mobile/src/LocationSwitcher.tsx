import { useEffect, useState } from 'react';
import { FieldText as Text } from './FieldText';
import { View } from 'react-native';
import { request, switchLocation, UnsyncedWork, describe, SmsSignIn, confirmSmsLogin, type Viewer } from './transport';
import { t } from './locale';
import { Button, Input, Notice, s } from './ui';
export function LocationSwitcher({
  viewer,
  changed,
  syncNow,
}: {
  viewer: Viewer;
  syncNow: () => void;
  changed: (v: Viewer) => void;
}) {
  const [challenge, step] = useState<SmsSignIn | null>(null),
    [digits, setDigits] = useState('');
  const [discard, setDiscard] = useState('');
  const [accounts, setAccounts] = useState<{ id: string; name: string }[]>([]),
    [open, setOpen] = useState(false),
    [pending, setPending] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    void request<{ data?: { linkedBusinessAccounts: typeof accounts } }>('/api/graphql/2026-11-01', 'POST', {
      query: '{linkedBusinessAccounts{id name}}',
    })
      .then((x) => {
        if (live) setAccounts(x.data?.linkedBusinessAccounts ?? []);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [viewer.tenantId, viewer.memberId]);
  if (accounts.length < 2) return null;
  async function go(id: string, confirmDiscardUnsynced = false) {
    setDiscard('');
    setPending(true);
    setError('');
    try {
      changed(await switchLocation(id, { confirmDiscardUnsynced }));
    } catch (e) {
      if (e instanceof SmsSignIn) step(e);
      else {
        if (e instanceof UnsyncedWork) setDiscard(id);
        setError(describe(e));
      }
      setPending(false);
    }
  }
  return (
    <View style={s.stack}>
      <Button variant="text" onPress={() => setOpen(!open)}>
        {t(open ? 'Close locations' : 'Switch business account')}
      </Button>
      {open && (
        <>
          <Text accessibilityRole="header">{t('Linked locations')}</Text>
          {!!discard && (
            <Button
              disabled={pending}
              onPress={() => {
                setDiscard('');
                setError('');
                syncNow();
              }}
            >
              {t('Sync now')}
            </Button>
          )}
          {!!discard && (
            <Button disabled={pending} onPress={() => go(discard, true)}>
              {t('Discard unsynced work')}
            </Button>
          )}
          {accounts.map((a) =>
            a.id === viewer.tenantId ? (
              <Text key={a.id}>
                {a.name} · {t('Active location')}
              </Text>
            ) : (
              <Button disabled={pending} key={a.id} onPress={() => void go(a.id)}>
                {a.name}
              </Button>
            ),
          )}
          {challenge && (
            <>
              <Input
                label={t('Verification code') + ' ' + challenge.masked}
                value={digits}
                onChangeText={setDigits}
                keyboardType="number-pad"
              />
              <Button
                disabled={pending || digits.length !== 6}
                onPress={async () => {
                  setPending(true);
                  try {
                    const v = await confirmSmsLogin(challenge.handle, digits, false);
                    const { forgetLocation } = await import('./field/location-driver');
                    const { clearVehicle } = await import('./vehicle/driver');
                    await Promise.all([forgetLocation(), clearVehicle()].map((p) => p.catch(() => {})));
                    changed(v);
                  } catch (e) {
                    setError(describe(e));
                  } finally {
                    setPending(false);
                  }
                }}
              >
                {t('Verify code')}
              </Button>
            </>
          )}
          <Notice text={error} error />
        </>
      )}
    </View>
  );
}
