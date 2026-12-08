import { useState } from 'react';
import { Platform, View } from 'react-native';
import { Button, s } from '../ui';
import { FieldText as Text } from '../FieldText';
import { currentLanguage, t } from '../locale';

const pad = (n: number) => String(n).padStart(2, '0');
function dateText(d: Date) {
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
}
export function localNow() {
  const now = new Date();
  return dateText(now) + 'T' + pad(now.getHours()) + ':' + pad(now.getMinutes());
}

export function LocalDateTime({
  label,
  value,
  onChange,
  withTime = false,
  disabled = false,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  withTime?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false),
    [month, setMonth] = useState(new Date());
  if (Platform.OS === 'web')
    return (
      <label style={{ display: 'grid', gap: 4 }}>
        {label}
        <input
          aria-label={label}
          disabled={disabled}
          type={withTime ? 'datetime-local' : 'date'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        {withTime && (
          <button type="button" disabled={disabled} onClick={() => onChange(localNow())}>
            {t('Now')}
          </button>
        )}
      </label>
    );
  const selected = value || localNow();
  const changeDay = (date: string) => onChange(withTime ? date + 'T' + selected.slice(11, 16) : date);
  const setTimePart = (part: 'hour' | 'minute', delta: number) => {
    const d = new Date(selected);
    if (part === 'hour') d.setHours(d.getHours() + delta);
    else d.setMinutes(d.getMinutes() + delta);
    onChange(dateText(d) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()));
    setMonth(d);
  };
  return (
    <View style={s.stack}>
      <Text>{label}</Text>
      <Button
        disabled={disabled}
        onPress={() => {
          setMonth(new Date(selected.slice(0, 10) + 'T12:00'));
          setOpen(!open);
        }}
      >
        {value
          ? new Date(withTime ? value : value + 'T12:00').toLocaleString(currentLanguage(), {
              dateStyle: 'medium',
              ...(withTime && { timeStyle: 'short' }),
            })
          : t('Choose date')}
      </Button>
      {open && !disabled && (
        <View style={s.panel}>
          <View style={s.between}>
            <Button onPress={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>
              {t('Previous month')}
            </Button>
            <Text>{month.toLocaleDateString(currentLanguage(), { month: 'long', year: 'numeric' })}</Text>
            <Button onPress={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>
              {t('Next month')}
            </Button>
          </View>
          <View style={s.row}>
            {Array.from(
              { length: new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate() },
              (_, i) => {
                const date = dateText(new Date(month.getFullYear(), month.getMonth(), i + 1));
                return (
                  <Button
                    key={date}
                    variant={date === selected.slice(0, 10) ? 'primary' : 'text'}
                    onPress={() => {
                      changeDay(date);
                      if (!withTime) setOpen(false);
                    }}
                  >
                    {String(i + 1)}
                  </Button>
                );
              },
            )}
          </View>
          {withTime && (
            <View style={s.row}>
              {(['hour', 'minute'] as const).map((part) => (
                <View key={part}>
                  <Button onPress={() => setTimePart(part, -1)}>
                    {t(part === 'hour' ? 'Earlier hour' : 'Earlier minute')}
                  </Button>
                  <Button onPress={() => setTimePart(part, 1)}>
                    {t(part === 'hour' ? 'Later hour' : 'Later minute')}
                  </Button>
                </View>
              ))}
            </View>
          )}
          <Button
            onPress={() => {
              onChange(withTime ? localNow() : dateText(new Date()));
              setOpen(false);
            }}
          >
            {t(withTime ? 'Now' : 'Today')}
          </Button>
          <Button onPress={() => setOpen(false)}>{t('Done')}</Button>
        </View>
      )}
    </View>
  );
}
