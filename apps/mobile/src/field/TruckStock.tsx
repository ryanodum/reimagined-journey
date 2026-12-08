import { useState } from 'react';
import { View } from 'react-native';
import { Button, Input, Notice, Check } from '../ui';
import { t } from '../locale';
import { describe } from '../transport';
import type { TruckStockLevel } from '../../../../packages/contracts/src/field-offline';

export function TruckStock({
  levels,
  record,
}: {
  levels: TruckStockLevel[];
  record: (level: TruckStockLevel, quantity: string, billToJob:boolean) => Promise<void>;
}) {
  const [open, setOpen] = useState(false),
    [selected, select] = useState<TruckStockLevel>(),
    [search,setSearch]=useState(''),
    [bill,setBill]=useState(true),
    [quantity, setQuantity] = useState('1'),
    [feedback, say] = useState(''),
    [busy, setBusy] = useState(false);
  async function deduct() {
    if (!selected) return;
    setBusy(true);
    say('');
    try {
      if (!/^\d{1,12}(\.\d{1,4})?$/.test(quantity) || Number(quantity) <= 0)
        throw new Error(t('Enter a positive quantity with up to four decimal places.'));
      await record(selected, quantity,bill);
      select(undefined);
      say(t('Part usage saved to the sync queue.'));
    } catch (e) {
      say(describe(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View>
      <Button
        disabled={busy}
        onPress={() => {
          setOpen(!open);
          select(undefined);
        }}
      >
        {open ? t('Close truck stock') : t('Truck stock')}
      </Button>
      {open && <Input label={t('Search truck stock')} value={search} onChangeText={setSearch}/>}
      {open &&
        levels.filter(l=>(l.itemName+' '+l.locationName).toLowerCase().includes(search.trim().toLowerCase())).map((l) => (
          <Button
            key={l.id}
            disabled={busy}
            onPress={() => {
              select(l);setBill(true);
            }}
          >
            {l.locationName + ' · ' + l.itemName + ' · ' + l.quantityOnHand + t(' on hand at last sync')}
          </Button>
        ))}
      {open && levels.length === 0 && <Notice text={t('No truck stock available.')} />}
      {selected && (
        <>
          <Input
            label={t('Quantity used') + ' · ' + selected.itemName}
            value={quantity}
            keyboardType="decimal-pad"
            onChangeText={setQuantity}
          />
          <Check checked={bill} disabled={busy} onPress={()=>setBill(!bill)}>{t('Bill to customer')}</Check>
          <Button disabled={busy} onPress={() => void deduct()}>
            {t('Record part usage')}
          </Button>
        </>
      )}
      {feedback && <Notice text={feedback} />}
    </View>
  );
}
