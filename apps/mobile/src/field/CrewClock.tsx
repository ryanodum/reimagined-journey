import { t } from '../locale';
import { useEffect, useRef, useState } from 'react';
import { randomUUID } from 'expo-crypto';
import { FieldText as Text } from '../FieldText';
import { View } from 'react-native';
import { graph, describe } from '../transport';
import { Button, Check, Heading, Notice, s } from '../ui';

type Worker = { id: string; name: string; runningTimerId: string | null };
type Choices = { enabled: boolean; members: Worker[] };
export function CrewClock({
  deviceId,
  visitId,
  online,
}: {
  deviceId: string;
  visitId: string;
  online: boolean;
}) {
  const [choices, setChoices] = useState<Choices | null>(null),
    [open, setOpen] = useState(false),
    [action, setAction] = useState<'start' | 'stop'>('start'),
    [selected, setSelected] = useState<string[]>([]),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [error, setError] = useState('');
  const replay = useRef<{ hash: string; commandId: string } | null>(null);
  const query =
    'query($deviceId:ID!,$visitId:ID){workCrewClockChoices(deviceId:$deviceId,visitId:$visitId)}';
  async function load() {
    return (await graph<{ workCrewClockChoices: Choices }>(query, { deviceId, visitId }))
      .workCrewClockChoices;
  }
  useEffect(() => {
    let active = true;
    if (online)
      load()
        .then((c) => {
          if (active) setChoices(c);
        })
        .catch(() => {
          if (active) setChoices(null);
        });
    return () => {
      active = false;
    };
  }, [deviceId, visitId, online]);
  if (!choices?.enabled) return null;
  const offered = choices.members.filter((m) =>
    action === 'start' ? !m.runningTimerId : !!m.runningTimerId
  );
  async function submit() {
    if (!online || busy || !selected.length) return;
    setBusy(true);
    setMessage('');
    setError('');
    const members = selected.filter((id) => offered.some((m) => m.id === id)).sort(),
      hash = [visitId, action, ...members].join('/');
    if (!members.length) {
      setBusy(false);
      return;
    }
    if (replay.current?.hash !== hash) replay.current = { hash, commandId: randomUUID() };
    try {
      const { workCrewClock } = await graph<{
        workCrewClock: { entries: { memberId: string; timerId: string }[] };
      }>('mutation($input:WorkCrewClockInput!){workCrewClock(input:$input)}', {
        input: {
          deviceId,
          visitId,
          memberIds: members,
          action,
          commandId: replay.current.commandId,
        },
      });
      const count = workCrewClock.entries.length;
      setMessage(
        count === 1
          ? t(action === 'start' ? 'Clocked in 1 team member.' : 'Clocked out 1 team member.')
          : (action === 'start' ? t('Clocked in ') : t('Clocked out ')) +
              count +
              t(' team members.')
      );
      replay.current = null;
      setSelected([]);
      setChoices(await load());
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={s.panel}>
      <Button disabled={!online || busy} onPress={() => setOpen(!open)}>
        {open ? t('Hide crew clock') : t('Crew clock')}
      </Button>
      {open && (
        <>
          <Heading small>{t('Crew time')}</Heading>
          <View style={s.row}>
            {(['start', 'stop'] as const).map((mode) => (
              <Button
                key={mode}
                disabled={!online || busy || action === mode}
                onPress={() => {
                  setAction(mode);
                  setSelected([]);
                  setMessage('');
                }}
              >
                {mode === 'start' ? t('Clock in') : t('Clock out')}
              </Button>
            ))}
          </View>
          {offered.length === 0 && (
            <Text style={s.small}>{t('No eligible team members for this action.')}</Text>
          )}
          {offered.map((m) => (
            <Check
              key={m.id}
              checked={selected.includes(m.id)}
              disabled={!online || busy}
              onPress={() =>
                setSelected((ids) =>
                  ids.includes(m.id) ? ids.filter((id) => id !== m.id) : [...ids, m.id]
                )
              }
            >
              {m.name}
            </Check>
          ))}
          <Button variant="primary" disabled={!online || busy || !selected.length} onPress={submit}>
            {action === 'start' ? t('Start selected timers') : t('Stop selected timers')}
          </Button>
          <Notice text={message} />
          <Notice text={error} error />
        </>
      )}
    </View>
  );
}
