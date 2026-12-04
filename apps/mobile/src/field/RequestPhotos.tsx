import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { FieldText as Text } from '../FieldText';
import { Button, Notice, s } from '../ui';
import { graph, describe } from '../transport';
import { t } from '../locale';
import { RecordPhotoControl } from './PhotoMarkup';
type Row = { id: string; summary: string };
type File = { assetId: string; name: string; mimeType: string };
export function RequestPhotos() {
  const [open, setOpen] = useState(false),
    [rows, setRows] = useState<Row[]>([]),
    [selected, setSelected] = useState<Row | null>(null),
    [files, setFiles] = useState<File[]>([]),
    [busy, setBusy] = useState(false),
    [more, setMore] = useState(false),
    [error, setError] = useState('');
  async function load(after: string | null) {
    setBusy(true);
    setError('');
    try {
      const { intakeRequests: r } = await graph<{ intakeRequests: Row[] }>(
        'query($after:ID){intakeRequests(limit:25,afterId:$after){id summary}}',
        { after }
      );
      setRows((old) => (after ? [...old, ...r] : r));
      setMore(r.length === 25);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (open) void load(null);
    else {
      setSelected(null);
      setFiles([]);
    }
  }, [open]);
  return (
    <View style={s.panel}>
      <Button onPress={() => setOpen((v) => !v)}>
        {t(open ? 'Close request photos' : 'Request photos')}
      </Button>
      {open && selected ? (
        <>
          <Button onPress={() => setSelected(null)}>{t('Back to requests')}</Button>
          <Text>{selected.summary}</Text>
          {!files.length && <Text>{t('No request photos.')}</Text>}
          {files.map((f) => (
            <RecordPhotoControl
              key={f.assetId}
              record="request"
              parentId={selected.id}
              assetId={f.assetId}
              name={f.name}
            />
          ))}
        </>
      ) : (
        open && (
          <>
            {rows.map((r) => (
              <Button
                key={r.id}
                disabled={busy}
                onPress={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    const { intakeRequest: d } = await graph<{ intakeRequest: { uploads: File[] } }>(
                      'query($id:ID!){intakeRequest(requestId:$id){uploads{assetId name mimeType}}}',
                      { id: r.id }
                    );
                    setFiles(d.uploads.filter((f) => f.mimeType.startsWith('image/')));
                    setSelected(r);
                  } catch (e) {
                    setError(describe(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {r.summary}
              </Button>
            ))}
            {more && (
              <Button disabled={busy} onPress={() => void load(rows.at(-1)!.id)}>
                {t('More requests')}
              </Button>
            )}
          </>
        )
      )}
      {open && !!error && <Notice text={error} />}
    </View>
  );
}
