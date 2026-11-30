import { useEffect, useState } from 'react';
import { Text, View, Image } from 'react-native';
import { Button, Input, colors, s } from '../ui';
import { t, currentLanguage } from '../locale';
import { graph, describe, url, fieldUploadHeaders } from '../transport';
import { saveRecordFile } from './save-record-file';
type Asset = {
  id: string;
  originKey: string;
  name: string;
  mimeType: string;
  source: string;
  title: string;
  createdAt: string;
  sourceAuthorName: string | null;
  uploaderName: string | null;
};
const fields = 'id originKey name mimeType source title createdAt sourceAuthorName uploaderName';
const labels: Record<string, string> = {
  note: 'Note attachments',
  checklist: 'Checklist photos',
  quote: 'Quote attachments',
  upload: 'Client uploads'
};
function path(a: Asset, view: string) {
  return '/v1/media-library/' + a.id + '?origin=' + encodeURIComponent(a.originKey) + '&view=' + view;
}
export function ClientFiles({ visitId }: { visitId: string }) {
  const [client, setClient] = useState(''),
    [opened, setOpened] = useState(false),
    [query, setQuery] = useState(''),
    [search, setSearch] = useState(''),
    [source, setSource] = useState(''),
    [type, setType] = useState(''),
    [from, setFrom] = useState(''),
    [through, setThrough] = useState(''),
    [property, setProperty] = useState(''),
    [properties, setProperties] = useState<{ id: string; addressLine: string }[]>([]),
    [items, setItems] = useState<Asset[]>([]),
    [selected, setSelected] = useState<Asset | null>(null),
    [cursor, setCursor] = useState<string | null>(null),
    [version, reload] = useState(0),
    [busy, setBusy] = useState(false),
    [err, setErr] = useState('');
  useEffect(() => {
    let on = true;
    setClient('');
    setSelected(null);
    setOpened(false);
    graph<{ visitClientLibrary: { id: string } }>('query($v:ID!){visitClientLibrary(visitId:$v){id}}', {
      v: visitId
    })
      .then((r) => on && setClient(r.visitClientLibrary.id))
      .catch(() => on && setClient(''));
    return () => {
      on = false;
    };
  }, [visitId]);
  useEffect(() => {
    let on = true;
    if (client && opened)
      graph<{ clientDetail: { properties: { id: string; addressLine: string }[] } }>(
        'query($id:ID!){clientDetail(clientId:$id){properties{id addressLine}}}',
        { id: client }
      )
        .then((r) => on && setProperties(r.clientDetail.properties))
        .catch(() => on && setProperties([]));
    return () => {
      on = false;
    };
  }, [client, opened]);
  const load = (after: string | null) =>
    graph<{ page: { items: Asset[]; nextCursor: string | null } }>(
      search
        ? 'query($id:ID!,$q:String!,$f:ClientMediaFilter,$after:String){page:searchClientMedia(clientId:$id,query:$q,filter:$f,after:$after){items{' +
            fields +
            '} nextCursor}}'
        : 'query($id:ID!,$f:ClientMediaFilter,$after:String){page:clientMedia(clientId:$id,filter:$f,after:$after){items{' +
            fields +
            '} nextCursor}}',
      {
        id: client,
        ...(search ? { q: search } : {}),
        f: {
          source: source || undefined,
          mime: type || undefined,
          from: from || undefined,
          through: through || undefined,
          propertyId: property || undefined
        },
        after
      }
    );
  useEffect(() => {
    let on = true;
    if (!client || !opened) return;
    setBusy(true);
    setSelected(null);
    setErr('');
    load(null)
      .then((r) => {
        if (on) {
          setItems(r.page.items);
          setCursor(r.page.nextCursor);
        }
      })
      .catch((e) => on && setErr(describe(e)))
      .finally(() => on && setBusy(false));
    return () => {
      on = false;
    };
  }, [client, opened, search, source, type, property, version]);
  if (!client) return null;
  return (
    <View style={s.panel}>
      <Button onPress={() => setOpened((v) => !v)}>
        {t(opened ? 'Close client files' : 'Client files and media')}
      </Button>
      {opened && (
        <>
          <Input label={t('Search files and photos')} value={query} onChangeText={setQuery} />
          <View style={s.row}>
            {[['', 'All sources'], ...Object.entries(labels)].map(([v, l]) => (
              <Button key={l} variant={source === v ? 'primary' : 'secondary'} onPress={() => setSource(v)}>
                {t(l)}
              </Button>
            ))}
          </View>
          <View style={s.row}>
            {[
              ['', 'All files'],
              ['image', 'Images'],
              ['document', 'Documents']
            ].map(([v, l]) => (
              <Button key={l} variant={type === v ? 'primary' : 'secondary'} onPress={() => setType(v)}>
                {t(l)}
              </Button>
            ))}
          </View>
          {properties.length > 0 && (
            <View style={s.row}>
              <Button variant={!property ? 'primary' : 'secondary'} onPress={() => setProperty('')}>
                {t('All properties')}
              </Button>
              {properties.map((p) => (
                <Button
                  key={p.id}
                  variant={p.id === property ? 'primary' : 'secondary'}
                  onPress={() => setProperty(p.id)}
                >
                  {p.addressLine}
                </Button>
              ))}
            </View>
          )}
          <Input label={t('Uploaded from')} value={from} onChangeText={setFrom} placeholder="YYYY-MM-DD" />
          <Input
            label={t('Uploaded through')}
            value={through}
            onChangeText={setThrough}
            placeholder="YYYY-MM-DD"
          />
          <Button
            disabled={busy}
            onPress={() => {
              setSearch(query.trim());
              reload((v) => v + 1);
            }}
          >
            {t('Search')}
          </Button>
          {!items.length && !busy && !err && <Text style={s.p}>{t('No files match this view.')}</Text>}
          {items.map((a) => (
            <Button key={a.originKey} onPress={() => setSelected(a)}>
              {a.name + ' · ' + a.title}
            </Button>
          ))}
          {cursor && (
            <Button
              disabled={busy}
              onPress={async () => {
                setBusy(true);
                try {
                  const r = await load(cursor);
                  setCursor(r.page.nextCursor);
                  setItems((v) => [...v, ...r.page.items]);
                } catch (e) {
                  setErr(describe(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t('More files')}
            </Button>
          )}
          {selected && (
            <View style={s.panel}>
              <Text style={s.strong}>{selected.name}</Text>
              <Text style={s.p}>{t(labels[selected.source]) + ' · ' + selected.title}</Text>
              <Text>
                {[
                  selected.sourceAuthorName,
                  selected.uploaderName !== selected.sourceAuthorName ? selected.uploaderName : null,
                  new Date(selected.createdAt).toLocaleString(currentLanguage())
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
              {selected.mimeType.startsWith('image/') && (
                <Image
                  accessibilityLabel={selected.name}
                  source={{ uri: url(path(selected, 'preview')), headers: fieldUploadHeaders() }}
                  style={{ width: '100%', height: 180 }}
                  resizeMode="contain"
                />
              )}
              <Button
                onPress={async () => {
                  try {
                    await saveRecordFile(path(selected, 'original'), selected.name);
                  } catch (e) {
                    setErr(describe(e));
                  }
                }}
              >
                {t('Download original')}
              </Button>
            </View>
          )}
          {!!err && (
            <Text accessibilityRole="alert" style={{ color: colors.alert }}>
              {err}
            </Text>
          )}
        </>
      )}
    </View>
  );
}
