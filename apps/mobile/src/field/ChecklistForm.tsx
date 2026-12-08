import { t } from '../locale';
import { useEffect, useRef, useState } from 'react';
import { FieldText as Text } from '../FieldText';
import { LocalDateTime } from './LocalDateTime';
import { describe } from '../transport';
import { View } from 'react-native';
import type { FieldChecklist } from '../../../../packages/contracts/src/field-records';
import type {
  FieldDayStore,
  StoredPhoto,
  QueueEntry,
} from '../../../../packages/domains/src/field-sync-store';
import { SignaturePad, type Point } from '../Signature';
import { Button, Check, Heading, Input, Notice, s } from '../ui';
export function checklistValues(form: FieldChecklist, ops: QueueEntry[]) {
  const start: Record<string, unknown> = Object.fromEntries(form.questions.map((q) => [q.id, q.value]));
  for (const item of ops) {
    const b = item.body;
    if (
      b.kind === 'save_checklist' &&
      b.instanceId === form.id &&
      item.status !== 'superseded' &&
      (item.status !== 'done' || (item.result?.revision ?? 0) > form.revision)
    )
      for (const answer of b.answers) start[answer.questionId] = answer.value;
  }
  return start;
}
export function ChecklistForm({
  form,
  store,
  visitId,
  markDirty,
  ops,
  pick,
  save,
  disabled,
  drawing,
}: {
  form: FieldChecklist;
  store: FieldDayStore;
  markDirty: (dirty: boolean) => void;
  visitId: string;
  ops: QueueEntry[];
  pick: (camera:boolean,limit:number) => Promise<StoredPhoto[]>;
  save: (answers: { questionId: string; value: unknown }[], photos: StoredPhoto[]) => Promise<void>;
  disabled: boolean;
  drawing: (v: boolean) => void;
}) {
  const start = checklistValues(form, ops);
  const [edits, setEdits] = useState<Record<string, unknown>>({}),
    [ready, setReady] = useState(false),
    [revision, setRevision] = useState(form.revision),
    [photos, setPhotos] = useState<StoredPhoto[]>([]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const latest = useRef(edits);
  useEffect(() => {
    let live = true;
    store
      .checklistDraft(visitId, form.id)
      .then((draft) => {
        if (!live) return;
        if (draft) {
          markDirty(true);
          latest.current = draft.answers;
          setEdits(draft.answers);
          setRevision(draft.revision);
          setPhotos(draft.photos);
        }
        setReady(true);
      })
      .catch((e) => live && setError(describe(e)));
    return () => {
      live = false;
    };
  }, [store, visitId, form.id]);
  const dirty = Object.keys(edits);
  const changed = dirty.length > 0 && revision !== form.revision;
  const values = { ...start, ...edits };
  function set(id: string, value: unknown, photo?: StoredPhoto) {
    const base = Object.keys(latest.current).length ? revision : form.revision;
    const next = { ...latest.current, [id]: value };
    markDirty(true);
    const previous=latest.current;
    latest.current = next;
    setEdits(next);
    setRevision(base);
    return store.saveChecklistDraft(visitId, form.id, base, next, photo).catch(e=>{
      if (latest.current===next && photo) {latest.current=previous;setEdits(previous);}
      setError(describe(e));
      if (photo) throw e;
    });
  }
  const locked = disabled || busy || !ready;
  const photoCount = form.questions
    .filter((q) => q.kind === 'photo')
    .reduce((count, q) => {
      const v = values[q.id];
      return count + (Array.isArray(v) ? v.length : 0);
    }, 0);
  return (
    <View style={s.panel}>
      <Heading small>{form.name}</Heading>
      <Notice text={error} error />
      {form.questions.map((q) => {
        const value = values[q.id];
        const label = q.prompt + (q.required ? t(' (required)') : '');
        const list = Array.isArray(value) ? (value as string[]) : [];
        if (q.kind === 'checkbox')
          return (
            <Check key={q.id} checked={value === true} disabled={locked} onPress={() => set(q.id, !value)}>
              {label}
            </Check>
          );
        if (q.kind === 'single_select' || q.kind === 'multi_select')
          return (
            <View key={q.id} style={s.stack}>
              <Text style={s.strong}>{label}</Text>
              {q.options.map((o) => (
                <Check
                  key={o}
                  disabled={locked}
                  checked={q.kind === 'single_select' ? value === o : list.includes(o)}
                  onPress={() =>
                    set(
                      q.id,
                      q.kind === 'single_select'
                        ? o
                        : list.includes(o)
                          ? list.filter((x) => x !== o)
                          : [...list, o],
                    )
                  }
                >
                  {o}
                </Check>
              ))}
            </View>
          );
        if (q.kind === 'photo')
          return (
            <View key={q.id} style={s.stack}>
              <Text style={s.strong}>{label}</Text>
              <Text style={s.small}>
                {list.length}
                {t(' photos')}
              </Text>
              {[true,false].map(camera=><Button key={String(camera)} variant={camera?'primary':'secondary'}
                disabled={locked || photoCount>=10} onPress={async()=>{
                  setBusy(true);setError('');
                  try {
                    let answer=list;
                    for (const file of await pick(camera,10-photoCount)) {
                      if (file.size>=50000000) throw Error(t('Checklist photos must be under 50 MB.'));
                      answer=[...new Set([...answer,'local:'+file.hash])];
                      await set(q.id,answer,file);
                      setPhotos(prev=>[...prev.filter(p=>p.hash!==file.hash),file]);
                    }
                  } catch(e){setError(describe(e));} finally {setBusy(false);}
                }}>{t(camera?'Take photo':'Add checklist photo')}</Button>)}
            </View>
          );
        if (q.kind === 'signature') {
          const signature = (value ?? {}) as { name?: string; strokes?: Point[][] };
          return (
            <View key={q.id} style={s.stack}>
              <Text style={s.strong}>{label}</Text>
              <Input
                label={t('Signer name')}
                editable={!locked}
                value={signature.name ?? ''}
                onChangeText={(name) => set(q.id, { ...signature, name })}
              />
              {!locked && (
                <SignaturePad
                  strokes={signature.strokes ?? []}
                  update={(strokes) => set(q.id, { ...signature, strokes })}
                  active={drawing}
                />
              )}
            </View>
          );
        }
        if (q.kind==='date') return <LocalDateTime key={q.id} label={label} value={String(value ?? '')} disabled={locked} onChange={v=>void set(q.id,v)}/>;
        return (
          <Input
            key={q.id}
            label={label}
            editable={!locked}
            keyboardType={q.kind === 'number' ? 'decimal-pad' : 'default'}
            value={value == null ? '' : String(value)}
            onChangeText={(v) => set(q.id, v)}
          />
        );
      })}
      {changed && (
        <View>
          <Notice text={t('Checklist changed. Review the saved answers before applying your draft.')} />
          {form.questions
            .filter((q) => dirty.includes(q.id))
            .map((q) => (
              <Text key={q.id}>{q.prompt + ' · ' + answerLabel(q.kind,start[q.id])}</Text>
            ))}
          <Button
            disabled={locked}
            onPress={async () => {
              try {
                await store.saveChecklistDraft(visitId, form.id, form.revision, latest.current);
                setRevision(form.revision);
              } catch (e) {
                setError(describe(e));
              }
            }}
          >
            {t('Keep my answers for this revision')}
          </Button>
        </View>
      )}
      <Button
        disabled={locked || changed || !dirty.length}
        onPress={async () => {
          setBusy(true);
          setError('');
          try {
            const answers = dirty.map((id) => {
              const q = form.questions.find((f) => f.id === id)!,
                raw = values[id];
              if (!q) throw new Error(t('A question was removed. Review or discard this draft in Wrap up.'));
              if (q.kind === 'number') {
                if (raw === '' || !Number.isFinite(Number(raw)))
                  throw new Error(t('Enter a valid number for ') + q.prompt);
                return { questionId: id, value: Number(raw) };
              }
              if (q.kind === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(String(raw)))
                throw new Error(t('Enter a calendar date for ') + q.prompt);
              return { questionId: id, value: raw };
            });
            await save(answers, photos);
            markDirty(false);
            latest.current = {};
            setEdits({});
            setPhotos([]);
          } catch (e) {
            setError(e instanceof Error ? e.message : t('Unable to save the checklist.'));
          } finally {
            setBusy(false);
          }
        }}
      >
        {t('Save checklist')}
      </Button>
    </View>
  );
}

function answerLabel(kind:string,value:unknown) {
  if (value==null || value==='') return t('Unanswered');
  if (kind==='signature') return (value as {name?:string}).name || t('Unanswered');
  if (Array.isArray(value)) return kind==='photo' ? value.length+t(' photos') : value.join(', ');
  if (typeof value==='boolean') return t(value?'Yes':'No');
  return String(value);
}
