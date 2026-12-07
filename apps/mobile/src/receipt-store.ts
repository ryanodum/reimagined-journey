import type { ReceivedPaymentInput } from '../../../packages/contracts/src/recorded-payments.ts';

export interface ReceiptSlot { commandId: string; input: ReceivedPaymentInput | null }
export type Change<T> = (current: ReceiptSlot | null) => { result: T; save?: ReceiptSlot };
export type ReceiptTransaction = <T>(invoiceId: string, write: boolean, change: Change<T>) => Promise<T>;

export function receiptStore(transact: ReceiptTransaction, uuid: () => string) {
  return {
    read(invoiceId: string) {
      return transact(invoiceId, false, current => ({result: current}));
    },
    begin(input: ReceivedPaymentInput, expectedPreviousId: string | null) {
      return transact(input.invoiceId, true, current => {
        // An outstanding operation can only be confirmed. An already-open form
        // must also be reviewed if another tab has since finished its receipt.
        if (current && (current.input || current.commandId !== expectedPreviousId))
          return {result:{slot: current, created: false}};
        const next = {commandId: uuid(), input};
        return {result: {slot: next, created: true}, save: next};
      });
    },
    finish(invoiceId: string, commandId: string) {
      return transact(invoiceId, true, current => {
        if (!current || current.commandId !== commandId) return {result: current};
        // Keep only the last local generation; the payment amount, date, method
        // and optional reference are removed once acknowledged or set aside.
        const done = {commandId, input: null};
        return {result: done, save: done};
      });
    },
  };
}
export const receiptSchema = `PRAGMA busy_timeout=3000;
  CREATE TABLE IF NOT EXISTS received_payment_intents(
    invoice_id TEXT PRIMARY KEY, command_id TEXT NOT NULL UNIQUE, payload TEXT
  );`;
export interface ReceiptDatabase {
  execAsync(sql: string): Promise<void>;
  getFirstAsync<T>(sql: string, ...args: string[]): Promise<T | null>;
  runAsync(sql: string, ...args: (string | null)[]): Promise<unknown>;
}
export function sqliteReceipts(db: ReceiptDatabase, uuid: () => string) {
  let tail: Promise<unknown> = Promise.resolve();
  function transact<T>(invoiceId: string, write: boolean, change: Change<T>) {
    const run = async () => {
      await db.execAsync(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      try {
        const row = await db.getFirstAsync<{command_id: string; payload: string | null}>(
          'SELECT command_id,payload FROM received_payment_intents WHERE invoice_id=?', invoiceId);
        const {result, save} = change(row ? {commandId:row.command_id, input:row.payload ? JSON.parse(row.payload) : null} : null);
        if (save) await db.runAsync(
          'INSERT INTO received_payment_intents VALUES(?,?,?) ON CONFLICT(invoice_id) DO UPDATE SET command_id=excluded.command_id,payload=excluded.payload',
          invoiceId, save.commandId, save.input ? JSON.stringify(save.input) : null);
        await db.execAsync('COMMIT');
        return result;
      } catch (error) {
        await db.execAsync('ROLLBACK');
        throw error;
      }
    };
    const result = tail.then(run, run);
    tail = result.catch(() => {});
    return result;
  }
  return {
    ...receiptStore(transact, uuid),
    async pendingCount() {
      await tail;
      return (await db.getFirstAsync<{ count: number }>(
        'SELECT COUNT(*) AS count FROM received_payment_intents WHERE payload IS NOT NULL'
      ))!.count;
    },
  };
}
