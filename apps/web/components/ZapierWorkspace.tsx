'use client';
import { useState } from 'react';
import { graph, message } from '../lib/staff';
export function ZapierWorkspace() {
  const [key, setKey] = useState(''),
    [err, error] = useState(''),
    [result, setResult] = useState<{ id: string; displayName: string }[]>([]),
    [search, setSearch] = useState('');
  return (
    <section className="panel">
      <h2>Zapier connection</h2>
      <p>
        Use this scoped key when adding your Fieldwork account in Zapier. Replacing it disconnects the
        previous key.
      </p>
      <button
        onClick={async () => {
          try {
            setKey(
              (await graph<{ rotateZapierKey: { key: string } }>('mutation{rotateZapierKey}')).rotateZapierKey
                .key,
            );
          } catch (e) {
            error(message(e));
          }
        }}
      >
        Issue connection key
      </button>
      {key && (
        <label>
          One-time connection key
          <input readOnly type="password" value={key} onFocus={(e) => e.target.select()} />
          <button
            onClick={() => {
              void navigator.clipboard
                .writeText(key)
                .then(() => setKey(''))
                .catch((e) => error(message(e)));
            }}
          >
            Copy and hide
          </button>
        </label>
      )}
      <form
        className="form"
        onSubmit={async (e) => {
          e.preventDefault();
          error('');
          try {
            setResult(
              (
                await graph<{ runZapierAction: { id: string; displayName: string }[] }>(
                  'mutation($i:ZapActionInput!){runZapierAction(input:$i)}',
                  { i: { commandId: crypto.randomUUID(), action: 'findClient', inputs: { search } } },
                )
              ).runZapierAction,
            );
          } catch (e) {
            error(message(e));
          }
        }}
      >
        <label>
          Find a client
          <input required value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <button>Test client search</button>
      </form>
      {result.map((c) => (
        <p key={c.id}>
          <a href={'/clients/' + c.id}>{c.displayName}</a>
        </p>
      ))}
      {err && <p role="alert">{err}</p>}
    </section>
  );
}
