import { FieldText as Text } from '../FieldText';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { SvgXml } from 'react-native-svg';
import icons from './field-icons.json';
import { colors, s } from '../ui';
import { currentLanguage, t } from '../locale';
export const tabs = ['Today', 'Schedule', 'Clients', 'Timesheet', 'More'] as const;
export type FieldTab = (typeof tabs)[number];
export function FieldIcon({ name }: { name: keyof typeof icons }) {
  return <SvgXml xml={icons[name]} accessible={false} aria-hidden />;
}
export function FieldBack({ label, title, onPress }: { label: string; title: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        alignSelf: 'flex-start',
        minHeight: 44,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingRight: 8,
      }}
    >
      <FieldIcon name="Back" />
      <Text style={s.tool}>{title}</Text>
    </Pressable>
  );
}
export function FieldDock({ selected, choose }: { selected: FieldTab; choose: (tab: FieldTab) => void }) {
  return (
    <View accessibilityRole="tablist" style={f.dock}>
      {tabs.map((tab) => (
        <Pressable
          key={tab}
          accessibilityRole="tab"
          accessibilityLabel={t(tab)}
          accessibilityState={{ selected: tab === selected }}
          onPress={() => choose(tab)}
          style={({ pressed }) => [f.dockTab, { opacity: pressed ? 0.65 : 1 }]}
        >
          <FieldIcon name={tab === selected ? `${tab}Active` : tab} />
          <Text style={[f.dockLabel, tab === selected && { fontFamily: 'Inter-Bold', color: colors.ink }]}>
            {t(tab)}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}
export function ToolTile({
  title,
  description,
  icon,
  onPress,
}: {
  title: string;
  description: string;
  icon: keyof typeof icons;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={onPress}
      style={({ pressed }) => [
        f.list,
        { padding: 13, gap: 7, flexGrow: 1, flexBasis: '46%', opacity: pressed ? 0.75 : 1 },
      ]}
    >
      <FieldIcon name={icon} />
      <Text style={s.strong}>{title}</Text>
      <Text style={s.small}>{description}</Text>
    </Pressable>
  );
}
export function readableDay(day: string) {
  const date = new Date(day + 'T12:00:00Z');
  return isNaN(date.getTime())
    ? day
    : date.toLocaleDateString(currentLanguage(), {
        weekday: 'long',
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      });
}
export function clockTime(iso: string | null, tz: string) {
  return iso
    ? new Date(iso).toLocaleTimeString(currentLanguage(), {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: tz,
      })
    : t('Anytime');
}
export function SyncBadge({
  online,
  pending,
  busy,
  freshness,
  onPress,
}: {
  online: boolean;
  pending: number;
  busy: boolean;
  freshness: 'checking' | 'current' | 'stale';
  onPress: () => void;
}) {
  let label = t('Synced');
  if (!online) label = t('Offline');
  else if (busy || freshness === 'checking') label = t('Syncing…');
  else if (freshness === 'stale') label = t('Schedule out of date');
  else if (pending) label = t('Pending');
  const synced = online && freshness === 'current' && !pending && !busy;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('Sync queue')}
      onPress={onPress}
      style={[f.badge, { backgroundColor: synced ? colors.sage : '#fff0cb' }]}
    >
      <FieldIcon name={synced ? 'Sync' : 'Offline'} />
      <Text
        style={[s.small, { color: synced ? colors.success : colors.amber, fontFamily: 'Inter-SemiBold' }]}
      >
        {label}
      </Text>
    </Pressable>
  );
}
export const f = StyleSheet.create({
  canvas: { flex: 1, backgroundColor: colors.canvas, width: '100%', maxWidth: 650, alignSelf: 'center' },
  body: {
    paddingHorizontal: 16,
    paddingTop: Platform.OS === 'web' ? 52 : 16,
    paddingBottom: 22,
    gap: 16,
    flexGrow: 1,
  },
  dock: {
    flexDirection: 'row',
    backgroundColor: colors.paper,
    borderTopColor: colors.rule,
    borderTopWidth: 1,
    paddingHorizontal: 5,
    paddingTop: 6,
    paddingBottom: Platform.OS === 'web' ? 22 : 7,
  },
  dockTab: { flex: 1, minHeight: 53, alignItems: 'center', justifyContent: 'center', gap: 4 },
  dockLabel: { fontFamily: 'Inter-Medium', fontSize: 12, color: colors.muted, textAlign: 'center' },
  badge: {
    minHeight: 44,
    paddingHorizontal: 10,
    borderRadius: 20,
    alignItems: 'center',
    flexDirection: 'row',
    gap: 5,
  },
  hero: { padding: 20, gap: 12, backgroundColor: colors.ink, borderRadius: 18 },
  heroLabel: {
    fontFamily: 'Inter-SemiBold',
    fontSize: 13,
    lineHeight: 18,
    color: '#f5ae86',
    textTransform: 'uppercase',
    letterSpacing: 0.55,
  },
  heroTitle: { fontFamily: 'Barlow-SemiBold', fontSize: 30, lineHeight: 34, color: colors.paper },
  heroText: { fontFamily: 'Inter-Regular', fontSize: 15, lineHeight: 21, color: '#e4e0d7', flexShrink: 1 },
  inset: {
    backgroundColor: '#34312a',
    padding: 11,
    borderRadius: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  lightInset: {
    backgroundColor: '#fff0cb',
    padding: 12,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  list: {
    borderRadius: 14,
    backgroundColor: colors.paper,
    borderWidth: 1,
    borderColor: colors.rule,
    overflow: 'hidden',
  },
  listRow: {
    minHeight: 63,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: 'row',
    gap: 12,
    alignItems: 'center',
  },
  number: {
    height: 30,
    minWidth: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 15,
    borderWidth: 1,
    borderColor: colors.outline,
    paddingHorizontal: 4,
  },
  details: { flex: 1, minWidth: 0, gap: 2 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  bottom: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: colors.paper,
    borderTopColor: colors.rule,
    borderTopWidth: 1,
  },
  status: { fontFamily: 'Inter-SemiBold', fontSize: 14, color: colors.success },
  section: { gap: 10 },
});
