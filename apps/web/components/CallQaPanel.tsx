'use client';
import { useState } from 'react';
import { OperationForm, usePanelQuery } from './enterprise-forms';
import { useWorkspace } from './WorkspaceContext';
import { num, today, val } from './workforce/model';
import { titleCase } from '../lib/staff';

type Card = {
  id: string;
  callId: string;
  agentName: string | null;
  agentMemberId: string | null;
  disposition: string;
  unbookedReason: string | null;
  bookedJobId: string | null;
  score: number | null;
  criteriaScores: Record<string, number>;
  coachingNotes: string | null;
};
type Agent = {
  agentMemberId: string | null;
  agentName: string | null;
  booked: number;
  unbooked: number;
  followUp: number;
  bookingRate: number | null;
  averageScore: number | null;
  unbookedReasons: { reason: string; count: number }[];
};
type Scoreboard = { listCallQaScorecards: Card[]; callQaLeaderboard: Agent[] };
const scoreboard = `query($range:CallQaRange!){
  listCallQaScorecards(input:$range){id callId agentName agentMemberId disposition unbookedReason bookedJobId score criteriaScores coachingNotes}
  callQaLeaderboard(input:$range){agentMemberId agentName booked unbooked followUp bookingRate averageScore unbookedReasons{reason count}}}`;

export function CallQaPanel() {
  const office = ['owner', 'manager', 'admin'].includes(useWorkspace().role);
  const [fromDay, setFrom] = useState(today().slice(0, 7) + '-01'),
    [toDay, setTo] = useState(today());
  const { data, error, refresh } = usePanelQuery<Scoreboard>(scoreboard, {
    range: { fromDay: fromDay || null, toDay: toDay || null },
  });
  return (
    <main className="panel">
      <h1>Call quality</h1>
      <label>
        From
        <input type="date" value={fromDay} onChange={(e) => setFrom(e.target.value)} />
      </label>
      <label>
        Through
        <input type="date" value={toDay} onChange={(e) => setTo(e.target.value)} />
      </label>
      {error && <p role="alert">{error}</p>}
      <h2>Booking and quality by agent</h2>
      <table>
        <thead>
          <tr>
            {[
              'Agent',
              'Booked',
              'Unbooked',
              'Follow-up',
              'Booking rate',
              'Average score',
              'Unbooked reasons',
            ].map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data?.callQaLeaderboard.map((a) => (
            <tr key={a.agentMemberId ?? 'unassigned'}>
              <th>{a.agentName ?? 'Unassigned'}</th>
              <td>{a.booked}</td>
              <td>{a.unbooked}</td>
              <td>{a.followUp}</td>
              <td>{a.bookingRate == null ? '—' : (a.bookingRate * 100).toFixed(1) + '%'}</td>
              <td>{a.averageScore?.toFixed(1) ?? '—'}</td>
              <td>{a.unbookedReasons.map((r) => r.reason + ' (' + r.count + ')').join(', ') || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2>Scorecards</h2>
      {data?.listCallQaScorecards.length === 0 && <p>No calls scored in this period.</p>}
      <ul>
        {data?.listCallQaScorecards.map((c) => (
          <li key={c.id}>
            {c.agentName ?? 'Unassigned'} · {titleCase(c.disposition)} · {c.score ?? 'Unscored'}
            {c.unbookedReason && ' · ' + c.unbookedReason}
            {c.coachingNotes && <p>{c.coachingNotes}</p>}
            {Object.keys(c.criteriaScores).length > 0 && (
              <dl>
                {Object.entries(c.criteriaScores).map(([k, v]) => (
                  <div key={k}>
                    <dt>{titleCase(k)}</dt>
                    <dd>{v}/100</dd>
                  </div>
                ))}
              </dl>
            )}
          </li>
        ))}
      </ul>
      {office && <ScoreCall refresh={refresh} />}
    </main>
  );
}
type ChoicesData = {
  voipWorkspace: {
    calls: { id: string; from_e164: string; started_at: string }[];
    members: { id: string; display_name: string }[];
  };
  jobs: { id: string; title: string }[];
};
function ScoreCall({ refresh }: { refresh: () => Promise<void> }) {
  const { data, error } = usePanelQuery<ChoicesData>('{voipWorkspace jobs(limit:100){id title}}');
  const [selected, setSelected] = useState('');
  return (
    <section>
      <h2>Review a call</h2>
      {error && <p role="alert">{error}</p>}
      <label>
        Call
        <select value={selected} onChange={(e) => setSelected(e.target.value)}>
          <option value="">Choose a call…</option>
          {data?.voipWorkspace.calls.map((c) => (
            <option key={c.id} value={c.id}>
              {new Date(c.started_at).toLocaleString()} · {c.from_e164}
            </option>
          ))}
        </select>
      </label>
      {selected && data && <ScoreEditor key={selected} selected={selected} data={data} refresh={refresh} />}
    </section>
  );
}
function ScoreEditor({
  selected,
  data,
  refresh,
}: {
  selected: string;
  data: ChoicesData;
  refresh: () => Promise<void>;
}) {
  const score = usePanelQuery<{ listCallQaScorecards: Card[] }>(
    'query($i:CallQaRange!){listCallQaScorecards(input:$i){id callId agentMemberId disposition unbookedReason bookedJobId score criteriaScores coachingNotes}}',
    { i: { callId: selected } },
  );
  if (score.error) return <p role="alert">{score.error}</p>;
  if (!score.data) return <p>Loading scorecard…</p>;
  const card = score.data.listCallQaScorecards[0];
  return (
    <OperationForm
      key={JSON.stringify(card)}
      name="saveCallQaScorecard"
      type="CallQaInput"
      label="Save scorecard"
      after={async () => {
        await Promise.all([refresh(), score.refresh()]);
      }}
      input={(f) => {
        const criteria = { ...card?.criteriaScores };
        for (const criterion of ['greeting', 'discovery', 'next_steps']) {
          const value = num(f, criterion);
          if (value === null) delete criteria[criterion];
          else criteria[criterion] = value;
        }
        return {
          callId: selected,
          agentMemberId: val(f, 'agent') || null,
          disposition: val(f, 'disposition'),
          bookedJobId: val(f, 'job') || null,
          unbookedReason: val(f, 'reason'),
          score: num(f, 'score'),
          coachingNotes: val(f, 'notes'),
          criteriaScores: criteria,
        };
      }}
    >
      <label>
        Agent
        <select name="agent" defaultValue={card?.agentMemberId ?? ''}>
          <option value="">Use call agent</option>
          {data?.voipWorkspace.members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.display_name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Disposition
        <select name="disposition" defaultValue={card?.disposition ?? 'unbooked'}>
          {['booked', 'unbooked', 'follow_up', 'existing_job', 'non_lead', 'spam'].map((s) => (
            <option key={s} value={s}>
              {titleCase(s)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Booked job
        <select name="job" defaultValue={card?.bookedJobId ?? ''}>
          <option value="">Choose if booked</option>
          {data?.jobs.map((j) => (
            <option key={j.id} value={j.id}>
              {j.title}
            </option>
          ))}
        </select>
      </label>
      <label>
        Unbooked reason
        <input name="reason" defaultValue={card?.unbookedReason ?? ''} />
      </label>
      {['greeting', 'discovery', 'next_steps', 'score'].map((k) => (
        <label key={k}>
          {k === 'score' ? 'Overall score' : titleCase(k)} (0–100)
          <input
            type="number"
            name={k}
            min="0"
            max="100"
            defaultValue={(k === 'score' ? card?.score : card?.criteriaScores[k]) ?? ''}
          />
        </label>
      ))}
      <label>
        Coaching notes
        <textarea name="notes" defaultValue={card?.coachingNotes ?? ''} />
      </label>
    </OperationForm>
  );
}
