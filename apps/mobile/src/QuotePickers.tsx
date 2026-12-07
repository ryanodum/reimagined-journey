import { useState } from 'react';
import { View } from 'react-native';
import { Button, Notice, Check, Input } from './ui';
import { graph, describe } from './transport';
import { t } from './locale';
import { galleryChoicesQuery,galleryReuseCommand,sellerChoicesQuery,type GalleryPage,type GallerySource } from '../../../packages/contracts/src/quote-gallery';
export type PricebookChoice = {
  id: string;
  name: string;
  categoryName: string | null;
  description: string | null;
  currency: string;
  unitPriceMinor: string | null;
  unitCostMinor?: string | null;
  taxable: boolean;
};
export function MobilePricebookPicker({
  clientId,
  jobId,
  currency,
  costs,
  onSelect,
}: {
  clientId: string;
  jobId?: string;
  currency: string;
  costs?: boolean;
  onSelect: (item: PricebookChoice) => void;
}) {
  const [items, setItems] = useState<PricebookChoice[] | null>(null),
    [search, setSearch] = useState('');
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function open() {
    setBusy(true);
    setError('');
    try {
      const data = await graph<{ quoteCatalogChoices: PricebookChoice[] }>(
        'query($client:ID!){quoteCatalogChoices:' +
          (jobId ? 'jobCatalogChoices(jobId:$client)' : 'quoteCatalogChoices(clientId:$client)') +
          '{id name description categoryName taxable currency unitPriceMinor ' +
          (costs ? 'unitCostMinor' : '') +
          '}}',
        { client: jobId ?? clientId },
      );
      setItems(data.quoteCatalogChoices.filter((i) => i.currency === currency));
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  const matches = items?.filter((i) =>
    (i.name + ' ' + (i.categoryName ?? '')).toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <View>
      <Button disabled={busy} onPress={() => void open()}>
        {t('Choose from pricebook')}
      </Button>
      {items && (
        <View>
          <Input label={t('Search name or category')} value={search} onChangeText={setSearch} />
          {matches?.map((i) => (
            <Button
              key={i.id}
              onPress={() => {
                onSelect(i);
                setItems(null);
                setSearch('');
              }}
            >
              {[i.categoryName, i.name].filter(Boolean).join(' / ')}
            </Button>
          ))}
          {!matches?.length && <Notice text={t('No matching items')} />}
          <Button onPress={() => setItems(null)}>{t('Close picker')}</Button>
        </View>
      )}
      <Notice text={error} error />
    </View>
  );
}
export function MobileGalleryPicker({quote,selected,onSelect}:{quote:string;selected:string[];onSelect:(id:string)=>void}) {
  const [page,setPage]=useState<GalleryPage|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  async function load(after:string|null) {
    setBusy(true);setError('');
    try {setPage((await graph<{quoteGalleryChoices:GalleryPage}>(galleryChoicesQuery,{quote,after})).quoteGalleryChoices);}
    catch(e){setError(describe(e));}finally{setBusy(false);}
  }
  async function select(photo:GallerySource) {
    setBusy(true);setError('');
    try {const r=await graph<{reuseGalleryPhoto:string}>(galleryReuseCommand,{input:{quoteId:quote,assetId:photo.assetId,originKey:photo.originKey}});
      onSelect(r.reuseGalleryPhoto);setPage(null);
    }catch(e){setError(describe(e));}finally{setBusy(false);}
  }
  return <View><Button disabled={busy} onPress={()=>void load(null)}>{t('Choose a client photo')}</Button>
    {page && <View>{!page.items.length && <Notice text={t('No available photos.')} />}
      {page.items.map(p=><Button key={p.originKey} disabled={busy||selected.includes(p.assetId)} onPress={()=>void select(p)}>{p.name+' · '+t(p.source)+' · '+p.title}</Button>)}
      {page.nextCursor && <Button disabled={busy} onPress={()=>void load(page.nextCursor)}>{t('More photos')}</Button>}
      <Button disabled={busy} onPress={()=>setPage(null)}>{t('Close photo picker')}</Button></View>}
    <Notice error text={error}/></View>;
}
export function MobileSellerPicker({quote,selected,onChange}:{quote:string;selected:string|null;onChange:(id:string|null)=>void}) {
  const [choices,setChoices]=useState<{id:string;displayName:string}[]|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  async function load() {setError('');setBusy(true);try {
    setChoices((await graph<{quoteSellerChoices:{id:string;displayName:string}[]}>(sellerChoicesQuery,{quote})).quoteSellerChoices);
  }catch(e){setError(describe(e));}finally{setBusy(false);}}
  return <View><Button disabled={busy} onPress={()=>void load()}>{t('Choose salesperson')}</Button>
    {choices && <View><Check checked={!selected} onPress={()=>onChange(null)}>{t('Unassigned')}</Check>
      {choices.map(x=><Check key={x.id} checked={x.id===selected} onPress={()=>onChange(x.id)}>{x.displayName}</Check>)}</View>}
    <Notice text={error} error/></View>;
}
