'use client';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { spanish } from '../lib/es';
export type WebLocale = 'en' | 'es';
type Preferences = {
  locale: WebLocale;
  apply: (value: WebLocale) => void;
  t: (label: string) => string;
  systemValue: (value: string) => string;
};
const context = createContext<Preferences>({
  locale: 'en',
  apply: () => {},
  t: (label) => label,
  systemValue: (value) => value
});
export function WebLocaleProvider({ initial, children }: { initial: WebLocale; children: ReactNode }) {
  const [locale, apply] = useState<WebLocale>(initial);
  useEffect(() => {
    apply(initial);
  }, [initial]);
  useEffect(() => {
    document.documentElement.lang = locale;
    return () => {
      document.documentElement.lang = 'en';
    };
  }, [locale]);
  const value = useMemo<Preferences>(
    () => ({
      locale,
      apply,
      systemValue: (value) =>
        locale === 'en'
          ? value
          : (spanish[value.replaceAll('_', ' ').replace(/^./, (letter) => letter.toUpperCase())] ??
            value),
      t: (label) =>
        locale === 'es' && spanish[label.trim()]
          ? label.replace(label.trim(), () => spanish[label.trim()])
          : label
    }),
    [locale]
  );
  return <context.Provider value={value}>{children}</context.Provider>;
}
export function useWebLocale() {
  return useContext(context);
}
