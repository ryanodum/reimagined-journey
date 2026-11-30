'use client';
import {useEffect,useState,type FormEvent} from 'react';
import {graph,message} from '../lib/staff';
type Seat={originMemberId:string;destinationMemberId:string;destinationId:string;name:string;role:string;location:string};
type Grant={destinationId:string;originMemberId:string;permission:{requestId:string;memberId:string;capability:string;action:string;effect:string;scope:string|null}};
export function OriginalSeatPermissions(){
 const [seats,setSeats]=useState<Seat[]>([]),[notice,setNotice]=useState(''),[issue,setIssue]=useState(''),[busy,setBusy]=useState(false),
 [effect,setEffect]=useState('deny'),[challenge,setChallenge]=useState<{handle:string;maskedPhone?:string;input:Grant}|null>(null);
 useEffect(()=>{void graph<{originalWorkspaceSeats:Seat[]}>('{originalWorkspaceSeats{originMemberId destinationMemberId destinationId name role location}}').then(d=>setSeats(d.originalWorkspaceSeats)).catch(()=>{});},[]);
 async function send(input:Grant,proof?:{handle:string;code:string}){
  setBusy(true);setIssue('');setNotice('');
  try{
    const res=await fetch('/api/staff/linkedGrant',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...input,proof})}),r=await res.json();
    if(res.status===202){setChallenge({...r,input});return;}
    if(!res.ok)throw new Error(r.error?.message??r.message??'Permission could not be updated.');
    setChallenge(null);setNotice('The destination workspace permission has been updated.');
  }catch(e){setIssue(message(e));}finally{setBusy(false);}
 }
 function submit(e:FormEvent<HTMLFormElement>){
   e.preventDefault();const d=new FormData(e.currentTarget),seat=seats.find(s=>s.destinationMemberId===d.get('seat'));
   if(!seat)return;
   void send({destinationId:seat.destinationId,originMemberId:seat.originMemberId,permission:{requestId:crypto.randomUUID(),memberId:seat.destinationMemberId,capability:String(d.get('capability')),action:String(d.get('action')),effect,scope:effect==='allow'?String(d.get('scope')):null}});
 }
 if(!seats.length)return null;
 return <section className="panel"><h2>Shared team permissions</h2><p>Manage this teammate’s operating permissions from their original workspace. Each location keeps its own role and billed seat.</p>
 {challenge?<form className="form" onSubmit={e=>{e.preventDefault();void send(challenge.input,{handle:challenge.handle,code:String(new FormData(e.currentTarget).get('code'))});}}>
 <label>Verification code{challenge.maskedPhone?' for '+challenge.maskedPhone:''}<input name="code" inputMode="numeric" autoComplete="one-time-code" required/></label><button disabled={busy} className="primary">Verify and save</button></form>
 :<form className="form" onSubmit={submit}><label>Teammate and destination<select name="seat">{seats.map(s=><option key={s.destinationMemberId} value={s.destinationMemberId}>{s.name} · {s.location} ({s.role})</option>)}</select></label>
 <div className="cols"><label>Capability<select name="capability">{['clients','properties','requests','quotes','jobs','visits','invoices','checklists','notes','media','schedule','expenses','timesheets','reports','pricing','pipeline','marketing','activity','history','payments','exports'].map(k=><option key={k}>{k}</option>)}</select></label><label>Action<input name="action" required defaultValue="read"/></label></div>
 <div className="cols"><label>Override<select value={effect} onChange={e=>setEffect(e.target.value)}><option value="deny">Deny</option><option value="allow">Allow</option><option value="inherit">Use preset</option></select></label>
 {effect==='allow'&&<label>Record scope<select name="scope">{['own','assigned','crew','all'].map(k=><option key={k}>{k}</option>)}</select></label>}</div><button className="primary" disabled={busy}>Save location permission</button></form>}
 {notice&&<p role="status">{notice}</p>}{issue&&<p role="alert">{issue}</p>}</section>;
}
