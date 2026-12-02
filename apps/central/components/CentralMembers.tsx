'use client';
import { useEffect, useState } from 'react';

type Unit={id:string;name:string};
type Member={id:string;name:string;state:string;canManage:boolean;canViewFinances:boolean;unitIds:string[];lastLogin:string|null;self:boolean};
type Graph=(query:string,variables:object)=>Promise<Record<string,any>>;
export default function CentralMembers({graph,units}:{graph:Graph;units:Unit[]}) {
  const [search,setSearch]=useState(''),[cursors,setCursors]=useState<(string|null)[]>([null]);
  const [page,setPage]=useState<{members:Member[];next:string|null}>(),[editing,edit]=useState<Member|null>(null);
  const [message,setMessage]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[generation,refresh]=useState(0);
  useEffect(()=>{
    let active=true;
    setPage(undefined);setError('');
    const timer=setTimeout(()=>void graph('query($search:String!,$after:ID){centralMemberDirectory(search:$search,after:$after)}',
      {search,after:cursors.at(-1)}).then(r=>{if(active)setPage(r.centralMemberDirectory)})
      .catch(e=>{if(active)setError(e.message)}),search?180:0);
    return ()=>{active=false;clearTimeout(timer)};
  },[search,cursors,generation,graph]);
  async function save(member:Member,active:boolean) {
    setBusy(true);setError('');setMessage('');
    try {
      await graph('mutation($i:CentralMemberInput!){changeCentralMemberAccess(input:$i){id state}}',{i:{
        commandId:crypto.randomUUID(),memberId:member.id,active,canManage:member.canManage,canViewFinances:member.canViewFinances,
        unitIds:member.unitIds.filter(id=>units.some(u=>u.id===id))}});
      setMessage(active?'Member access updated.':'Central access deactivated.');edit(null);refresh(v=>v+1);
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  return <section><h2>Member access</h2><label>Find a head-office member<input type="search" value={search} onChange={e=>{setSearch(e.target.value);setCursors([null]);edit(null);}}/></label>
    {error&&<p role="alert">{error} <button onClick={()=>refresh(v=>v+1)}>Retry</button></p>}{message&&<p role="status">{message}</p>}
    {page?<div className="fw-table-wrap"><table className="fw-table"><thead><tr><th>Member</th><th>Central status</th><th>Last workspace sign-in</th><th>Action</th></tr></thead>
      <tbody>{page.members.map(m=><tr key={m.id}><td>{m.name}</td><td>{m.state}</td><td>{m.lastLogin?new Date(m.lastLogin).toLocaleString():'No recorded sign-in'}</td>
        <td><button type="button" disabled={busy} onClick={()=>{edit({...m,unitIds:[...m.unitIds]});setMessage('');}}>{m.state==='eligible'?'Grant access':'Manage access'}</button></td></tr>)}</tbody></table>
      {!page.members.length&&<p>No matching members.</p>}</div>:!error&&<p role="status">Loading members…</p>}
    {(page?.next||cursors.length>1)&&<nav aria-label="Member pages"><button disabled={!page||cursors.length===1} onClick={()=>{edit(null);setCursors(c=>c.slice(0,-1));}}>Previous page</button>
      <button disabled={!page?.next} onClick={()=>{if(page?.next){edit(null);setCursors(c=>[...c,page.next]);}}}>Next page</button></nav>}
    {editing&&<form onSubmit={e=>{e.preventDefault();void save(editing,true);}}><h2>Location access · {editing.name}</h2>
      <fieldset disabled={busy}><legend>Operating locations</legend>
      {units.map(u=><label key={u.id}><input type="checkbox" checked={editing.unitIds.includes(u.id)} onChange={e=>edit({...editing,unitIds:e.target.checked?[...editing.unitIds,u.id]:editing.unitIds.filter(id=>id!==u.id)})}/>{u.name}</label>)}
      <label><input type="checkbox" checked={editing.canManage} disabled={editing.self} onChange={e=>edit({...editing,canManage:e.target.checked})}/> Manage locations and members</label>
      <label><input type="checkbox" checked={editing.canViewFinances} onChange={e=>edit({...editing,canViewFinances:e.target.checked})}/> View financials and royalties</label>
      <button>{editing.state==='deactivated'?'Reactivate access':'Save member access'}</button>
      {editing.state==='active'&&!editing.self&&<button type="button" onClick={()=>{if(window.confirm('Deactivate Central access for '+editing.name+'?'))void save(editing,false);}}>Deactivate access</button>}
      <button type="button" onClick={()=>edit(null)}>Cancel</button></fieldset></form>}
  </section>;
}
