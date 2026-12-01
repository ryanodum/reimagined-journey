import { ClockCard } from './FieldTimesheet';
import { FieldText as Text } from '../FieldText';
import { Pressable, View } from 'react-native';
import type { DayVisit } from '../../../../packages/contracts/src/field-offline';
import { t } from '../locale';
import { Button, Heading, colors, s } from '../ui';
import { FieldIcon, clockTime, f } from './FieldChrome';
import { Directions } from './WorkspaceSearch';
export function DayOverview({
  member,
  day,
  visits,
  online,
  open,
  nextId,
  completed,
  openTimes,
}: {
  member: string;
  day: string;
  visits: DayVisit[];
  online: boolean;
  open: (id: string, notify?: boolean) => void;
  nextId: string | undefined;
  completed: Set<string>;
  openTimes: () => void;
}) {
  const nextIndex = visits.findIndex((v) => v.id === nextId);
  const next = visits[nextIndex];
  return (
    <View style={s.stack}>
      <ClockCard member={member} day={day} online={online} open={openTimes} />
      {next && (
        <View style={f.hero}>
          <View style={f.headerRow}>
            <Text style={f.heroLabel}>{t('Next up')}</Text>
            <Text style={f.heroText}>
              {t('Stop')} {nextIndex + 1} / {visits.length}
            </Text>
          </View>
          <View style={{ gap: 2 }}>
            <Text style={f.heroText}>
              {clockTime(next.startsAt, next.timezone)}
              {next.endsAt ? ' – ' + clockTime(next.endsAt, next.timezone) : ''}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('View next visit')}
              onPress={() => open(next.id)}
            >
              <Text style={f.heroTitle}>{next.clientName || next.title}</Text>
            </Pressable>
            {!!next.address && (
              <View style={s.row}>
                <FieldIcon name="Address" />
                <Text style={f.heroText}>{next.address}</Text>
              </View>
            )}
          </View>
          <View style={[f.inset, { flexDirection: 'column', alignItems: 'stretch' }]}>
            <Text style={[f.heroText, { fontFamily: 'Inter-SemiBold', color: colors.paper }]}>
              {next.title}
            </Text>
            {!!next.instructions && (
              <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
                <FieldIcon name="Instruction" />
                <Text style={f.heroText}>{next.instructions}</Text>
              </View>
            )}
          </View>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Directions stop={next} hero />
            </View>
            <View style={{ flex: 1 }}>
              <Button variant="accent" disabled={!online} onPress={() => open(next.id, true)}>
                {t('On my way')}
              </Button>
            </View>
          </View>
        </View>
      )}
      <View style={f.headerRow}>
        <Heading small>{t('Today’s stops')}</Heading>
        <Text style={s.small}>
          {completed.size} / {visits.length} {t('done')}
        </Text>
      </View>
      <View style={f.list}>
        {visits.length ? (
          visits.map((v, index) => (
            <Pressable
              key={v.id}
              accessibilityRole="button"
              accessibilityLabel={t('Open ') + v.title}
              onPress={() => open(v.id)}
              style={({ pressed }) => [
                f.listRow,
                {
                  borderTopWidth: index ? 1 : 0,
                  borderColor: colors.rule,
                  backgroundColor: pressed ? colors.canvas : colors.paper,
                },
              ]}
            >
              <View
                style={[
                  f.number,
                  completed.has(v.id)
                    ? { backgroundColor: colors.success, borderColor: colors.success }
                    : v.id === nextId
                      ? { borderColor: colors.accent, borderWidth: 2 }
                      : {},
                ]}
              >
                {completed.has(v.id) ? <FieldIcon name="Done" /> : <Text style={s.small}>{index + 1}</Text>}
              </View>
              <View style={f.details}>
                <Text style={s.strong}>{v.title}</Text>
                <Text style={s.small}>
                  {clockTime(v.startsAt, v.timezone)} · {v.clientName}
                </Text>
              </View>
              {v.id === nextId && (
                <Text style={{ fontFamily: 'Inter-SemiBold', fontSize: 12, color: colors.amber }}>
                  {t('Next')}
                </Text>
              )}
            </Pressable>
          ))
        ) : (
          <View style={f.listRow}>
            <Text style={s.p}>{t('No visits cached for today.')}</Text>
          </View>
        )}
      </View>
    </View>
  );
}
