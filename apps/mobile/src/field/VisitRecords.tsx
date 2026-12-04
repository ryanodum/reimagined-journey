import {t,currentLanguage} from '../locale';
import { useCallback, useEffect, useState } from 'react';
import { FieldText as Text } from '../FieldText';
import { View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import {ClientFiles} from './ClientFiles';
import {saveRecordFile} from './save-record-file';
import { graph, describe } from '../transport';
import { Button, s, colors } from '../ui';
type Asset = { id: string; mimeType: string; name: string };
type Note = { id: string; body: string; pinned: boolean; createdAt: string; assets: Asset[] };
type Checklist = { id: string; name: string; questions: { prompt: string; assets: Asset[] }[] };
type Notice = { id: string; body: string; readAt: string | null; parentId: string; kind: string };
import {Photo,type Picture} from './PhotoMarkup';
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
