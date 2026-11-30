'use client';
import { useState, useEffect } from 'react';
import { buildClientSchema, type GraphQLSchema } from 'graphql';
import dynamic from 'next/dynamic';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';
import 'graphiql/style.css';
const IDE = dynamic(() => import('./SandboxIDE'), { ssr: false });
export function SandboxConsole() {
  const [schema, setSchema] = useState<GraphQLSchema | null>(null);
  const [info, setInfo] = useState<{
      workspaceId: string;
      schemaDate: string;
      expiresAt: string;
      token: string;
    } | null>(null),
    [error, report] = useState(''),
    [busy, lock] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  async function start() {
    lock(true);
    report('');
    try {
      const box = await graph<{ createDeveloperSandbox: { id: string } }>('mutation{createDeveloperSandbox}');
      const session = await graph<{ openDeveloperSandbox: NonNullable<typeof info> }>(
        'mutation($id:ID!){openDeveloperSandbox(id:$id)}',
        { id: box.createDeveloperSandbox.id },
      );
      const token = session.openDeveloperSandbox.token;
      const shape = await fetch('/api/developer/sandbox?schema=1', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token },
        cache: 'no-store',
      });
      if (!shape.ok) {
        const failure = await shape.json();
        throw new Error(failure.error_description ?? failure.error ?? 'Could not load the sandbox schema.');
      }
      setSchema(buildClientSchema(await shape.json()));
      setInfo(session.openDeveloperSandbox);
    } catch (e) {
      report(message(e));
    } finally {
      lock(false);
    }
  }
  return (
    <section className="ab">
      <h1>GraphiQL sandbox</h1>
      <Alert>{error}</Alert>
      <p>
        The console runs queries and mutations against a separate workspace with sample records. Its API version
        is 2026-11-01.
      </p>
      <button className="primary" disabled={!ready || busy} onClick={() => void start()}>
        {info ? 'Renew sandbox session' : 'Open sandbox session'}
      </button>
      {info && schema && (
        <>
          <p>
            Workspace <code>{info.workspaceId}</code> · Session expires at{' '}
            {new Date(info.expiresAt).toLocaleTimeString()}
          </p>
          <div style={{ height: '70vh', minHeight: 420 }}>
            <IDE
              schema={schema}
              initialQuery={'query SampleCustomers { search(kind: "clients", limit: 5) { id label } }'}
              defaultEditorToolsVisibility={false}
              fetcher={async (body) => {
                const res = await fetch('/api/developer/sandbox', {
                  method: 'POST',
                  headers: { authorization: 'Bearer ' + info.token, 'content-type': 'application/json' },
                  body: JSON.stringify(body),
                });
                const result = await res.json();
                if (!res.ok)
                  throw new Error(result.error_description ?? result.error ?? 'Sandbox request failed.');
                return result;
              }}
            />
          </div>
        </>
      )}
    </section>
  );
}
