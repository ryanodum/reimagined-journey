'use client';
import {useEffect,useState} from 'react';
import Link from 'next/link';
import {graph,message} from '../lib/staff';
type Event={id:string;eventType:string;objectType:string;objectId:string;label:string;actor:string;at:string;changes:{field:string;from:string|null;to:string|null}[]};
type Pref={type:string;visible:boolean};
const fields='id eventType objectType objectId label actor at changes{field from to}';
const label=(s:string)=>s.replace(/[_.]/g,' ');
export function TeamActivity({record}:{record?:{id:string;type:string}}){
 const [items,setItems]=useState<Event[]>([]),[prefs,setPrefs]=useState<Pref[]>([]),[filter,setFilter]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(true),[more,hasMore]=useState(false);
 async function load(cursor?:string){
  setBusy(true);setError('');
  try{
   let rows:Event[];
   if(record){rows=(await graph<{recordHistory:Event[]}>('query($id:ID!,$t:String!,$a:ID){recordHistory(type:$t,id:$id,after:$a){'+fields+'}}',{id:record.id,t:record.type,a:cursor??null})).recordHistory;}
   else{const r=await graph<{activityFeed:Event[];activityPreferences:Pref[]}>('query($t:String){activityFeed(type:$t){'+fields+'} activityPreferences{type visible}}',{t:filter||null});rows=r.activityFeed;setPrefs(r.activityPreferences);}
   setItems(old=>cursor?[...old,...rows]:rows);hasMore(!!record&&rows.length===100);
  }catch(e){setError(message(e));}finally{setBusy(false);}
 }
 useEffect(()=>{void load();},[record?.id,record?.type,filter]);
 async function download(){setError('');try{const r=await graph<{exportActivity:string}>('query($t:String){exportActivity(type:$t)}',{t:filter||null});
 const url=URL.createObjectURL(new Blob([r.exportActivity],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='activity.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(e){setError(message(e));}}
 return <main><header className="pagehead"><div>{record&&<Link href="/activity">Account activity</Link>}<h1>{record?'Record history':'Account activity'}</h1>{record&&items[0]&&<p>{items[0].label}</p>}</div><button onClick={()=>void load()} disabled={busy}>Refresh</button></header>
 {error&&<p role="alert">{error}</p>}
 {!record&&prefs.length>0&&<div className="panel"><label>Record type <select value={filter} onChange={e=>setFilter(e.target.value)}><option value="">All visible activity</option>{prefs.map(p=><option key={p.type} value={p.type}>{label(p.type)}</option>)}</select></label>
 <button type="button" onClick={()=>void download()}>Download CSV</button><details><summary>Notification preferences</summary>{prefs.map(p=><label key={p.type}><input type="checkbox" checked={p.visible} disabled={busy} onChange={async e=>{const visible=e.target.checked;setBusy(true);try{await graph('mutation($t:String!,$v:Boolean!){setActivityPreference(type:$t,visible:$v){type visible}}',{t:p.type,v:visible});await load();}catch(e){setError(message(e));setBusy(false);}}}/>Show {label(p.type)} activity</label>)}</details></div>}
 {!error&&busy&&!items.length&&<p role="status">Loading activity…</p>}
 {!error&&!busy&&!items.length&&<p>No activity is visible.</p>}
 {items.length>0&&<section className="panel"><ol style={{listStyle:'none',padding:0}}>{items.map(e=><li className="detail-row" key={e.id}><div><small>{new Date(e.at).toLocaleString()} · {e.actor}</small><p><strong>{label(e.eventType)}</strong> · {record?e.label:<Link href={'/history/'+e.objectType+'/'+e.objectId}>{e.label}</Link>}</p>{record&&e.changes.map(c=><div key={c.field}>{label(c.field)} · {c.from??'—'} → {c.to??'—'}</div>)}</div></li>)}</ol>{more&&<button onClick={()=>void load(items.at(-1)?.id)}>Earlier changes</button>}</section>}
 </main>;
}
