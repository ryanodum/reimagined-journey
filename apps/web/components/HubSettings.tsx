'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { graph, message } from '../lib/staff';
import { Alert, Feedback } from './ui';

interface Preferences {
  revision: number;
  name: string;
  contact: string | null;
  logoId: string | null;
  showQuotes: boolean;
  showInvoices: boolean;
  showVisitTimes: boolean;
  showAssignedStaff: boolean;
  showReferrals: boolean;
  referralMessage: string | null;
}
interface Portrait {
  memberId: string;
  name: string;
  hasPhoto: boolean;
  revision: number;
}
async function imageBase64(file: File) {
  if (file.size > 1048576) throw new Error('Choose an image smaller than 1 MiB.');
  const reader = new FileReader();
  return new Promise<string>((resolve, reject) => {
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('The image could not be read.'));
    reader.readAsDataURL(file);
  });
}
const fields =
  'revision name contact logoId showQuotes showInvoices showVisitTimes showAssignedStaff showReferrals referralMessage';
const controls = [
  ['showQuotes', 'Show quotes in Documents'],
  ['showInvoices', 'Show invoices in Documents'],
  ['showVisitTimes', 'Show visit times and arrival windows'],
  ['showAssignedStaff', 'Show team first names on appointments'],
  ['showReferrals', 'Show referral link']
] as const;
export function HubSettings() {
  const [value, setValue] = useState<Preferences | null>(null),
    [file, setFile] = useState<File | null>(null),
    [remove, setRemove] = useState(false);
  const [staff, setStaff] = useState<Portrait[]>([]),
    [member, setMember] = useState(''),
    [portrait, setPortrait] = useState<File | null>(null);
  const selected = staff.find((person) => person.memberId === member);
  const [dirty, setDirty] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const data = await graph<{ hubSettings: Preferences; hubStaffPortraits: Portrait[] }>(
        'query {hubSettings{' + fields + '} hubStaffPortraits{memberId name revision hasPhoto}}'
      );
      setValue(data.hubSettings);
      setStaff(data.hubStaffPortraits);
      setMember(data.hubStaffPortraits[0]?.memberId ?? '');
      setPortrait(null);
      setFile(null);
      setRemove(false);
      setDirty(false);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  function change<K extends keyof Preferences>(key: K, v: Preferences[K]) {
    setValue((s) => (s ? { ...s, [key]: v } : null));
    setDirty(true);
    setNotice('');
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!value || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      let logoBase64: string | undefined;
      if (file) {
        logoBase64 = await imageBase64(file);
      }
      const { revision, logoId: previousLogo, ...preferences } = value;
      const result = await graph<{ saveHubSettings: Preferences }>(
        'mutation SaveHub($input:HubSettingsInput!){saveHubSettings(input:$input){' + fields + '}}',
        {
          input: {
            ...preferences,
            expectedRevision: revision,
            logoBase64,
            removeLogo: !!previousLogo && remove
          }
        }
      );
      setValue(result.saveHubSettings);
      setDirty(false);
      setFile(null);
      setRemove(false);
      setNotice('Client Hub settings saved.');
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  async function savePortrait(remove: boolean) {
    if (!selected || busy || (!remove && !portrait)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await graph<{ saveHubStaffPortrait: Portrait }>(
        'mutation Portrait($input:HubStaffPortraitInput!){saveHubStaffPortrait(input:$input){memberId name revision hasPhoto}}',
        {
          input: {
            memberId: selected.memberId,
            expectedRevision: selected.revision,
            image: remove ? null : await imageBase64(portrait!)
          }
        }
      );
      setStaff((s) =>
        s.map((p) => (p.memberId === result.saveHubStaffPortrait.memberId ? result.saveHubStaffPortrait : p))
      );
      setPortrait(null);
      setNotice('Team photo updated.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <header className="pagehead">
        <h1>Client Hub settings</h1>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      {!value ? (
        <button className="secondary" onClick={load} disabled={busy}>
          {busy ? 'Loading…' : 'Reload settings'}
        </button>
      ) : (
        <form className="form" onSubmit={save} style={{ maxWidth: 720 }}>
          <fieldset disabled={busy}>
            <legend>Business details</legend>
            <label>
              Business name
              <input
                value={value.name}
                maxLength={160}
                required
                onChange={(e) => change('name', e.target.value)}
              />
            </label>
            <label>
              Contact information
              <textarea
                maxLength={500}
                value={value.contact ?? ''}
                onChange={(e) => change('contact', e.target.value)}
              />
            </label>
            <label>
              {value.logoId ? 'Replace logo' : 'Business logo'}
              <input
                type="file"
                key={value.revision}
                accept="image/png,image/jpeg"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setRemove(false);
                  setDirty(true);
                }}
              />
            </label>
            {value.logoId && !file && (
              <label className="check">
                <input
                  type="checkbox"
                  checked={remove}
                  onChange={(e) => {
                    setRemove(e.target.checked);
                    setDirty(true);
                  }}
                />
                Remove current logo
              </label>
            )}
          </fieldset>
          <fieldset disabled={busy}>
            <legend>Customer visibility</legend>
            {controls.map(([key, label]) => (
              <label className="check" key={key}>
                <input type="checkbox" checked={value[key]} onChange={(e) => change(key, e.target.checked)} />
                {label}
              </label>
            ))}
            {value.showReferrals && (
              <label>
                Referral message
                <textarea
                  value={value.referralMessage ?? ''}
                  maxLength={1000}
                  onChange={(e) => change('referralMessage', e.target.value)}
                />
              </label>
            )}
          </fieldset>
          <div className="actions">
            <button className="primary" disabled={busy || !dirty}>
              {busy ? 'Saving…' : 'Save settings'}
            </button>
            <button className="secondary" type="button" disabled={busy} onClick={load}>
              Reload settings
            </button>
          </div>
        </form>
      )}
      {value && staff.length > 0 && (
        <section className="form" style={{ maxWidth: 720, marginTop: 24 }}>
          <fieldset disabled={busy}>
            <legend>Appointment team photos</legend>
            <label>
              Team member
              <select
                value={member}
                onChange={(e) => {
                  setMember(e.target.value);
                  setPortrait(null);
                }}
              >
                {staff.map((p) => (
                  <option key={p.memberId} value={p.memberId}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {selected?.hasPhoto ? 'Replace photo' : 'Team photo'}
              <input
                type="file"
                key={member + ':' + selected?.revision}
                accept="image/png,image/jpeg"
                onChange={(e) => setPortrait(e.target.files?.[0] ?? null)}
              />
            </label>
            <div className="actions">
              <button
                type="button"
                className="secondary"
                disabled={!portrait}
                onClick={() => savePortrait(false)}
              >
                Save photo
              </button>
              {selected?.hasPhoto && (
                <button type="button" className="secondary" onClick={() => savePortrait(true)}>
                  Remove photo
                </button>
              )}
            </div>
          </fieldset>
        </section>
      )}
    </>
  );
}
