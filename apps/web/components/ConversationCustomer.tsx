'use client';
import { useState } from 'react';
import { graph, message } from '../lib/staff';
type Person = { id: string; displayName: string };
export function ConversationCustomer({
  start = false,
  done,
  error
}: {
  start?: boolean;
  done: (id: string) => Promise<void>;
  error: (message: string) => void;
}) {
  const [search, setSearch] = useState(''),
    [clients, setClients] = useState<Person[]>([]),
    [client, setClient] = useState(''),
    [contacts, setContacts] = useState<Person[]>([]);
  const [notice, setNotice] = useState('');
  const run = (f: () => Promise<void>) => f().catch((e) => error(message(e)));
  return (
    <div>
      <label>
        Find a customer
        <input value={search} onChange={(e) => setSearch(e.target.value)} />
      </label>
      <button
        type="button"
        onClick={() =>
          void run(async () => {
            const r = await graph<{ clientDirectory: Person[] }>(
              'query($search:String){clientDirectory(search:$search,archived:false,limit:50){id displayName}}',
              { search }
            );
            setClients(r.clientDirectory);
            setContacts([]);
            setNotice(r.clientDirectory.length ? '' : 'No matching customers.');
          })
        }
      >
        Find customer
      </button>
      {notice && <p role="status">{notice}</p>}
      {clients.map((c) => (
        <button
          type="button"
          key={c.id}
          onClick={() =>
            void run(async () => {
              if (!start) {
                await done(c.id);
                return;
              }
              const r = await graph<{ clientDetail: { contacts: Person[] } }>(
                'query($id:ID!){clientDetail(clientId:$id){contacts{id displayName}}}',
                { id: c.id }
              );
              setClient(c.id);
              setContacts(r.clientDetail.contacts);
              setNotice('Select a contact to start a conversation.');
            })
          }
        >
          {c.displayName}
        </button>
      ))}
      {contacts.map((c) => (
        <button
          type="button"
          key={c.id}
          onClick={() =>
            void run(async () => {
              const r = await graph<{ startCustomerThread: string }>(
                'mutation($c:ID!,$p:ID!){startCustomerThread(clientId:$c,contactId:$p)}',
                { c: client, p: c.id }
              );
              await done(r.startCustomerThread);
            })
          }
        >
          {c.displayName}
        </button>
      ))}
    </div>
  );
}
