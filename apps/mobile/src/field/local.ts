import { t } from '../locale';
import { openDatabaseAsync } from 'expo-sqlite';
import { Platform } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { FieldDayStore, type LocalSql } from '../../../../packages/domains/src/field-sync-store';
import { openSpool, dbCipher } from './spool';
import type { Viewer } from '../transport';

async function openFieldStorage(actor: Viewer) {
  const scope = actor.tenantId + '.' + actor.memberId;
  // Expo's browser VFS reserves 64 bytes for the absolute path and journal suffix.
  const filename =
    Platform.OS === 'web'
      ? 'fw-' + bytesToHex(sha256(new TextEncoder().encode(scope))).slice(0, 40) + '.db'
      : 'fieldwork-' + scope + '.db';
  const db = await openDatabaseAsync(filename);
  const key = await dbCipher(scope);
  if (key) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error(t('Invalid local encryption key.'));
    await db.execAsync('PRAGMA key="x\'' + key + '\'"');
    const cipher = await db.getFirstAsync<Record<string, string>>('PRAGMA cipher_version');
    if (!cipher) throw new Error(t('Install the Fieldwork native build with SQLCipher enabled.'));
  }
  const sql: LocalSql = {
    exec: (s) => db.execAsync(s),
    run: async (s, ...params) => {
      await db.runAsync(s, ...params);
    },
    all: <T>(s: string, ...params: (string | number | null)[]) => db.getAllAsync<T>(s, ...params),
  };
  const spool = await openSpool(scope);
  const store = new FieldDayStore(sql, spool, randomUUID);
  await store.open();
  return { store, spool };
}

// Expo shares a connection for each database filename. Share its transaction queue and
// encrypted spool handle across field, assistant and subsequent screen mounts as well.
const partitions = new Map<string, ReturnType<typeof openFieldStorage>>();
export function fieldStorage(actor: Viewer) {
  const partition = actor.tenantId + '/' + actor.memberId;
  let opened = partitions.get(partition);
  if (!opened) {
    opened = openFieldStorage(actor).catch((error) => {
      partitions.delete(partition);
      throw error;
    });
    partitions.set(partition, opened);
  }
  return opened;
}
