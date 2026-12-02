'use client';
import { useState, useEffect } from 'react';
import { graph, message } from '../../lib/staff';
import {
  activityFields,
  channelLabel,
  mutate,
  quarterStart,
  type Account,
  type Activity,
  type Line,
  type Actions,
} from './data';
export function Calendar({
  accounts,
  lines,
  services,
  rev,
  busy,
  run,
}: Actions & { accounts: Account[]; lines: Line[]; services: { id: string; name: string }[]; rev: number }) {
  const [edit, setEdit] = useState<Line | null>(null),
    [name, setName] = useState(''),
    [email, setEmail] = useState('steady'),
    [social, setSocial] = useState('steady'),
    [ids, setIds] = useState<string[]>([]),
    [line, setLine] = useState(lines[0]?.id ?? ''),
    [quarter, setQuarter] = useState(quarterStart()),
    [showcase, setShowcase] = useState(''),
    [showcases, setShowcases] = useState<{ id: string; title: string }[]>([]),
    [showcaseOffset, setShowcaseOffset] = useState(0),
    [idea, setIdea] = useState(''),
    [rows, setRows] = useState<Activity[]>([]),
    [current, setCurrent] = useState<Activity | null>(null),
    [copy, setCopy] = useState(''),
    [date, setDate] = useState(''),
    [account, setAccount] = useState(''),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    graph<{ marketingCalendar: Activity[] }>(
      'query($q:String!){marketingCalendar(quarter:$q){' + activityFields + '}}',
      { q: quarter }
    )
      .then((r) => {
        if (live) setRows(r.marketingCalendar);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [quarter, rev]);
  useEffect(() => {
    let live = true;
    graph<{ marketingShowcases: { id: string; title: string }[] }>(
      'query($offset:Int!){marketingShowcases(status:"schedulable",offset:$offset){id title}}',
      { offset: showcaseOffset }
    )
      .then((r) => {
        if (live) setShowcases(r.marketingShowcases);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [rev, showcaseOffset]);
  const frequencies = ['reduced', 'steady', 'increased'];
  const choose = (l: Line | null) => {
    setEdit(l);
    setName(l?.name ?? '');
    setEmail(l?.emailFrequency ?? 'steady');
    setSocial(l?.socialFrequency ?? 'steady');
    setIds(l?.priorityIds ?? []);
  };
  const select = (a: Activity) => {
    setCurrent(a);
    setCopy(a.body);
    const d = new Date(a.dueAt);
    setDate(new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16));
    setAccount(accounts.find((x) => x.channel === a.channel)?.id ?? '');
  };
  const act = (action: string, over?: { id: string; revision: number; dueAt: string }) =>
    run(async () => {
      const item = over ?? current;
      if (!item) return;
      await mutate('changeMarketingActivity', 'MarketingActivityInput', {
        id: item.id,
        expectedRevision: item.revision,
        action,
        ...(over
          ? { dueAt: over.dueAt }
          : { dueAt: new Date(date).toISOString(), body: copy, accountId: account || null }),
      });
      setCurrent(null);
    }, 'Calendar activity updated.');
  return (
    <section className="studio-panel">
      <h2>Marketing calendar</h2>
      {error && <p role="alert">{error}</p>}
      <fieldset>
        <legend>Business lines and frequency</legend>
        <label>
          Edit business line
          <select
            value={edit?.id ?? ''}
            onChange={(e) => choose(lines.find((l) => l.id === e.target.value) ?? null)}
          >
            <option value="">New business line</option>
            {lines.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Line name
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="studio-row">
          {[
            ['Email frequency', email, setEmail],
            ['Social frequency', social, setSocial],
          ].map(([title, value, set]) => (
            <label key={String(title)}>
              {String(title)}
              <select value={String(value)} onChange={(e) => (set as (v: string) => void)(e.target.value)}>
                {frequencies.map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
          ))}
        </div>
        {services.length > 0 && (
          <>
            <p>Priority services, in order</p>
            {services.map((s) => (
              <label className="check" key={s.id}>
                <input
                  type="checkbox"
                  checked={ids.includes(s.id)}
                  disabled={ids.length === 3 && !ids.includes(s.id)}
                  onChange={(e) =>
                    setIds((v) => (e.target.checked ? [...v, s.id] : v.filter((i) => i !== s.id)))
                  }
                />
                {s.name} {ids.includes(s.id) ? '(' + String(ids.indexOf(s.id) + 1) + ')' : ''}
              </label>
            ))}
          </>
        )}
        <button
          className="secondary"
          disabled={busy || !name.trim()}
          onClick={() =>
            run(async () => {
              const d = await mutate('saveMarketingLine', 'MarketingFocusInput', {
                id: edit?.id,
                expectedRevision: edit?.revision ?? 0,
                name,
                emailFrequency: email,
                socialFrequency: social,
                priorityIds: ids,
              });
              setLine(d.id);
              choose(null);
            }, 'Business line saved.')
          }
        >
          Save business line
        </button>
      </fieldset>
      <fieldset>
        <legend>Plan the quarter</legend>
        <div className="studio-row">
          <label>
            Quarter
            <select value={quarter} onChange={(e) => setQuarter(e.target.value)}>
              {Array.from({ length: 8 }, (_, i) => {
                const d = new Date(quarterStart() + 'T12:00:00Z');
                d.setUTCMonth(d.getUTCMonth() + 3 * i);
                return (
                  <option value={d.toISOString().slice(0, 10)} key={i}>
                    Q{1 + d.getUTCMonth() / 3} {d.getUTCFullYear()}
                  </option>
                );
              })}
            </select>
          </label>
          <label>
            Business line
            <select value={line || lines[0]?.id || ''} onChange={(e) => setLine(e.target.value)}>
              {lines.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          Content idea (optional)
          <input value={idea} onChange={(e) => setIdea(e.target.value)} />
        </label>
        <button
          className="primary"
          disabled={busy || !lines.length}
          onClick={() =>
            run(
              () =>
                mutate('generateMarketingCalendar', 'MarketingQuarterInput', {
                  lineId: line || lines[0].id,
                  quarter,
                  idea: idea || null,
                }),
              'Quarterly suggestions ready.'
            )
          }
        >
          Generate quarterly plan
        </button>
      </fieldset>
      <details>
        <summary>Add a calendar activity</summary>
        <label>
          Approved showcase
          <select value={showcase} onChange={(e) => setShowcase(e.target.value)}>
            <option value="">Write an activity</option>
            {showcases.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        </label>
        {showcaseOffset > 0 && (
          <button
            onClick={() => {
              setShowcase('');
              setShowcaseOffset((n) => Math.max(0, n - 50));
            }}
          >
            Previous showcases
          </button>
        )}
        {showcases.length === 50 && (
          <button
            onClick={() => {
              setShowcase('');
              setShowcaseOffset((n) => n + 50);
            }}
          >
            More showcases
          </button>
        )}
        {!showcase && (
          <label>
            Activity idea
            <textarea value={idea} onChange={(e) => setIdea(e.target.value)} />
          </label>
        )}
        <label>
          Activity date
          <input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label>
          Activity channel
          <select value={account} onChange={(e) => setAccount(e.target.value)}>
            <option value="">Email</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <button
          className="secondary"
          disabled={busy || (!idea && !showcase) || !date || !lines.length}
          onClick={() =>
            run(
              () =>
                mutate('addMarketingActivity', 'ManualMarketingActivity', {
                  lineId: line || lines[0].id,
                  quarter,
                  channel: accounts.find((a) => a.id === account)?.channel ?? 'email',
                  body: showcase ? null : idea,
                  showcaseId: showcase || null,
                  dueAt: new Date(date).toISOString(),
                }),
              'Calendar activity added.'
            )
          }
        >
          Add activity
        </button>
      </details>
      {rows.length > 0 && (
        <div className="studio-calendar">
          {Array.from({ length: 3 }, (_, i) => {
            const start = new Date(quarter + 'T12:00:00Z');
            start.setUTCMonth(start.getUTCMonth() + i);
            const end = new Date(start);
            end.setUTCMonth(end.getUTCMonth() + 1);
            const month = start.getUTCMonth();
            return (
              <section key={month}>
                <h3>{start.toLocaleString(undefined, { month: 'long', timeZone: 'UTC' })}</h3>
                <div className="studio-month">
                  {Array.from(
                    { length: Math.round((end.getTime() - start.getTime()) / 86400000) },
                    (_, j) => {
                      const day = new Date(start);
                      day.setUTCDate(j + 1);
                      const key = day.toISOString().slice(0, 10);
                      return (
                        <div
                          key={key}
                          onDragOver={(e) => e.preventDefault()}
                          onDrop={(e) => {
                            e.preventDefault();
                            const id = e.dataTransfer.getData('text/plain'),
                              a = rows.find((x) => x.id === id);
                            if (a)
                              void act('update', {
                                id: a.id,
                                revision: a.revision,
                                dueAt: key + a.dueAt.slice(10),
                              });
                          }}
                        >
                          <time>{j + 1}</time>
                          {rows
                            .filter((a) => a.dueAt.slice(0, 10) === key)
                            .map((a) => (
                              <button
                                key={a.id}
                                className="studio-chip"
                                title={a.body}
                                draggable={['suggested', 'draft', 'declined', 'scheduled'].includes(a.status)}
                                onDragStart={(e) => e.dataTransfer.setData('text/plain', a.id)}
                                onClick={() => select(a)}
                              >
                                {channelLabel(a.channel)} · {a.status}
                              </button>
                            ))}
                        </div>
                      );
                    }
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
      {current && (
        <fieldset>
          <legend>
            {channelLabel(current.channel)} activity · {current.status}
          </legend>
          <label>
            Activity copy
            <textarea value={copy} onChange={(e) => setCopy(e.target.value)} />
          </label>
          <label>
            Publication time
            <input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          {current.channel !== 'email' && (
            <label>
              Publishing destination
              <select value={account} onChange={(e) => setAccount(e.target.value)}>
                {accounts
                  .filter((x) => x.channel === current.channel)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {['suggested', 'draft', 'declined', 'scheduled'].includes(current.status) && (
            <div className="studio-row">
              {(current.status === 'scheduled'
                ? ['update', 'decline', 'remove']
                : ['update', 'approve', 'decline', 'remove']
              ).map((s) => (
                <button
                  key={s}
                  className={s === 'approve' ? 'primary' : 'secondary'}
                  disabled={busy}
                  onClick={() => act(s)}
                >
                  {s.slice(0, 1).toUpperCase() + s.slice(1)} activity
                </button>
              ))}
            </div>
          )}
        </fieldset>
      )}
    </section>
  );
}
