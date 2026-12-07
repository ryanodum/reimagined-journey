'use client';
import { RecordPicker } from './RecordPicker';
import { useStaffRead, useSearchValue } from '../lib/use-staff-read';
import {useWebLocale} from './WebLocale';
import { useState } from 'react';
import { OperationForm, usePanelQuery } from './enterprise-forms';
import { useWorkspace } from './WorkspaceContext';
import { num, today, val } from './workforce/model';
import { titleCase } from '../lib/staff';

type Card = {
  id: string;
  callId: string;
  hasRecording:boolean;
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
  listCallQaScorecards(input:$range){id callId hasRecording agentName agentMemberId disposition unbookedReason bookedJobId score criteriaScores coachingNotes}
  callQaLeaderboard(input:$range){agentMemberId agentName booked unbooked followUp bookingRate averageScore unbookedReasons{reason count}}}`;

export function CallQaPanel() {
  const {t}=useWebLocale();
  const office = ['owner', 'manager', 'admin'].includes(useWorkspace().role);
  const [fromDay, setFrom] = useState(today().slice(0, 7) + '-01'),
    [toDay, setTo] = useState(today());
  const { data, error, refresh } = usePanelQuery<Scoreboard>(scoreboard, {
    range: { fromDay: fromDay || null, toDay: toDay || null },
  });
  return (
    <main className="panel">
      <h1>{t('Call quality')}</h1>
      <label>
        {t('From')}
        <input type="date" value={fromDay} onChange={(e) => setFrom(e.target.value)} />
      </label>
      <label>
        {t('Through')}
        <input type="date" value={toDay} onChange={(e) => setTo(e.target.value)} />
      </label>
      {error && <p role="alert">{error}</p>}
      <h2>{t('Booking and quality by agent')}</h2>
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
              <th key={h}>{t(h)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data?.callQaLeaderboard.map((a) => (
            <tr key={a.agentMemberId ?? 'unassigned'}>
              <th>{a.agentName ?? t('Unassigned')}</th>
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
      <h2>{t('Scorecards')}</h2>
      {data?.listCallQaScorecards.length === 0 && <p>{t('No calls scored in this period.')}</p>}
      <ul>
        {data?.listCallQaScorecards.map((c) => (
          <li key={c.id}>
            {c.agentName ?? t('Unassigned')} · {t(titleCase(c.disposition))} · {c.score ?? t('Unscored')}
            {c.unbookedReason && ' · ' + c.unbookedReason}
            {c.hasRecording && (
              <audio
                controls
                preload="none"
                aria-label={t('Call recording')}
                src={'/api/voip/calls/' + c.callId + '/recording'}
              />
            )}
            {c.coachingNotes && <p>{c.coachingNotes}</p>}
            {Object.keys(c.criteriaScores).length > 0 && (
              <dl>
                {Object.entries(c.criteriaScores).map(([k, v]) => (
                  <div key={k}>
                    <dt>{t(titleCase(k))}</dt>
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
  calls: {
    id: string;
    from_e164: string;
    started_at: string;
    clientName: string | null;
    hasRecording: boolean;
  }[];
  members: { id: string; display_name: string }[];
  hasMore: boolean;
};
function ScoreCall({ refresh }: { refresh: () => Promise<void> }) {
  const { t } = useWebLocale();
  const [search, setSearch] = useState(''),
    [page, setPage] = useState(0),
    [selection, setSelection] = useState<{
      call: ChoicesData['calls'][number];
      members: ChoicesData['members'];
    }>();
  const call = selection?.call;
  const response = useStaffRead<ChoicesData>(
    'query($i:CallChoiceFilter!){result:callChoices(input:$i)}',
    { i: { search: useSearchValue(search), offset: page * 25 } },
    0
  );
  const data = response?.data;
  const calls = data?.calls ?? [];
  const choices = call && !calls.some((c) => c.id === call.id) ? [call, ...calls] : calls;
  return (
    <section>
      <h2>{t('Review a call')}</h2>
      {response?.error && <p role="alert">{response.error}</p>}
      <label>
        {t('Search calls')}
        <input
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(0);
          }}
        />
      </label>
      <label>
        {t('Call')}
        <select
          value={call?.id ?? ''}
          onChange={(e) => {
            const next = choices.find((c) => c.id === e.target.value);
            setSelection(next && data ? { call: next, members: data.members } : undefined);
          }}
        >
          <option value="">{t('Choose a call…')}</option>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {new Date(c.started_at).toLocaleString()} · {c.from_e164}{c.clientName && ' · ' + c.clientName}
            </option>
          ))}
        </select>
      </label>
      {page > 0 && <button onClick={() => setPage(page - 1)}>{t('Previous')}</button>}
      {data?.hasMore && <button onClick={() => setPage(page + 1)}>{t('Next')}</button>}
      {call?.hasRecording && <audio controls src={'/api/voip/calls/' + call.id + '/recording'} />}
      {selection && (
        <ScoreEditor
          key={selection.call.id}
          selected={selection.call.id}
          members={selection.members}
          refresh={refresh}
        />
      )}
    </section>
  );
}
function ScoreEditor({
  selected,
  members,
  refresh,
}: {
  selected: string;
  members: ChoicesData['members'];
  refresh: () => Promise<void>;
}) {
  const {t}=useWebLocale();
  const score = usePanelQuery<{ listCallQaScorecards: Card[] }>(
    'query($i:CallQaRange!){listCallQaScorecards(input:$i){id callId agentMemberId disposition unbookedReason bookedJobId score criteriaScores coachingNotes}}',
    { i: { callId: selected } },
  );
  if (score.error) return <p role="alert">{score.error}</p>;
  if (!score.data) return <p>{t("Loading scorecard…")}</p>;
  const card = score.data.listCallQaScorecards[0];
  return (
    <OperationForm
      key={JSON.stringify(card)}
      name="saveCallQaScorecard"
      type="CallQaInput"
      label={t("Save scorecard")}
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
        {t("Agent")}
        <select name="agent" defaultValue={card?.agentMemberId ?? ''}>
          <option value="">{t("Use call agent")}</option>
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.display_name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("Disposition")}
        <select name="disposition" defaultValue={card?.disposition ?? 'unbooked'}>
          {['booked', 'unbooked', 'follow_up', 'existing_job', 'non_lead', 'spam'].map((s) => (
            <option key={s} value={s}>
              {t(titleCase(s))}
            </option>
          ))}
        </select>
      </label>
      <RecordPicker kind="job" name="job" initial={card?.bookedJobId ?? ''} label={t("Booked job")} />
      <label>
        {t("Unbooked reason")}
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
        {t("Coaching notes")}
        <textarea name="notes" defaultValue={card?.coachingNotes ?? ''} />
      </label>
    </OperationForm>
  );
}
