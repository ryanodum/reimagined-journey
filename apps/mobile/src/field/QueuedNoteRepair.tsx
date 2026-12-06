import { useState } from 'react';
import { View } from 'react-native';
import { fieldNoteLimitMessage, fieldNoteTooLong } from '../../../../packages/contracts/src/field-offline';
import { t } from '../locale';
import { Button, Input, Notice, s } from '../ui';

export function QueuedNoteRepair({ original, hasPhotos, busy, save }: {
  original: string;
  hasPhotos: boolean;
  busy: boolean;
  save: (text: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (draft === null) return <Button disabled={busy} onPress={() => setDraft(original)}>{t('Edit queued note')}</Button>;
  const tooLong = fieldNoteTooLong(draft);
  return (
    <View style={s.stack}>
      <Input label={t('Queued note text')} value={draft} multiline onChangeText={setDraft} editable={!saving} />
      {tooLong && <Notice text={t(fieldNoteLimitMessage)} error />}
      <Button disabled={busy || saving || tooLong || (!hasPhotos && !draft.trim())}
        onPress={async () => {
          setSaving(true);
          try { await save(draft); } finally { setSaving(false); }
        }}>{t('Save corrected note')}</Button>
      <Button disabled={saving} onPress={() => setDraft(null)}>{t('Cancel')}</Button>
    </View>
  );
}
