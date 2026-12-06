'use client';
import { useEffect, useState } from 'react';
import { graph, staffPost, message, titleCase } from '../lib/staff';
import { RosterEditor } from './RosterEditor';
import { useWorkspace } from './WorkspaceContext';

type Member = {
  id: string;
  displayName: string;
  role: string;
  state: string;
  preferredLocale: string;
  technicianBio: string|null;
  avatarAssetId: string|null;
};
export function TeamInvitations() {
  const { role } = useWorkspace();
  const [members, setMembers] = useState<Member[]>([]),
    [name, setName] = useState(''),
    [email, setEmail] = useState(''),
    [staffRole, setRole] = useState('field_crew'),
    [lang, setLang] = useState('en'),
    [pending, setPending] = useState(false),
    [notice, setNotice] = useState(''),
    [error, setError] = useState('');
  const [command, setCommand] = useState<{ payload: string; id: string } | null>(null);
  const [roster,setRoster]=useState<{total:number;used:number;invitations:{memberId:string;email:string;expired:boolean}[]}|null>(null);
  const [editing,setEditing]=useState<string|null>(null);
  const [cancel,setCancel]=useState<string|null>(null);
  async function load() {
    const counts=await staffPost<{total:number;used:number;invitations:{memberId:string;email:string;expired:boolean}[]}>('invitationList',{});
    setRoster(counts);
    const rows: Member[] = [];
    let after: string | null = null;
    for (;;) {
      const res: { teamMembers: Member[] } = await graph(
        'query($after:ID){teamMembers(limit:100,afterId:$after){id displayName role state preferredLocale technicianBio avatarAssetId}}',
        { after }
      );
      rows.push(...res.teamMembers);
      if (res.teamMembers.length < 100) break;
      after = res.teamMembers[99].id;
    }
    setMembers(rows);
  }
  useEffect(() => {
    if (['owner', 'admin'].includes(role)) load().catch((e) => setError(message(e)));
  }, [role]);
  if (!['owner', 'admin'].includes(role))
    return (
      <main>
        <h1>Team invitations</h1>
        <p>Administrator access is required.</p>
      </main>
    );
  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    setError('');
    setNotice('');
    setPending(true);
    const input = { name: name.trim(), email: email.trim(), role: staffRole, locale: lang },
      payload = JSON.stringify(input);
    const commandId = command?.payload === payload ? command.id : crypto.randomUUID();
    setCommand({ payload, id: commandId });
    try {
      await staffPost('invite', { commandId, ...input });
      setNotice('Invitation sent to ' + input.email + '.');
      setName('');
      setEmail('');
      setCommand(null);
      await load();
    } catch (e) {
      setError(message(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <main className="page">
      <div className="page-head">
        <div>
          <h1>Team invitations</h1>
          <p>Invite a colleague to an available seat in this workspace.</p>
        </div>
      </div>
      <form className="panel form" onSubmit={send}>
        <h2>Invite a team member</h2>
        <label>
          Full name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={160} required />
        </label>
        <label>
          Email address
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            maxLength={254}
            required
          />
        </label>
        <label>
          Role
          <select value={staffRole} onChange={(e) => setRole(e.target.value)}>
            {[
              'field_crew',
              'senior_field_crew',
              'crew_lead',
              'manager',
              ...(role === 'owner' ? ['admin'] : []),
            ].map((key) => (
              <option key={key} value={key}>
                {titleCase(key)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Invitation language
          <select value={lang} onChange={(e) => setLang(e.target.value)}>
            <option value="en">English</option>
            <option value="es">Español</option>
          </select>
        </label>
        <button type="submit" disabled={pending}>
          {pending ? 'Sending…' : 'Send invitation'}
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <section className="panel">
        <h2>Workspace roster</h2>
        {roster&&<p>{roster.used} of {roster.total} seats in use.</p>}
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Role</th>
              <th>Status</th>
              <th>Language</th><th>Access</th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.id}>
                <td>{m.displayName}</td>
                <td>{titleCase(m.role)}</td>
                <td>{titleCase(m.state)}</td>
                <td>{m.preferredLocale === 'es' ? 'Español' : 'English'}</td>
                <td>{m.role!=='owner' && m.state!=='invited' && <button type="button" onClick={()=>setEditing(m.id)}>Manage {m.displayName}</button>}{m.state==='invited'&&roster?.invitations.some(x=>x.memberId===m.id)&&<>{roster.invitations.find(x=>x.memberId===m.id)?.expired&&<span>Expired · </span>}
                 <button type="button" disabled={pending} onClick={async()=>{
                  const invitation=roster.invitations.find(x=>x.memberId===m.id)!;setPending(true);setError('');
                  try{await staffPost('invite',{commandId:crypto.randomUUID(),name:m.displayName,email:invitation.email,role:m.role,locale:m.preferredLocale});setNotice('Reissued invitation for '+m.displayName+'.');await load();}catch(e){setError(message(e));}finally{setPending(false);}
                 }}>Resend</button>
                 {cancel!==m.id?<button type="button" disabled={pending} onClick={()=>setCancel(m.id)}>Cancel invitation</button>:<>
                 <button type="button" disabled={pending} onClick={async()=>{setPending(true);setError('');try{await graph('mutation($input:TeamStateInput!){deactivateTeamMember(input:$input){id}}',{input:{memberId:m.id,requestId:crypto.randomUUID()}});setCancel(null);setNotice('Invitation cancelled.');await load();}catch(e){setError(message(e));}finally{setPending(false);}}}>Confirm cancellation</button>
                 <button type="button" onClick={()=>setCancel(null)}>Keep invitation</button></>}</>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {editing && members.some(m=>m.id===editing) && <RosterEditor key={editing} member={members.find(m=>m.id===editing)!} onClose={()=>setEditing(null)} refresh={load}/>}
    </main>
  );
}
