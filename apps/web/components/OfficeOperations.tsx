'use client';
import { useWorkspaceActor } from './WorkspaceActor';
import { expectedWorkspaceHeader } from '../../../packages/contracts/src/workspace-actor';
import { useEffect, useRef, useState } from 'react';
import { useWebLocale } from './WebLocale';

type Operation = {
  id: string;
  kind: 'invoice-import' | 'invoice-revert' | 'schedule-bulk';
  state: 'queued' | 'running' | 'completed' | 'failed';
  affected: number | null;
  errorMessage: string | null;
  createdAt: string;
  label: string | null;
  requested: number | null;
};
const active = (r: Operation) => r.state === 'queued' || r.state === 'running';
const path = '/api/staff/operations';
const labels = {
  'invoice-import': 'Invoice import',
  'invoice-revert': 'Import reversal',
  'schedule-bulk': 'Bulk schedule change',
};

async function request<T>(url: string, init: RequestInit, expectedActor?: string): Promise<T> {
  const headers = new Headers(init.headers);
  if (expectedActor) headers.set(expectedWorkspaceHeader, expectedActor);
  const res = await fetch(url, { cache: 'no-store', ...init, headers });
  if (res.status === 401) {
    window.location.assign('/login');
    throw new Error('Your session expired. Sign in again.');
  }
  const value = await res.json().catch(() => null);
  if (!res.ok)
    throw Object.assign(
      new Error(
        value?.error?.message ??
          'Operation status is temporarily unavailable. Check again before resubmitting.'
      ),
      { status: res.status }
    );
  return value as T;
}

export function useOfficeOperations(
  family: 'billing' | 'dispatch',
  onSettled: (operation: Operation) => void,
  enabled = true
) {
  const actor = useWorkspaceActor();
  const expectedActor = family === 'billing' ? actor : undefined;
  const [rows, setRows] = useState<Operation[]>([]),
    [revision, reload] = useState(0),
    [unavailable, setUnavailable] = useState(false);
  const pending = useRef(new Set<string>()),
    completed = useRef(new Set<string>()),
    settled = useRef(onSettled);
  settled.current = onSettled;
  function observe(op: Operation) {
    if (active(op)) pending.current.add(op.id);
    else if (pending.current.delete(op.id) && !completed.current.has(op.id)) {
      completed.current.add(op.id);
      settled.current(op);
    }
  }
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const found = await request<Operation[]>(path + '?family=' + family, { signal: controller.signal }, expectedActor);
        if (controller.signal.aborted) return;
        for (const op of found) observe(op);
        // A rush of newer terminal operations can push an observed ID out of the recent list.
        for (const id of pending.current) {
          if (!found.some((op) => op.id === id)) {
            const op = await request<Operation>(path + '/' + id, { signal: controller.signal }, expectedActor);
            if (controller.signal.aborted) return;
            observe(op);
            found.push(op);
          }
        }
        setRows(found);
        setUnavailable(false);
        if (pending.current.size) timer = setTimeout(load, 900);
      } catch (error) {
        if (controller.signal.aborted) return;
        if ((error as { status?: number }).status === 403) {
          setRows([]);
          return;
        }
        setUnavailable(true);
        timer = setTimeout(load, 4000);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [family, revision, enabled, expectedActor]);

  async function submit(
    id: string,
    body: File | { kind: 'invoice-revert'; batchId: string } | { kind: 'schedule-bulk'; changes: unknown[] }
  ) {
    const file = body instanceof File;
    const headers: Record<string, string> = { 'content-type': file ? 'text/csv' : 'application/json' };
    if (file) headers['x-invoice-filename'] = encodeURIComponent(body.name);
    let op: Operation;
    try {
      op = await request<Operation>(path + '/' + id, {
        method: 'POST',
        headers,
        body: file ? body : JSON.stringify(body),
      }, expectedActor);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status && status < 500) throw error;
      // The acknowledgement can be lost after the server accepts the command.
      try {
        op = await request<Operation>(path + '/' + id, {}, expectedActor);
      } catch {
        reload((n) => n + 1);
        throw new Error(
          'Receipt could not be confirmed. Check recent operations or retry the same submission.'
        );
      }
    }
    pending.current.add(id);
    setRows((old) => [op, ...old.filter((row) => row.id !== id)]);
    observe(op);
    reload((n) => n + 1);
    return op;
  }
  return { submit, rows, unavailable, pending: rows.some(active) };
}

export function OfficeOperations({ rows, unavailable }: { rows: Operation[]; unavailable: boolean }) {
  const { t, locale } = useWebLocale();
  if (!rows.length && !unavailable) return null;
  return (
    <section aria-label={t('Recent operations')}>
      <h3>{t('Recent operations')}</h3>
      {unavailable && (
        <p role="status">{t('Operation status is temporarily unavailable. Checking again…')}</p>
      )}
      {rows
        .filter((op, index) => active(op) || index < 5)
        .map((op) => (
          <div key={op.id}>
            {t(labels[op.kind])} · {new Date(op.createdAt).toLocaleString(locale)} ·{' '}
            {t({ queued: 'Queued', running: 'Running', completed: 'Completed', failed: 'Failed' }[op.state])}
            {op.label && <> · {op.label}</>}
            {(op.affected ?? op.requested) !== null && (
              <>
                {' '}
                · {op.affected ?? op.requested} {t('records')}
              </>
            )}
            {op.errorMessage && <> · {t(op.errorMessage)}</>}
            <details>
              <summary>{t('Operation ID')}</summary>
              <code>{op.id}</code>
            </details>
          </div>
        ))}
    </section>
  );
}
