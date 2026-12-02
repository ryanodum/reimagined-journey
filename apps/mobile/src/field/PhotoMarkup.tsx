import { t } from '../locale';
import { useEffect, useRef, useState } from 'react';
import { FieldText as Text } from '../FieldText';
import { Image, Platform, View, type GestureResponderEvent } from 'react-native';
import Svg, { Ellipse, Rect, Polyline, Text as SvgText } from 'react-native-svg';
import { randomUUID } from 'expo-crypto';

import { graph, url, fieldUploadHeaders, describe } from '../transport';
import { Button, Input, s, colors } from '../ui';
type Asset = { id: string; name: string; mimeType: string };
export type PhotoParent = 'request' | 'quote' | 'expense' | 'receipt';
type Point = { x: number; y: number };
type Mark = {
  kind: 'stroke' | 'rectangle' | 'ellipse' | 'text';
  points: Point[];
  color: string;
  width: number;
  text?: string;
};
export type Picture = {
  parentId: string;
  asset: Asset;
  purpose?: 'note' | 'checklist';
  record?: PhotoParent;
  mediaKind?: 'line' | 'intro' | 'gallery' | 'attachment';
};
export function Photo({ picture, onSave }: { picture: Picture; onSave?: (id: string) => void }) {
  const { asset, parentId, purpose, record, mediaKind } = picture,
    [original, setOriginal] = useState(asset.id),
    [permitted, setPermitted] = useState(!record),
    [open, setOpen] = useState(false),
    [marks, setMarks] = useState<Mark[]>([]),
    [rev, setRev] = useState(0),
    [rendered, setRendered] = useState<string | null>(null),
    [tool, setTool] = useState<Mark['kind']>('stroke'),
    [text, setText] = useState(''),
    [color, setColor] = useState('#B8282F'),
    [ratio, setRatio] = useState(4 / 3),
    [busy, setBusy] = useState(false),
    [err, setErr] = useState('');
  const working = useRef<Mark | null>(null),
    [ink, setInk] = useState<Mark | null>(null),
    box = useRef({ width: 1, height: 1 }),
    parent = { kind: 'visit', id: parentId };
  const path = record
    ? '/v1/record-photos/' + record + '/' + parentId + '/'
    : '/v1/field-records/visit/' + parentId + '/assets/';
  useEffect(() => {
    let live = true;
    type State = {
      drawing: Mark[];
      revision: number;
      renderedId: string | null;
      originalId?: string;
      editable?: boolean;
    };
    const query = record
      ? 'query($record:String!,$r:ID!,$a:ID!,$mode:String){state:recordPhoto(kind:$record,recordId:$r,assetId:$a,mediaKind:$mode){originalId editable revision renderedId drawing{kind color width text points{x y}}}}'
      : 'query($p:WorkParent!,$a:ID!){state:fieldAnnotation(parent:$p,assetId:$a){revision renderedId drawing{kind color width text points{x y}}}}';
    graph<{ state: State }>(
      query,
      record
        ? { record, r: parentId, a: asset.id, mode: mediaKind }
        : { p: { kind: 'visit', id: parentId }, a: asset.id }
    )
      .then(({ state }) => {
        if (live) {
          setMarks(state.drawing);
          setRev(state.revision);
          setRendered(state.renderedId);
          setOriginal(state.originalId ?? asset.id);
          setPermitted(state.editable ?? true);
        }
      })
      .catch((e) => live && setErr(describe(e)));
    return () => {
      live = false;
    };
  }, [asset.id, parentId, record, mediaKind]);
  function point(e: GestureResponderEvent) {
    const bound = (n: number) => Math.max(0, Math.min(1, n));
    return {
      x: bound(e.nativeEvent.locationX / box.current.width),
      y: bound(e.nativeEvent.locationY / box.current.height),
    };
  }
  function begin(e: GestureResponderEvent) {
    const p = point(e);
    working.current = {
      kind: tool,
      color,
      width: 0.01,
      points: tool === 'text' ? [p] : [p, p],
      ...(tool === 'text' ? { text } : {}),
    };
    setInk(working.current);
  }
  function move(e: GestureResponderEvent) {
    const mark = working.current;
    if (!mark || mark.kind === 'text' || mark.points.length >= 2000) return;
    const p = point(e);
    working.current = { ...mark, points: mark.kind === 'stroke' ? [...mark.points, p] : [mark.points[0], p] };
    setInk(working.current);
  }
  function finish() {
    const m = working.current;
    if (m) {
      setMarks((v) => [...v, m]);
      working.current = null;
      setInk(null);
    }
  }
  async function save() {
    setErr('');
    setBusy(true);
    try {
      const query = record
        ? 'mutation($i:RecordPhotoInput!){saved:annotateRecordPhoto(input:$i){revision renderedId}}'
        : 'mutation($i:FieldPhotoMarkupInput!){saved:annotateFieldPhoto(input:$i){revision renderedId}}';
      const r = await graph<{ saved: { revision: number; renderedId: string } }>(query, {
        i: {
          ...(record ? { kind: record, recordId: parentId, mediaKind } : { parent, purpose }),
          commandId: randomUUID(),
          assetId: original,
          expectedRevision: rev,
          drawing: marks,
        },
      });
      setRev(r.saved.revision);
      setRendered(r.saved.renderedId);
      onSave?.(r.saved.renderedId);
      setOpen(false);
    } catch (e) {
      setErr(describe(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 8 }}>
      <Text style={s.small}>
        {asset.name}
        {rev ? t(' · Markup v') + rev : ''}
      </Text>
      <View
        style={{
          width: '100%',
          aspectRatio: ratio,
          maxHeight: 390,
          overflow: 'hidden',
          borderRadius: 8,
          backgroundColor: colors.sage,
          ...(Platform.OS === 'web' ? { touchAction: 'none' as const } : {}),
        }}
        onLayout={(e) => {
          box.current = e.nativeEvent.layout;
        }}
        onStartShouldSetResponder={() =>
          open && !busy && (tool !== 'text' || !!text.trim()) && marks.length < 200
        }
        onResponderTerminationRequest={() => !open}
        onResponderGrant={begin}
        onResponderMove={move}
        onResponderRelease={finish}
        onResponderTerminate={finish}
      >
        <Image
          accessible
          accessibilityLabel={asset.name}
          source={{
            uri: url(path + (open ? original : (rendered ?? asset.id)) + '/preview'),
            headers: fieldUploadHeaders(),
          }}
          style={{ width: '100%', height: '100%' }}
          resizeMode="stretch"
          onLoad={(e) => {
            const event = e.nativeEvent;
            // Native supplies source dimensions. React Native Web wraps the DOM
            // image load event, whose target carries its intrinsic dimensions.
            const target = (event as unknown as { target?: {naturalWidth?:number;naturalHeight?:number} }).target;
            const width = event.source?.width ?? target?.naturalWidth;
            const height = event.source?.height ?? target?.naturalHeight;
            if (width && height) setRatio(width / height);
          }}
        />
        {open && (
          <View pointerEvents="none" style={{ position: 'absolute', inset: 0 }}>
            <Svg width="100%" height="100%" viewBox="0 0 1000 1000" preserveAspectRatio="none">
              {[...marks, ...(ink ? [ink] : [])].map((m, i) => {
                const a = m.points[0],
                  b = m.points.at(-1)!,
                  stroke = { stroke: m.color, strokeWidth: m.width * 1000, fill: 'none' };
                if (m.kind === 'text')
                  return (
                    <SvgText key={i} fill={m.color} fontSize={m.width * 4000} x={a.x * 1000} y={a.y * 1000}>
                      {m.text}
                    </SvgText>
                  );
                if (m.kind === 'rectangle')
                  return (
                    <Rect
                      key={i}
                      {...stroke}
                      x={Math.min(a.x, b.x) * 1000}
                      y={Math.min(a.y, b.y) * 1000}
                      width={Math.abs(a.x - b.x) * 1000}
                      height={Math.abs(a.y - b.y) * 1000}
                    />
                  );
                if (m.kind === 'ellipse')
                  return (
                    <Ellipse
                      key={i}
                      {...stroke}
                      cx={(a.x + b.x) * 500}
                      cy={(a.y + b.y) * 500}
                      rx={Math.abs(a.x - b.x) * 500}
                      ry={Math.abs(a.y - b.y) * 500}
                    />
                  );
                return (
                  <Polyline
                    key={i}
                    {...stroke}
                    points={m.points.map((p) => [1000 * p.x, 1000 * p.y].join(',')).join(' ')}
                  />
                );
              })}
            </Svg>
          </View>
        )}
      </View>
      <Button disabled={!permitted} onPress={() => setOpen((v) => !v)}>
        {open ? t('Close photo editor') : t('Mark up photo')}
      </Button>
      {open && (
        <>
          <View style={s.row}>
            {(['stroke', 'rectangle', 'ellipse', 'text'] as const).map((k) => (
              <Button key={k} variant={tool === k ? 'primary' : 'secondary'} onPress={() => setTool(k)}>
                {t(k)}
              </Button>
            ))}
          </View>
          <View style={s.row}>
            {['#B8282F', '#145D46', '#17242E', '#FFFFFF'].map((c) => (
              <Button key={c} variant={color === c ? 'primary' : 'secondary'} onPress={() => setColor(c)}>
                {t({ '#B8282F': 'Red', '#145D46': 'Green', '#17242E': 'Black', '#FFFFFF': 'White' }[c] ?? c)}
              </Button>
            ))}
          </View>
          {tool === 'text' && <Input label={t('Caption')} value={text} onChangeText={setText} />}
          <View style={s.row}>
            <Button disabled={!marks.length || busy} onPress={() => setMarks((v) => v.slice(0, -1))}>
              {t('Undo mark')}
            </Button>
            <Button disabled={!marks.length || busy} onPress={save}>
              {t('Save marked copy')}
            </Button>
          </View>
        </>
      )}
      {!!err && (
        <Text accessibilityRole="alert" style={{ color: colors.alert }}>
          {err}
        </Text>
      )}
    </View>
  );
}

export function RecordPhotoControl({
  record,
  mediaKind,
  parentId,
  assetId,
  name,
  onSave,
}: {
  record: PhotoParent;
  mediaKind?: Picture['mediaKind'];
  parentId: string;
  assetId: string;
  name: string;
  onSave?: (id: string) => void;
}) {
  const [expanded, show] = useState(false);
  return (
    <View>
      <Button onPress={() => show((v) => !v)}>{t(expanded ? 'Close image' : 'Open photo tools')}</Button>
      {expanded && (
        <Photo
          picture={{ record, mediaKind, parentId, asset: { id: assetId, name, mimeType: 'image/png' } }}
          onSave={onSave}
        />
      )}
    </View>
  );
}
