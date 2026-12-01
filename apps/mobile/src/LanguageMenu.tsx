import { useState } from 'react';
import { FieldText as Text } from './FieldText';
import { View } from 'react-native';
import { Button, s } from './ui';
import { chooseLanguage, t, useLanguage, type LanguagePreference } from './locale';

export function LanguageMenu() {
  const { preference } = useLanguage(),
    [open, setOpen] = useState(false),
    [error, setError] = useState('');
  const options: [LanguagePreference, string][] = [
    ['device', 'Device language'],
    ['en', 'English'],
    ['es', 'Spanish'],
  ];
  return (
    <View>
      <Button label={t('Language')} variant="text" onPress={() => setOpen(!open)}>
        {t('Language')}
      </Button>
      {open && (
        <View style={s.row}>
          {options.map(([key, label]) => (
            <Button
              key={key}
              disabled={preference === key}
              onPress={async () => {
                try {
                  await chooseLanguage(key);
                  setOpen(false);
                  setError('');
                } catch {
                  setError(t('Unable to complete the request.'));
                }
              }}
            >
              {t(label)}
            </Button>
          ))}
        </View>
      )}
      {!!error && (
        <Text accessibilityRole="alert" style={s.small}>
          {error}
        </Text>
      )}
    </View>
  );
}
