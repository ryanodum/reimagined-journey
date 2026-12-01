import { useEffect, useMemo, useState } from 'react';
import { FieldText as Text } from '../FieldText';
import { Pressable, View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import type { DayVisit } from '../../../../packages/contracts/src/field-offline';
import { reusableCommand } from '../quotes';
import { describe, graph } from '../transport';
import { t } from '../locale';
import { Button, Heading, Loading, Notice, s } from '../ui';
import { clockTime, f } from './FieldChrome';

type TimeEntry = {
  id: string;
  visitId: string | null;
  category: string;
  payable: boolean;
  startedAt: string;
  endedAt: string | null;
};
function duration(ms: number) {
  const minutes = Math.floor(Math.max(ms, 0) / 60000);
  return Math.floor(minutes / 60) + ' h ' + (minutes % 60) + ' min';
}
type ClockAccess = {
  canClockWrite: boolean;
  canStartBreak: boolean;
  currentTimer: TimeEntry | null;
  timezone: string;
};
function useDayTime(member: string, day: string, online: boolean, refresh: number) {
  const [data, setData] = useState<{ rows: TimeEntry[]; access: ClockAccess } | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setData(null);
    setError('');
    if (online)
      graph<{ workforceHome: ClockAccess; workforceTime: TimeEntry[] }>(
        'query($m:ID!,$d:String!){workforceTime(memberId:$m,start:$d,end:$d) workforceHome}',
        { m: member, d: day },
      )
        .then(({ workforceHome: access, workforceTime: entries }) => {
          if (live) {
            const active = access.currentTimer;
            setData({
              access,
              rows: active && !entries.some((e) => e.id === active.id) ? [active, ...entries] : entries,
            });
          }
        })
        .catch((e) => {
          if (live) setError(describe(e));
        });
    return () => {
      live = false;
    };
  }, [member, day, online, refresh]);
  const zone = data?.access.timezone;
  const dayStart = useMemo(() => {
    if (!zone) return 0;
    // Find the first minute of this local calendar day, including DST offset changes.
    const fmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const utcMinute = Date.parse(day + 'T00:00:00Z') / 60000;
    let lo = utcMinute - 1440,
      hi = utcMinute + 1440;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (fmt.format(new Date(mid * 60000)) < day) lo = mid + 1;
      else hi = mid;
    }
    return lo * 60000;
  }, [zone, day]);
  return { rows: data?.rows ?? null, access: data?.access, dayStart, error };
}
function paidTime(rows: TimeEntry[], now: number, dayStart: number) {
  return duration(
    rows
      .filter((x) => x.payable)
      .reduce(
        (v, x) =>
          v +
          Math.max(
            0,
            (x.endedAt ? Date.parse(x.endedAt) : now) - Math.max(Date.parse(x.startedAt), dayStart),
          ),
        0,
      ),
  );
}
export function ClockCard({
  member,
  day,
  online,
  open,
}: {
  member: string;
  day: string;
  online: boolean;
  open: () => void;
}) {
  const { rows, dayStart } = useDayTime(member, day, online, 0);
  const running = rows?.find((r) => !r.endedAt);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('View time')}
      onPress={open}
      style={[f.list, f.listRow]}
    >
      <View style={f.details}>
        <Text style={s.strong}>
          {rows
            ? t(running ? (running.payable ? 'On the clock' : 'On break') : 'Off the clock')
            : t('Timesheet')}
        </Text>
        <Text style={s.small}>
          {rows
            ? paidTime(rows, Date.now(), dayStart) + ' · ' + t('Paid time today')
            : t('View time and clock status')}
        </Text>
      </View>
      <Text style={s.tool}>{t('View time')}</Text>
    </Pressable>
  );
}
export function FieldTimesheet({
  day,
  timezone,
  member,
  online,
  visits,
}: {
  day: string;
  timezone: string;
  member: string;
  online: boolean;
  visits: DayVisit[];
}) {
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [refresh, setRefresh] = useState(0),
    [now, setNow] = useState(Date.now());
  const [command] = useState(() => reusableCommand()),
    [startId, setStartId] = useState(() => randomUUID());
  const { rows, access: actions, dayStart, error: loadError } = useDayTime(member, day, online, refresh);
  const running = rows?.find((entry) => !entry.endedAt);
  useEffect(() => {
    setNow(Date.now());
    if (!running) return;
    const h = setInterval(() => setNow(Date.now()), 10000);
    return () => clearInterval(h);
  }, [running?.id]);
  async function clock(action: 'start' | 'stop', category?: 'break') {
    if (busy || !online) return;
    setBusy(true);
    setError('');
    try {
      const timerId = action === 'stop' ? running!.id : startId,
        input = {
          action,
          memberId: member,
          timerId,
          category,
          visitId: action === 'stop' ? running?.visitId : null,
        };
      await graph('mutation($i:WorkTimerInput!){workTimer(input:$i){id}}', {
        i: { ...input, commandId: command(input) },
      });
      setStartId(randomUUID());
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={s.stack}>
      <Notice text={error || loadError} error />
      {!online ? (
        <Text style={s.p}>{t('View posted hours online. Visit timers still work offline.')}</Text>
      ) : rows === null ? (
        loadError ? (
          <Button onPress={() => setRefresh((n) => n + 1)}>{t('Refresh time entries')}</Button>
        ) : (
          <Loading />
        )
      ) : (
        <>
          <View style={s.panel}>
            <Text style={f.status}>
              {t(running ? (running.payable ? 'On the clock' : 'On break') : 'Off the clock')}
            </Text>
            <Heading>{paidTime(rows, now, dayStart)}</Heading>
            <Text style={s.small}>{t('Paid time today')}</Text>
            {actions?.canClockWrite && (
              <Button
                disabled={busy}
                variant="primary"
                onPress={() => void clock(running ? 'stop' : 'start')}
              >
                {t(running ? (running.payable ? 'Clock out' : 'End break') : 'Clock in')}
              </Button>
            )}
            {!running && actions?.canStartBreak && (
              <Button disabled={busy} onPress={() => void clock('start', 'break')}>
                {t('Start unpaid break')}
              </Button>
            )}
          </View>
          <Heading small>{t('Time entries')}</Heading>
          <View style={f.list}>
            {rows.length ? (
              rows.map((row) => (
                <View key={row.id} style={[f.listRow, s.line]}>
                  <Text style={s.small}>{clockTime(row.startedAt, timezone)}</Text>
                  <View style={f.details}>
                    <Text style={s.strong}>
                      {visits.find((v) => v.id === row.visitId)?.title ?? t(row.category)}
                    </Text>
                    <Text style={s.small}>{t(row.payable ? 'Paid time' : 'Unpaid time')}</Text>
                  </View>
                  <Text style={s.small}>
                    {row.endedAt
                      ? duration(Date.parse(row.endedAt) - Date.parse(row.startedAt))
                      : t('Running')}
                  </Text>
                </View>
              ))
            ) : (
              <View style={f.listRow}>
                <Text style={s.p}>{t('No time entries today.')}</Text>
              </View>
            )}
          </View>
        </>
      )}
    </View>
  );
}
