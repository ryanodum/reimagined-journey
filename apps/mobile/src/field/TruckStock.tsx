import { useState } from 'react';
import { View } from 'react-native';
import { Button, Input, Notice } from '../ui';
import { t } from '../locale';
import { describe } from '../transport';
import type { TruckStockLevel } from '../../../../packages/contracts/src/field-offline';

export function TruckStock({
  levels,
  record,
}: {
  levels: TruckStockLevel[];
  record: (level: TruckStockLevel, quantity: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false),
    [selected, select] = useState<TruckStockLevel>(),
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
      await record(selected, quantity);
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
      {open &&
        levels.map((l) => (
          <Button
            key={l.id}
            disabled={busy}
            onPress={() => {
              select(l);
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
          <Button disabled={busy} onPress={() => void deduct()}>
            {t('Record part usage')}
          </Button>
        </>
      )}
      {feedback && <Notice text={feedback} />}
    </View>
  );
}
