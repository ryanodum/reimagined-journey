'use client';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ConfirmButton } from './ConfirmButton';
import { graph, message } from '../lib/staff';
import { mutate } from './workforce/model';

export function usePanelQuery<T>(query: string, variables: Record<string, unknown> = {}) {
  const [data, setData] = useState<T>(),
    [error, setError] = useState('');
  const generation = useRef(0),
    key = JSON.stringify(variables);
  const refresh = useCallback(async () => {
    const current = ++generation.current;
    try {
      const result = await graph<T>(query, JSON.parse(key));
      if (current === generation.current) {
        setData(result);
        setError('');
      }
    } catch (e) {
      if (current === generation.current) setError(message(e));
    }
  }, [query, key]);
  useEffect(() => {
    setData(undefined);
    void refresh();
    return () => {
      ++generation.current;
    };
  }, [refresh]);
  return { data, error, refresh };
}

export function OperationForm({
  name,
  type,
  label,
  input,
  after,
  children,
  confirmRecord,
}: {
  name: string;
  type: string;
  label: string;
  input: (f: FormData) => Record<string, unknown>;
  after: (id: string) => Promise<void> | void;
  children?: ReactNode;
  confirmRecord?: string;
}) {
  const [busy, setBusy] = useState(false),
    [status, setStatus] = useState('');
  const pending = useRef<{ key: string; id: string } | null>(null);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const form = e.currentTarget;
        setBusy(true);
        setStatus('');
        try {
          const args = input(new FormData(form)),
            key = JSON.stringify([name, args]);
          if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() };
          const result = await mutate<{ id: string }>(
            name,
            type,
            { ...args, commandId: pending.current.id },
            'id',
          );
          pending.current = null;
          form.reset();
          setStatus('Saved.');
          await after(result.id);
        } catch (err) {
          setStatus(message(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset disabled={busy}>
        {children}
        {confirmRecord ? <ConfirmButton label={label} record={confirmRecord} onConfirm={(button) => button.form?.requestSubmit()} /> : <button type="submit">{label}</button>}
      </fieldset>
      {status && <p role="status">{status}</p>}
    </form>
  );
}

export function Choices({
  name,
  label,
  options,
  optional = false,
}: {
  name: string;
  label: string;
  options: { id: string; name: string }[];
  optional?: boolean;
}) {
  return (
    <label>
      {label}
      <select name={name} required={!optional} defaultValue="">
        <option value="">{optional ? 'None' : 'Choose…'}</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </label>
  );
}
