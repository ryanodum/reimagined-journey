import { t } from './locale';
import { useRef, useState } from 'react';
import { Platform, View, type GestureResponderEvent } from 'react-native';
import Svg, { Polyline } from 'react-native-svg';
import { colors } from './ui';
export type Point = { x: number; y: number };
export function SignaturePad({
  strokes,
  update,
  active,
}: {
  strokes: Point[][];
  update: (v: Point[][]) => void;
  active: (v: boolean) => void;
}) {
  const size = useRef({ width: 1, height: 1 }),
    saved = useRef(strokes),
    [working, setWorking] = useState<Point[]>([]),
    draft = useRef<Point[]>([]);
  saved.current = strokes;
  function point(e: GestureResponderEvent) {
    return {
      x: Math.max(0, Math.min(1, e.nativeEvent.locationX / size.current.width)),
      y: Math.max(0, Math.min(1, e.nativeEvent.locationY / size.current.height)),
    };
  }
  function move(e: GestureResponderEvent) {
    if (draft.current.length >= 256) return;
    draft.current = [...draft.current, point(e)];
    setWorking(draft.current);
  }
  function finish() {
    if (draft.current.length > 1) update([...saved.current, draft.current]);
    draft.current = [];
    setWorking([]);
    active(false);
  }
  return (
    <View
      accessibilityLabel={t('Signature drawing surface')}
      testID="signature-surface"
      onLayout={(e) => {
        size.current = e.nativeEvent.layout;
      }}
      onStartShouldSetResponder={() => strokes.length < 32}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(e) => {
        draft.current = [];
        active(true);
        move(e);
      }}
      onResponderMove={move}
      onResponderRelease={finish}
      onResponderTerminate={finish}
      style={{
        height: 155,
        backgroundColor: 'white',
        borderWidth: 1,
        borderColor: colors.rule,
        borderRadius: 8,
        overflow: 'hidden',
        ...(Platform.OS === 'web' ? { touchAction: 'none' } : {}),
      }}
    >
      <View
        pointerEvents="none"
        style={{
          position: 'absolute',
          left: 12,
          right: 12,
          bottom: 24,
          borderBottomWidth: 1,
          borderColor: colors.rule,
        }}
      />
      <Svg
        pointerEvents="none"
        width="100%"
        height="100%"
        viewBox="0 0 1000 400"
        preserveAspectRatio="none"
      >
        {[...strokes, working]
          .filter((a) => a.length)
          .map((a, i) => (
            <Polyline
              key={i}
              points={a.map((p) => [p.x * 1000, p.y * 400].join(',')).join(' ')}
              fill="none"
              stroke={colors.forest}
              strokeWidth={4}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ))}
      </Svg>
    </View>
  );
}
