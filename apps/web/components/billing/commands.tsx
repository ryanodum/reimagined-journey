'use client';
import { useWorkspaceActor, useWorkspaceGraph } from '../WorkspaceActor';

const pending = new Map<string, Promise<unknown>>();
const memoryKeys = new Map<string, string>();

// Object field order is immaterial to GraphQL. Array order, including invoice lines, is meaningful.
function canonical(key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return value;
}

export function useBillingMutation() {
  const actor = useWorkspaceActor();
  const graph = useWorkspaceGraph();
  return function mutate<T>(name: string, type: string, input: Record<string, unknown>, selection = ''): Promise<T> {
    const { commandId, ...args } = input;
    const intent = JSON.stringify([actor, name, args], canonical);
    const inflight = pending.get(intent);
    if (inflight) return inflight as Promise<T>;

    async function submit(): Promise<T> {
      // Store only a one-way fingerprint and an opaque command ID in this tab. A refresh can
      // replay a lost acknowledgement without retaining customer details or payment references.
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(intent));
      const key = 'fsm.billing.command.' + Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
      let id = memoryKeys.get(key);
      try { id ??= sessionStorage.getItem(key) ?? undefined; } catch { /* restricted browser storage */ }
      id ??= typeof commandId === 'string' ? commandId : crypto.randomUUID();
      memoryKeys.set(key, id);
      try { sessionStorage.setItem(key, id); } catch { /* in-memory retry remains available */ }

      const r = await graph<Record<string, T>>('mutation($i:' + type + '!){' + name + '(input:$i)' + selection + '}', {
        i: { ...args, commandId: id },
      });
      memoryKeys.delete(key);
      try { sessionStorage.removeItem(key); } catch { /* storage unavailable */ }
      return r[name];
    }
    const result = submit().finally(() => pending.delete(intent));
    pending.set(intent, result);
    return result;
  };
}
