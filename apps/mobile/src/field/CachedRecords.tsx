import { useEffect, useState } from 'react';
import { Image, View } from 'react-native';
import { FieldText as Text } from '../FieldText';
import { Button, Heading, Notice, s } from '../ui';
import { t } from '../locale';
import { Photo } from './PhotoMarkup';
import { describe, request, url, fieldUploadHeaders } from '../transport';
import type { DayVisit } from '../../../../packages/contracts/src/field-offline';
import { visitMedia, type FieldDayStore } from '../../../../packages/domains/src/field-sync-store';

export function CachedRecords({
  visit,
  online,
  store,
}: {
  visit: DayVisit;
  online: boolean;
  store: FieldDayStore;
}) {
  const [previews, setPreviews] = useState<Record<string, string>>({}),
    [selected,setSelected] = useState(''),
    [saving, setSaving] = useState(false),
    [notice, setNotice] = useState('');
  const attachments = visitMedia(visit);
  const documents = attachments.filter(
    (a) => !['image/jpeg', 'image/png', 'image/heic', 'image/heif','image/webp'].includes(a.mimeType),
  );
  const media = attachments.filter((a) =>
    ['image/jpeg', 'image/png', 'image/heic', 'image/heif','image/webp'].includes(a.mimeType),
  );
  const downloadable = media.filter(a => a.mimeType !== 'image/webp');
  useEffect(() => {
    let live = true;
    void store
      .previewUris(visit.id)
      .then((uris) => {
        if (live) setPreviews(uris);
      })
      .catch((e) => {
        if (live) setNotice(describe(e));
      });
    return () => {
      live = false;
    };
  }, [store, visit]);
  async function save() {
    setSaving(true);
    setNotice('');
    try {
      for (const a of downloadable) {
        if (previews[a.id]) continue;
        const { uri } = await request<{ uri: string }>(
          `/v1/field-records/visit/${visit.id}/assets/${a.id}/preview?size=offline`,
          'GET',
        );
        if (!(await store.cachePreview(visit.id, a.id, uri))) {
          setNotice(t('Offline photo storage is full or the photo is no longer available.'));
          break;
        }
      }
    } catch (e) {
      setNotice(describe(e));
    } finally {
      try {
        setPreviews(await store.previewUris(visit.id));
      } catch (e) {
        setNotice(describe(e));
      } finally {
        setSaving(false);
      }
    }
  }
  if (!visit.notes?.length && !media.length) return null;
  const count = downloadable.filter((a) => previews[a.id]).length;
  return (
    <View style={s.panel}>
      <Heading small>{t('Offline visit records')}</Heading>
      {(visit.notes ?? []).map((note) => (
        <Text key={note.id} style={s.p}>
          {note.body}
        </Text>
      ))}
      {documents.map((a) => (
        <Text key={a.id} style={s.small}>
          {a.name} · {t('Original file available online')}
        </Text>
      ))}
      {media.length > 0 && (
        <>
          <Text style={s.small}>
            {t('Photo previews on this device')} · {count} / {downloadable.length}
          </Text>
          <View style={s.row}>{media.map((a) => (
            <View key={a.id} style={{width:'47%'}}>
              {(previews[a.id] || online) && (
                <Image
                  accessibilityLabel={a.name}
                  source={previews[a.id] ? { uri: previews[a.id] } : {uri:url('/v1/field-records/visit/'+visit.id+'/assets/'+a.id+(a.mimeType==='image/webp' ? '' : '/preview')),headers:fieldUploadHeaders()}}
                  style={{ width: 120, height: 90 }}
                  resizeMode="contain"
                />
              )}
              <Text style={s.small}>{'caption' in a && typeof a.caption === 'string' ? a.caption : a.name}</Text>
              {online && a.mimeType !== 'image/webp' && visit.notes?.some(n=>n.assets.some(asset=>asset.id===a.id)) && <Button variant="text" onPress={()=>setSelected(a.id)}>{t('Mark up photo')}</Button>}
            </View>
          ))}</View>
          {online && media.filter(a=>a.id===selected).map(asset=><Photo key={asset.id} picture={{parentId:visit.id,asset,purpose:'note'}} />)}
          {count < downloadable.length && (
            <>
              <Text style={s.small}>
                {t('Save photo previews while online. This device can store up to 16 MB of previews.')}
              </Text>
              <Button disabled={!online || saving} onPress={() => void save()}>
                {t('Save photo previews')}
              </Button>
            </>
          )}
        </>
      )}
      <Notice text={notice} error />
    </View>
  );
}
