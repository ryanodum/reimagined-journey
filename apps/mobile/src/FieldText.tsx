import { StyleSheet, Text as NativeText, type TextProps } from 'react-native';
import { color } from '@fsm/ui/tokens';

/** Use the same bundled typefaces for field forms and specialist workspaces on every platform. */
export function FieldText({ style, ...props }: TextProps) {
  const declared = StyleSheet.flatten(style);
  if (declared?.fontFamily) return <NativeText {...props} style={style} />;
  const weight = declared?.fontWeight;
  const face =
    weight === 'bold' || Number(weight) >= 700
      ? 'Inter-Bold'
      : Number(weight) >= 600
        ? 'Inter-SemiBold'
        : Number(weight) >= 500
          ? 'Inter-Medium'
          : 'Inter-Regular';
  return <NativeText {...props} style={[{ fontFamily: face, color: color.ink }, style]} />;
}
