import { t } from './locale';
import { useId, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputProps,
} from 'react-native';
export const colors = {
  ink: '#1b2925',
  forest: '#153e35',
  muted: '#5b6b63',
  rule: '#d7dfd9',
  sage: '#edf3ec',
  paper: '#fff',
  amber: '#9a5317',
  alert: '#9e3432',
};
export const serif = Platform.select({
  ios: 'Georgia',
  android: 'serif',
  default: 'Georgia, serif',
});
export const s = StyleSheet.create({
  h1: { fontFamily: serif, fontSize: 34, fontWeight: '700', lineHeight: 42, color: colors.ink },
  h2: { fontFamily: serif, fontSize: 24, fontWeight: '700', lineHeight: 32, color: colors.ink },
  p: { fontSize: 16, lineHeight: 23, color: colors.ink },
  small: { fontSize: 14, lineHeight: 20, color: colors.muted },
  strong: { fontWeight: '700', fontSize: 16, color: colors.ink },
  section: { gap: 14, paddingVertical: 15 },
  stack: { gap: 12 },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10 },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  panel: {
    padding: 15,
    borderColor: colors.rule,
    borderWidth: 1,
    borderRadius: 10,
    gap: 12,
    backgroundColor: '#fff',
  },
  line: { borderBottomWidth: 1, borderColor: colors.rule, paddingVertical: 12 },
  field: { gap: 5, flexGrow: 1, flexShrink: 1, minWidth: 100 },
  input: {
    fontSize: 16,
    color: colors.ink,
    paddingHorizontal: 12,
    minHeight: 45,
    paddingVertical: 9,
    borderWidth: 1,
    borderColor: '#9eada5',
    borderRadius: 6,
    backgroundColor: '#fff',
  },
  action: {
    minHeight: 45,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tool: { fontSize: 15, fontWeight: '600' },
  banner: { padding: 11, borderRadius: 5, backgroundColor: colors.sage },
  empty: { gap: 7, paddingVertical: 14 },
});
export function Heading({ children, small = false }: { children: ReactNode; small?: boolean }) {
  return (
    <Text accessibilityRole="header" style={small ? s.h2 : s.h1}>
      {children}
    </Text>
  );
}
export function Button({
  children,
  onPress,
  variant = 'secondary',
  disabled = false,
  label,
}: {
  children: string;
  onPress: () => void;
  variant?: 'primary' | 'secondary' | 'text';
  disabled?: boolean;
  label?: string;
}) {
  const main = variant === 'primary';
  return (
    <Pressable
      accessibilityRole="button"
      aria-disabled={disabled}
      accessibilityLabel={label ?? children}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        s.action,
        {
          backgroundColor: main
            ? colors.forest
            : variant === 'secondary'
              ? colors.sage
              : 'transparent',
          opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
        },
      ]}
    >
      <Text style={[s.tool, { color: main ? 'white' : colors.forest }]}>{children}</Text>
    </Pressable>
  );
}
export function Input({ label, ...props }: TextInputProps & { label: string }) {
  const id = useId();
  return (
    <View style={s.field}>
      <Text nativeID={id} style={s.small}>
        {label}
      </Text>
      <TextInput
        aria-labelledby={id}
        accessibilityLabel={label}
        placeholderTextColor="#758579"
        {...props}
        style={[
          s.input,
          props.multiline ? { minHeight: 80, textAlignVertical: 'top' } : null,
          props.style,
        ]}
      />
    </View>
  );
}
export function Check({
  children,
  checked,
  onPress,
  disabled = false,
}: {
  children: string;
  checked: boolean;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      aria-checked={checked}
      aria-disabled={disabled}
      accessibilityState={{ checked, disabled }}
      accessibilityLabel={children}
      disabled={disabled}
      onPress={onPress}
      style={[s.row, { minHeight: 44, opacity: disabled ? 0.6 : 1, flexWrap: 'nowrap' }]}
    >
      <View
        aria-hidden
        style={{
          width: 21,
          height: 21,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: checked ? colors.forest : 'white',
          borderRadius: 4,
          borderWidth: 1,
          borderColor: colors.forest,
        }}
      >
        <Text style={{ color: 'white', fontWeight: 'bold' }}>{checked ? '✓' : ''}</Text>
      </View>
      <Text style={[s.p, { flex: 1 }]}>{children}</Text>
    </Pressable>
  );
}
export function Notice({ text, error = false }: { text: string; error?: boolean }) {
  return text ? (
    <Text
      accessibilityRole={error ? 'alert' : undefined}
      accessibilityLiveRegion="polite"
      style={[
        s.banner,
        s.small,
        {
          color: error ? colors.alert : colors.forest,
          backgroundColor: error ? '#fbefeb' : colors.sage,
        },
      ]}
    >
      {t(text)}
    </Text>
  ) : null;
}
export function Loading() {
  return (
    <View style={[s.row, { paddingVertical: 20 }]}>
      <ActivityIndicator color={colors.forest} />
      <Text style={s.small}>{t('Loading…')}</Text>
    </View>
  );
}
