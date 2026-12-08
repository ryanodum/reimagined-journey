'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { money as formatMinor } from './quotes/model';
interface Context {
  balances: { currency: string; balanceMinor: string }[] | null;
  methods: { type: string; brand: string | null; lastFour: string | null; isDefault: boolean }[] | null;
}
export function ClientBalances({ clientId,summary=false }: { clientId: string;summary?:boolean }) {
  const [value, setValue] = useState<Context | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    graph<{ clientFinancialContext: Context }>(
      'query($id:ID!){clientFinancialContext(clientId:$id){balances{currency balanceMinor} methods{type brand lastFour isDefault}}}',
      { id: clientId },
    )
      .then((r) => {
        if (active) setValue(r.clientFinancialContext);
      })
      .catch((e) => {
        if (active) setError(message(e));
      });
    return () => {
      active = false;
    };
  }, [clientId]);
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {value?.balances && (
        <section>
          <h3>{summary?'Balance owed':'Account balance'}</h3>
          {value.balances.length ? (
            value.balances.map((row) => (
              <p key={row.currency}>{formatMinor(row.balanceMinor, row.currency)}</p>
            ))
          ) : (
            <p>No posted balance.</p>
          )}
        </section>
      )}
      {!summary && value?.methods && (
        <section>
          <h3>Saved payment methods</h3>
          {value.methods.length ? (
            <ul>
              {value.methods.map((m, i) => (
                <li key={i}>
                  {m.brand || (m.type === 'card' ? 'Card' : 'Bank account')}
                  {m.lastFour && ' ending in ' + m.lastFour}
                  {m.isDefault && ' · Default'}
                </li>
              ))}
            </ul>
          ) : (
            <p>No saved payment methods.</p>
          )}
        </section>
      )}
    </>
  );
}
