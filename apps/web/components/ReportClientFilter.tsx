'use client';
import {useEffect,useState} from 'react';
import {graph} from '../lib/staff';
export default function ReportClientFilter({value,onChange}:{value:string;onChange:(id:string)=>void}){
 const [term,setTerm]=useState(''),[options,setOptions]=useState<{id:string;displayName:string}[]>([]);
 useEffect(()=>{let live=true;const task=setTimeout(()=>graph<{clientDirectory:{id:string;displayName:string}[]}>('query($s:String){clientDirectory(search:$s,archived:false,limit:100){id displayName}}',{s:term||null}).then(r=>{if(live)setOptions(r.clientDirectory)}).catch(()=>{if(live)setOptions([])}),175);
 return()=>{live=false;clearTimeout(task)}},[term]);
 return <div><label>Find client<input type="search" value={term} onChange={e=>setTerm(e.target.value)} placeholder="Name, email or phone"/></label><label>Client<select value={value} onChange={e=>onChange(e.target.value)}><option value="">All accessible clients</option>{value&&!options.some(o=>o.id===value)&&<option value={value}>Selected client</option>}{options.map(o=><option key={o.id} value={o.id}>{o.displayName}</option>)}</select></label></div>
}
