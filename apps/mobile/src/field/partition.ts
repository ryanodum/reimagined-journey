import { openDatabaseAsync, deleteDatabaseAsync, defaultDatabaseDirectory } from 'expo-sqlite';
import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';
import { dbCipher } from './spool';

export async function excludeFromBackup(directory: string) {
  if (Platform.OS === 'ios')
    await requireOptionalNativeModule<{ excludeFromBackup?(path: string): Promise<void> }>(
      'FieldVehicle',
    )?.excludeFromBackup?.(directory);
}

export async function openPartition(filename: string, scope: string) {
  const key = await dbCipher(scope);
  if (key && !/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid local encryption key.');
  for (let attempt = 0; ; attempt++) {
    const db = await openDatabaseAsync(filename);
    try {
      if (Platform.OS !== 'web') {
        if (!key) throw new Error('Local encryption key unavailable.');
        await db.execAsync(`PRAGMA key="x'${key}'"`);
        if (!(await db.getFirstAsync('PRAGMA cipher_version')))
          throw new Error('Install the Fieldwork native build with SQLCipher enabled.');
        await db.getFirstAsync('SELECT count(*) FROM sqlite_master');
        await excludeFromBackup(defaultDatabaseDirectory);
      }
      return db;
    } catch (error) {
      await db.closeAsync();
      if (!key || attempt || !/file is not a database|SQLITE_NOTADB/i.test(String(error))) throw error;
      await deleteDatabaseAsync(filename);
    }
  }
}
