'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { graph, message } from '../lib/staff';
import { money } from './quotes/model';
import { MembershipsPanel } from './MembershipsPanel';
type Enrollment = {
  id: string;
  clientId: string;
  clientName: string;
  name: string;
  state: string;
  renewsOn: string;
};
type Overview = {
  enrollments: Enrollment[];
  pastDue: Enrollment[];
  mrrMinor: string;
  arrMinor: string;
  currency: string;
};

export function MembershipWorkspace() {
  const [recovery, setRecovery] = useState<{ member: Enrollment; methods: { id: string; name: string }[] }>(),
    [reload, setReload] = useState(0);
  const [filter, setFilter] = useState(''),
    [overview, setOverview] = useState<Overview>(),
    [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    const fields = 'id clientId clientName name state renewsOn';
    graph<{ membershipWorkspaceOverview: Overview }>(
      `query($s:String){membershipWorkspaceOverview(state:$s){
      mrrMinor arrMinor currency enrollments{${fields}} pastDue{${fields}}}}`,
      { s: filter || null },
    )
      .then((r) => {
        if (current) setOverview(r.membershipWorkspaceOverview);
      })
      .catch((e) => {
        if (current) setError(message(e));
      });
    return () => {
      current = false;
    };
  }, [filter, reload]);
  return (
    <main>
      <h1>Memberships &amp; plans</h1>
      {error && <p role="alert">{error}</p>}
      {overview && (
        <section className="panel">
          <p>
            Monthly recurring revenue {money(overview.mrrMinor, overview.currency)} · Annual recurring revenue{' '}
            {money(overview.arrMinor, overview.currency)}
          </p>
          <h2>Past-due recovery</h2>
          {overview.pastDue.length ? (
            overview.pastDue.map((m) => (
              <p key={m.id}>
                <Link href={'/clients/' + m.clientId}>
                  {m.clientName} · {m.name}{' '}
                </Link>{' '}
                <button
                  onClick={async () => {
                    try {
                      const result = await graph<{
                        membershipChoices: { methods: { id: string; name: string }[] };
                      }>('query($c:ID!){membershipChoices(clientId:$c){methods{id name}}}', {
                        c: m.clientId,
                      });
                      setRecovery({ member: m, methods: result.membershipChoices.methods });
                    } catch (e) {
                      setError(message(e));
                    }
                  }}
                >
                  Review payment
                </button>
              </p>
            ))
          ) : (
            <p>No past-due memberships.</p>
          )}
          {recovery &&
            (recovery.methods.length ? (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const paymentMethodId = new FormData(e.currentTarget).get('method');
                  try {
                    await graph(
                      'mutation($i:RecoverMembershipInput!){recoverPastDueMembership(input:$i){id}}',
                      { i: { membershipId: recovery.member.id, paymentMethodId } },
                    );
                    setRecovery(undefined);
                    setReload((n) => n + 1);
                  } catch (err) {
                    setError(message(err));
                  }
                }}
              >
                <label>
                  Retry {recovery.member.clientName}'s payment with
                  <select name="method">
                    {recovery.methods.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button>Retry payment</button>
              </form>
            ) : (
              <p>No saved payment method for {recovery.member.clientName}.</p>
            ))}
          <h2>Member directory</h2>
          <label>
            State{' '}
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">All states</option>
              {['active', 'paused', 'expired', 'past_due', 'canceled'].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          {overview.enrollments.map((m) => (
            <p key={m.id}>
              <Link href={'/clients/' + m.clientId}>{m.clientName}</Link> · {m.name} · {m.state} ·{' '}
              {m.renewsOn}
            </p>
          ))}
        </section>
      )}
      <MembershipsPanel />
    </main>
  );
}
