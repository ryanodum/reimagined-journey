'use client';
import { RecordBusinessUnit } from './BusinessUnitsPanel';
import { RecordCustomFields } from './RecordCustomFields';
import OwnershipTransfer from './OwnershipTransfer';
import { useWorkspace } from './WorkspaceContext';
import { useState, useEffect, useCallback } from 'react';
import { graph, message, titleCase } from '../lib/staff';
type Option = {
  capability: string;
  action: string;
  effect: string;
  scope: string | null;
  presetScope: string | null;
  canAllow: boolean;
};
type Member = { id: string; role: string; displayName: string; technicianBio?:string|null;avatarAssetId?:string|null; state: string };
export function RosterEditor({
  member,
  refresh,
  onClose,
}: {
  member: Member;
  refresh: () => Promise<void>;
  onClose: () => void;
}) {
  const workspace = useWorkspace();
  const [bio, setBio] = useState(member.technicianBio ?? ''),
    [avatar, setAvatar] = useState('');
  const [role, setRole] = useState(member.role),
    [options, setOptions] = useState<Option[]>([]),
    [index, setIndex] = useState(0);
  const [effect, setEffect] = useState('inherit'),
    [scope, setScope] = useState('own'),
    [busy, setBusy] = useState(false),
    [confirm, setConfirm] = useState(false);
  const [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const load = useCallback(async () => {
    const d = await graph<{ memberPermissionOptions: Option[] }>(
      'query($id:ID!){memberPermissionOptions(memberId:$id){capability action effect scope presetScope canAllow}}',
      { id: member.id }
    );
    setOptions(d.memberPermissionOptions);
  }, [member.id]);
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, [load, member.role]);
  const option = options[index];
  useEffect(() => {
    if (option) {
      setEffect(option.effect);
      setScope(option.scope ?? option.presetScope ?? 'own');
    }
  }, [option]);
  async function save(name: string, type: string, patch: object) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await graph(
        'mutation($i:' +
          type +
          '!){' +
          name +
          '(input:$i){' +
          (name === 'setMemberPermission' ? 'effect' : 'id') +
          '}}',
        { i: { memberId: member.id, requestId: crypto.randomUUID(), ...patch } }
      );
      await Promise.all([refresh(), load()]);
      setConfirm(false);
      setNotice(name==='updateTechnicianProfile'?'Arrival profile saved.':'Team access updated.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel form">
      <h2>{member.displayName}</h2>
      <RecordBusinessUnit kind="member" id={member.id} />
      <RecordCustomFields entityKind="member" entityId={member.id} />
      <p>{titleCase(member.state)}</p>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <label>
        Preset role
        <select value={role} onChange={(e) => setRole(e.target.value)}>
          {['admin', 'manager', 'crew_lead', 'senior_field_crew', 'field_crew'].map((r) => (
            <option key={r} value={r}>
              {titleCase(r)}
            </option>
          ))}
        </select>
      </label>
      <button
        disabled={busy || role === member.role}
        onClick={() => save('assignTeamRole', 'AssignTeamRoleInput', { role })}
      >
        Save role
      </button>
      <fieldset>
        <legend>Customer arrival profile</legend>
        <label>
          Technician bio
          <textarea maxLength={800} value={bio} onChange={(e) => setBio(e.target.value)} />
        </label>
        <label>
          Arrival photo
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            onChange={(e) => {
              const file = e.target.files?.[0];
              setAvatar('');
              if (!file) return;
              if (file.size > 1000000) {
                setError('Choose a photo under 1 MB.');
                return;
              }
              const reader = new FileReader();
              setBusy(true);
              reader.onload = () => {
                setAvatar(String(reader.result).split(',')[1]);
                setBusy(false);
              };
              reader.onerror = () => {
                setError('Photo could not be read.');
                setBusy(false);
              };
              reader.readAsDataURL(file);
            }}
          />
        </label>
        <button
          disabled={busy}
          onClick={() =>
            save('updateTechnicianProfile', 'TechnicianProfileInput', {
              technicianBio: bio || null,
              avatarBase64: avatar || undefined,
            })
          }
        >
          Save arrival profile
        </button>
      </fieldset>
      {option && (
        <fieldset>
          <legend>Individual permission</legend>
          <label>
            Capability and action
            <select value={index} onChange={(e) => setIndex(Number(e.target.value))}>
              {options.map((o, i) => (
                <option key={o.capability + '/' + o.action} value={i}>
                  {titleCase(o.capability)} · {titleCase(o.action)}
                </option>
              ))}
            </select>
          </label>
          <p>Preset access · {titleCase(option.presetScope ?? 'none')}</p>
          <label>
            Override
            <select value={effect} onChange={(e) => setEffect(e.target.value)}>
              <option value="inherit">Use preset</option>
              <option value="deny">Deny</option>
              <option value="allow" disabled={!option.canAllow}>
                Allow
              </option>
            </select>
          </label>
          {effect === 'allow' && (
            <label>
              Record scope
              <select value={scope} onChange={(e) => setScope(e.target.value)}>
                {['all', 'own', 'assigned', 'crew'].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </label>
          )}
          <button
            disabled={busy}
            onClick={() =>
              save('setMemberPermission', 'MemberPermissionInput', {
                capability: option.capability,
                action: option.action,
                effect,
                scope: effect === 'allow' ? scope : null,
              })
            }
          >
            Save permission
          </button>
        </fieldset>
      )}
      {member.state === 'active' ? (
        <>
          {confirm ? (
            <>
              <p>
                Deactivating {member.displayName} ends their workspace access. Their billed seat stays on the
                subscription.
              </p>
              <button disabled={busy} onClick={() => save('deactivateTeamMember', 'TeamStateInput', {})}>
                Confirm deactivation
              </button>
              <button onClick={() => setConfirm(false)}>Keep active</button>
            </>
          ) : (
            <button onClick={() => setConfirm(true)}>Deactivate teammate</button>
          )}
        </>
      ) : (
        <button disabled={busy} onClick={() => save('reactivateTeamMember', 'TeamStateInput', {})}>
          Reactivate teammate
        </button>
      )}
      {member.state === 'active' && (
        <OwnershipTransfer key={member.id} member={member} canStart={workspace.role === 'owner'} />
      )}
      <button onClick={onClose}>Close team member</button>
    </section>
  );
}
