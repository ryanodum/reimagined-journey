'use client';
import {useState} from 'react';
import {useRouter} from 'next/navigation';
import {Inquiry} from './ClientRecord';
import {useSearchValue,useStaffRead} from '../lib/use-staff-read';
import type {Client} from '../lib/models';
export function NewRequest({initialClient}:{initialClient?:string}) {
  const router=useRouter(), [id,setId]=useState(initialClient || ''), [search,setSearch]=useState('');
  const clients=useStaffRead<{id:string;displayName:string}[]>('query($s:String){result:clientDirectory(search:$s,archived:false,limit:25){id displayName}}',{s:useSearchValue(search)},0);
  const record=useStaffRead<Client>('query($id:ID!){result:clientDetail(clientId:$id){id displayName properties{id addressLine city label archivedAt}}}',{id},0,!!id);
  return <section className="form"><h1>New request</h1>
    <label>Find customer<input type="search" value={search} onChange={e=>setSearch(e.target.value)}/></label>
    <label>Customer<select value={id} onChange={e=>setId(e.target.value)}><option value="">Choose a customer</option>
      {id && !clients?.data?.some(c=>c.id===id) && <option value={id}>{record?.data?.displayName}</option>}
      {clients?.data?.map(c=><option key={c.id} value={c.id}>{c.displayName}</option>)}</select></label>
    {(record?.error || clients?.error) && <p role="alert">{record?.error || clients?.error}</p>}
    {record?.data && <Inquiry key={id} client={record.data} onSaved={request=>router.push('/requests/'+request)} onCancel={()=>router.push('/requests')}/>}
  </section>;
}
