import {t,currentLanguage} from '../locale';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FieldText as Text } from '../FieldText';
import { Image, Platform, View, type GestureResponderEvent } from 'react-native';
import Svg, { Ellipse, Rect, Polyline, Text as SvgText } from 'react-native-svg';
import { randomUUID } from 'expo-crypto';
import {ClientFiles} from './ClientFiles';
import {saveRecordFile} from './save-record-file';
import { graph, url, fieldUploadHeaders, describe } from '../transport';
import { Button, Input, s, colors } from '../ui';
type Asset = { id: string; mimeType: string; name: string };
type Note = { id: string; body: string; pinned: boolean; createdAt: string; assets: Asset[] };
type Checklist = { id: string; name: string; questions: { prompt: string; assets: Asset[] }[] };
type Notice = { id: string; body: string; readAt: string | null; parentId: string; kind: string };
type Point = { x: number; y: number };
type Mark = {
  kind: 'stroke' | 'rectangle' | 'ellipse' | 'text';
  points: Point[];
  color: string;
  width: number;
  text?: string;
};
type Picture = { parentId: string; asset: Asset; purpose: 'note' | 'checklist' };
function Photo({ picture }: { picture: Picture }) {
  const { asset, parentId, purpose } = picture,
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
  const path = '/v1/field-records/visit/' + parentId + '/assets/';
  useEffect(() => {
    let live = true;
    graph<{ fieldAnnotation: { revision: number; renderedId: string | null; drawing: Mark[] } }>(
      'query($p:WorkParent!,$a:ID!){fieldAnnotation(parent:$p,assetId:$a){revision renderedId drawing{kind color width text points{x y}}}}',
      { p: { kind: 'visit', id: parentId }, a: asset.id }
    )
      .then((r) => {
        if (live) {
          setMarks(r.fieldAnnotation.drawing);
          setRev(r.fieldAnnotation.revision);
          setRendered(r.fieldAnnotation.renderedId);
        }
      })
      .catch((e) => live && setErr(describe(e)));
    return () => {
      live = false;
    };
  }, [asset.id, parentId]);
  function point(e: GestureResponderEvent) {
    const bound = (n: number) => Math.max(0, Math.min(1, n));
    return {
      x: bound(e.nativeEvent.locationX / box.current.width),
      y: bound(e.nativeEvent.locationY / box.current.height)
    };
  }
  function begin(e: GestureResponderEvent) {
    const p = point(e);
    working.current = {
      kind: tool,
      color,
      width: 0.01,
      points: tool === 'text' ? [p] : [p, p],
      ...(tool === 'text' ? { text } : {})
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
      const r = await graph<{ annotateFieldPhoto: { revision: number; renderedId: string } }>(
        'mutation($i:FieldPhotoMarkupInput!){annotateFieldPhoto(input:$i){revision renderedId}}',
        {
          i: {
            parent,
            commandId: randomUUID(),
            assetId: asset.id,
            expectedRevision: rev,
            purpose,
            drawing: marks
          }
        }
      );
      setRev(r.annotateFieldPhoto.revision);
      setRendered(r.annotateFieldPhoto.renderedId);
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
        {rev ? t(" · Markup v") + rev : ''}
      </Text>
      <View
        style={{
          width: '100%',
          aspectRatio: ratio,
          maxHeight: 390,
          overflow: 'hidden',
          borderRadius: 8,
          backgroundColor: colors.sage,
          ...(Platform.OS === 'web' ? { touchAction: 'none' as const } : {})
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
            uri: url(path + (open ? asset.id : (rendered ?? asset.id)) + '/preview'),
            headers: fieldUploadHeaders()
          }}
          style={{ width: '100%', height: '100%' }}
          resizeMode="stretch"
          onLoad={(e) => {
            const { width, height } = e.nativeEvent.source;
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
      <Button onPress={() => setOpen((v) => !v)}>{open ? t("Close photo editor") : t("Mark up photo")}</Button>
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
          {tool === 'text' && <Input label={t("Caption")} value={text} onChangeText={setText} />}
          <View style={s.row}>
            <Button disabled={!marks.length || busy} onPress={() => setMarks((v) => v.slice(0, -1))}>{t("Undo mark")}</Button>
            <Button disabled={!marks.length || busy} onPress={save}>{t("Save marked copy")}</Button>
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
export function VisitRecords({ visitId, online }: { visitId: string; online: boolean }) {
  const [open, setOpen] = useState(false),
    [notes, setNotes] = useState<Note[]>([]),
    [checks, setChecks] = useState<Checklist[]>([]),
    [notices, setNotices] = useState<Notice[]>([]),
    [selected, setSelected] = useState<Picture | null>(null),
    [err, setErr] = useState(''),
    [busy, setBusy] = useState(false),
    [info, setInfo] = useState('');
  const load = useCallback(async () => {
    const p = { kind: 'visit', id: visitId };
    const r = await graph<{ fieldNotes: Note[]; fieldChecklists: Checklist[] }>(
      'query($p:WorkParent!){fieldNotes(parent:$p){id body pinned createdAt assets{id name mimeType}} fieldChecklists(parent:$p){id name questions{prompt assets{id name mimeType}}}}',
      { p }
    );
    const feed = await graph<{ fieldMentions: Notice[] }>('{fieldMentions{id body readAt parentId kind}}');
    return { notes: r.fieldNotes, checklists: r.fieldChecklists, feed: feed.fieldMentions };
  }, [visitId]);
  useEffect(() => {
    let live = true;
    if (!open || !online) {
      setSelected(null);
      return;
    }
    const refresh = () =>
      load()
        .then((r) => {
          if (live) {
            setNotes(r.notes);
            setChecks(r.checklists);
            setNotices(r.feed);
          }
        })
        .catch((e) => live && setErr(describe(e)));
    void refresh();
    const timer = setInterval(refresh, 60000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [load, open, online]);
  async function action(work: () => Promise<void>) {
    setBusy(true);
    setErr('');
    try {
      await work();
      const r = await load();
      setNotes(r.notes);
      setChecks(r.checklists);
      setNotices(r.feed);
    } catch (e) {
      setErr(describe(e));
    } finally {
      setBusy(false);
    }
  }
  if (!online) return null;
  return (
    <View style={{ gap: 9 }}>
      <ClientFiles visitId={visitId}/>
      <Button onPress={() => setOpen((v) => !v)}>
        {open ? t("Close visit records") : t("Open visit records")}
      </Button>
      {open && (
        <>
          <Text style={s.h2}>{t("Visit notes")}</Text>
          {!notes.length && <Text style={s.small}>{t("No visit notes.")}</Text>}
          {notes.map((n) => (
            <View
              key={n.id}
              style={{ gap: 6, borderBottomWidth: 1, borderColor: colors.rule, paddingBottom: 8 }}
            >
              <Text style={s.small}>
                {n.pinned ? t("Pinned · ") : ''}
                {new Date(n.createdAt).toLocaleString(currentLanguage())}
              </Text>
              <Text style={s.p}>{n.body}</Text>
              {n.assets
                .filter((a) => a.mimeType.startsWith('image/'))
                .map((a) => (
                  <Button
                    key={a.id}
                    onPress={() => setSelected({ parentId: visitId, asset: a, purpose: 'note' })}
                  >
                    {a.name}
                  </Button>
                ))}
              {n.assets.map(asset=><Button key={'download-'+asset.id} disabled={busy} onPress={async()=>{
                setBusy(true);setErr('');
                try{await saveRecordFile('/v1/field-records/visit/'+visitId+'/assets/'+asset.id,asset.name);setInfo('Download started.');}
                catch(e){setErr(describe(e));}finally{setBusy(false);}
              }}>{'Download '+asset.name}</Button>)}
              <View style={s.row}>
                <Button
                  disabled={busy}
                  onPress={() =>
                    action(async () => {
                      await graph('mutation($i:WorkNoteLink!){linkOrPinNote(input:$i){id}}', {
                        i: {
                          commandId: randomUUID(),
                          parent: { kind: 'visit', id: visitId },
                          noteId: n.id,
                          pin: !n.pinned
                        }
                      });
                    })
                  }
                >
                  {n.pinned ? t("Unpin note") : t("Pin note")}
                </Button>
                <Button
                  disabled={busy}
                  onPress={() =>
                    action(async () => {
                      const r = await graph<{ mentionTeamMembers: { delivered: string[] } }>(
                        'mutation($i:WorkMentionInput!){mentionTeamMembers(input:$i){delivered}}',
                        {
                          i: {
                            commandId: randomUUID(),
                            parent: { kind: 'visit', id: visitId },
                            noteId: n.id,
                            group: 'assignees'
                          }
                        }
                      );
                      setInfo(t("New mentions delivered: ") + r.mentionTeamMembers.delivered.length);
                    })
                  }
                >{t("Mention assigned team")}</Button>
              </View>
            </View>
          ))}
          {checks.flatMap((c) =>
            c.questions.flatMap((q) =>
              q.assets.map((a) => (
                <Button
                  key={a.id}
                  onPress={() => setSelected({ parentId: visitId, asset: a, purpose: 'checklist' })}
                >
                  {c.name + ' · ' + a.name}
                </Button>
              ))
            )
          )}
          {selected && <Photo key={selected.asset.id} picture={selected} />}
          <Text style={s.h2}>{t("My mentions")}</Text>
          {!notices.length && <Text style={s.small}>{t("No mentions.")}</Text>}
          {notices.map((n) => (
            <View key={n.id}>
              <Text style={s.p}>{n.body}</Text>
              {n.readAt ? (
                <Text style={s.small}>{t("Read")}</Text>
              ) : (
                <Button
                  disabled={busy}
                  onPress={() =>
                    action(async () => {
                      await graph('mutation($id:ID!){markMentionRead(id:$id){id}}', { id: n.id });
                    })
                  }
                >{t("Mark read")}</Button>
              )}
            </View>
          ))}
          {!!err && (
            <Text accessibilityRole="alert" style={{ color: colors.alert }}>
              {err}
            </Text>
          )}
          {!!info && <Text style={s.small}>{info}</Text>}
        </>
      )}
    </View>
  );
}
