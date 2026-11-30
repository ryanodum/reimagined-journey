'use client';
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
export function value(form: FormData, name: string) {
  return String(form.get(name) || '').trim();
}
export function RecordForm<T = unknown>({
  title,
  submitLabel,
  operation,
  inputType,
  fields,
  prepare,
  onSaved,
  onCancel,
  children,
}: {
  title: string;
  submitLabel: string;
  operation: string;
  inputType: string;
  fields: string;
  prepare: (data: FormData) => Record<string, unknown>;
  onSaved: (value: T) => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const command = useRef<{ signature: string; id: string } | null>(null);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError('');
    setBusy(true);
    try {
      const changes = prepare(form);
      const signature = JSON.stringify(changes);
      if (command.current?.signature !== signature) command.current = { signature, id: crypto.randomUUID() };
      const result = await graph<Record<string, T>>(
        `mutation Save($input:${inputType}!){${operation}(input:$input)${fields}}`,
        { input: { ...changes, requestId: command.current.id } }
      );
      onSaved(result[operation]);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="form panel active-form" onSubmit={save}>
      <h2>{title}</h2>
      {children}
      <Alert>{error}</Alert>
      <div className="actions">
        <button className="primary" disabled={busy}>
          {busy ? 'Saving…' : submitLabel}
        </button>
        <button className="secondary" type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
