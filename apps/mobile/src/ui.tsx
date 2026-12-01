import { color, radius, controlSize } from '@fsm/ui/tokens';
import { t } from './locale';
import { useId, type ReactNode } from 'react';
import { FieldText as Text } from './FieldText';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  type TextInputProps,
} from 'react-native';
export const colors = {
  ink: color.ink,
  forest: color.ink,
  muted: color.secondary,
  rule: color.line,
  sage: color.doneBg,
  paper: color.card,
  canvas: color.paper,
  amber: color.attentionText,
  alert: color.lateText,
  accent: color.orange,
  success: color.doneText,
  outline: color.controlBorder,
  blue: color.link,
};
export const serif = 'Barlow-SemiBold';
export const s = StyleSheet.create({
  h1: { fontFamily: serif, fontSize: 34, lineHeight: 40, color: colors.ink },
  h2: { fontFamily: serif, fontSize: 22, lineHeight: 30, color: colors.ink },
  p: { fontFamily: 'Inter-Regular', fontSize: 16, lineHeight: 23, color: colors.ink },
  small: { fontFamily: 'Inter-Regular', fontSize: 14, lineHeight: 20, color: colors.muted },
  strong: { fontFamily: 'Inter-SemiBold', lineHeight: 22, fontSize: 16, color: colors.ink },
  section: { gap: 14, paddingVertical: 15 },
  stack: { gap: 12 },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10 },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  panel: {
    padding: 15,
    borderColor: colors.rule,
    borderWidth: 1,
    borderRadius: radius.fieldCard,
    gap: 12,
    backgroundColor: '#fff',
  },
  line: { borderBottomWidth: 1, borderColor: colors.rule, paddingVertical: 12 },
  field: { gap: 5, flexGrow: 1, flexShrink: 1, minWidth: 100 },
  input: {
    fontFamily: 'Inter-Regular',
    fontSize: 16,
    color: colors.ink,
    paddingHorizontal: 12,
    minHeight: 45,
    paddingVertical: 9,
    borderWidth: 1,
    borderColor: colors.outline,
    borderRadius: radius.fieldButton,
    backgroundColor: '#fff',
  },
  action: {
    minHeight: controlSize.minimumTouch,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radius.fieldButton,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tool: { fontFamily: 'Inter-SemiBold', fontSize: 16, lineHeight: 22, textAlign: 'center' },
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
  variant?: 'primary' | 'secondary' | 'text' | 'accent';
  disabled?: boolean;
  label?: string;
}) {
  const main = variant === 'primary';
  const accent = variant === 'accent';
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
            : accent
              ? colors.accent
              : variant === 'secondary'
                ? colors.paper
                : 'transparent',
          minHeight: main || accent ? controlSize.field : controlSize.minimumTouch,
          borderWidth: variant === 'secondary' ? 1 : 0,
          borderColor: colors.outline,
          opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
        },
      ]}
    >
      <Text style={[s.tool, { color: main ? colors.paper : variant === 'text' ? colors.blue : colors.ink }]}>
        {children}
      </Text>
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
        placeholderTextColor={colors.muted}
        {...props}
        style={[s.input, props.multiline ? { minHeight: 80, textAlignVertical: 'top' } : null, props.style]}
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
          backgroundColor: checked ? colors.success : 'white',
          borderRadius: 4,
          borderWidth: 1,
          borderColor: checked ? colors.success : colors.outline,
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
