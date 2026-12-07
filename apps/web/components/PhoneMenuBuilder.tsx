'use client';
import { useWebLocale } from './WebLocale';
import { usePanelQuery } from './enterprise-forms';
import { useState } from 'react';
import { graph, message } from '../lib/staff';
type Key = { digit: string; action: string; ringGroupId?: string };
export type Menu = {
  id: string;
  priority: number;
  greeting: string;
  audience: string;
  local_weekdays: number[];
  local_starts: string;
  local_ends: string;
  options: Key[];
};
type MenuOptions = { menus: Menu[]; groups: { id: string; name: string; active: boolean }[] };
export function PhoneMenuSettings() {
  const { data, refresh } = usePanelQuery<{ receptionistPhoneMenus: MenuOptions }>(
    '{receptionistPhoneMenus}',
  );
  return data ? <PhoneMenuBuilder {...data.receptionistPhoneMenus} refresh={refresh} /> : null;
}
function PhoneMenuBuilder({
  menus,
  groups,
  refresh,
}: {
  menus: Menu[];
  groups: { id: string; name: string; active: boolean }[];
  refresh: () => Promise<void>;
}) {
  const { t } = useWebLocale();
  const [selected, setSelected] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const current = menus.find((m) => m.id === selected);
  return (
    <details>
      <summary>{t('IVR phone menu')}</summary>
      <label>
        {t('Menu')}{' '}
        <select value={selected} onChange={(e) => setSelected(e.target.value)}>
          <option value="">{t('New greeting')}</option>
          {menus.map((m) => (
            <option key={m.id} value={m.id}>
              {m.priority} · {m.greeting}
            </option>
          ))}
        </select>
      </label>
      <form
        key={selected}
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          setBusy(true);
          setError('');
          try {
            const options = Array.from('0123456789*#').flatMap((d) => {
              const action = f.get('action' + d);
              return action
                ? [{ digit: d, action, ringGroupId: action === 'ring_group' ? f.get('group' + d) : null }]
                : [];
            });
            const r = await graph<{ configureGreetingMenu: string }>(
              'mutation($i:AgentMenuInput!){configureGreetingMenu(input:$i)}',
              {
                i: {
                  priority: Number(f.get('priority')),
                  audience: f.get('audience'),
                  days: f.getAll('day').map(Number),
                  start: f.get('start'),
                  end: f.get('end'),
                  greeting: f.get('greeting'),
                  options,
                },
              },
            );
            await refresh();
            setSelected(r.configureGreetingMenu);
          } catch (e) {
            setError(message(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy}>
          <label>
            {t('Priority')}{' '}
            <input
              required
              readOnly={!!current}
              type="number"
              name="priority"
              defaultValue={current?.priority ?? Math.max(0, ...menus.map((m) => m.priority)) + 1}
            />
          </label>
          <label>
            {t('Audience')}{' '}
            <select defaultValue={current?.audience ?? 'all'} name="audience">
              {['all', 'known', 'unknown'].map((a) => (
                <option key={a} value={a}>
                  {t(a.replace(/^./, (c) => c.toUpperCase()))}
                </option>
              ))}
            </select>
          </label>
          <fieldset>
            <legend>{t('Weekdays')}</legend>
            {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d, n) => (
              <label key={d}>
                <input
                  type="checkbox"
                  name="day"
                  value={n + 1}
                  defaultChecked={!current || current.local_weekdays.includes(n + 1)}
                />
                {t(d)}
              </label>
            ))}
          </fieldset>
          <label>
            {t('Start')}{' '}
            <input
              type="time"
              required
              name="start"
              defaultValue={current?.local_starts.slice(0, 5) ?? '00:00'}
            />
          </label>
          <label>
            {t('End')}{' '}
            <input
              type="time"
              required
              name="end"
              defaultValue={current?.local_ends.slice(0, 5) ?? '23:59'}
            />
          </label>
          <label>
            {t('Spoken greeting')}{' '}
            <textarea name="greeting" required maxLength={1000} defaultValue={current?.greeting} />
          </label>
          {Array.from('0123456789*#').map((d) => (
            <MenuKey
              key={d}
              digit={d}
              value={current?.options.find((o) => o.digit === d)}
              groups={groups.filter((g) => g.active)}
            />
          ))}
          <button>{t('Save phone menu')}</button>
        </fieldset>
      </form>
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
function MenuKey({
  digit,
  value,
  groups,
}: {
  digit: string;
  value?: Key;
  groups: { id: string; name: string }[];
}) {
  const { t } = useWebLocale();
  const [action, setAction] = useState(value?.action ?? '');
  return (
    <div>
      <label>
        {t('Key')} {digit}
        <select name={'action' + digit} value={action} onChange={(e) => setAction(e.target.value)}>
          <option value="">{t('Unused')}</option>
          {['intake', 'booking', 'transfer', 'callback', 'ring_group'].map((a) => (
            <option value={a} key={a}>
              {t(a.replace('_', ' ').replace(/^./, (c) => c.toUpperCase()))}
            </option>
          ))}
        </select>
      </label>
      {action === 'ring_group' && (
        <label>
          {t('Ring group')}{' '}
          <select required name={'group' + digit} defaultValue={value?.ringGroupId ?? ''}>
            <option value="">{t('Choose group')}</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
