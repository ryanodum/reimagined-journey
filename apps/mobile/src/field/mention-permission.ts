import { t } from '../locale';
export async function mentionToken(mode: string): Promise<string | undefined> {
  if (mode !== 'simulator') throw Error(t('Enable alerts on an enrolled iOS or Android phone.'));
  return undefined;
}
export function onMentionOpened(_f: () => void) {
  return () => {};
}
