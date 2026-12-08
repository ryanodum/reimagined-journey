'use client';
import { useRef, useState } from 'react';
import { readServiceAddress } from '../lib/service-address';
import { graph, message } from '../lib/staff';
const fields=[['addressLine','Street address'],['city','City'],['region','State or province'],['postalCode','Postal code'],['countryCode','Country code']] as const;
export function ServiceAddress({optional=false}:{optional?:boolean}) {
  return <fieldset><legend>Service address</legend>{fields.map(([key,label])=><label key={key}>{label}
    <input name={'service-'+key} required={!optional && ['addressLine','city','countryCode'].includes(key)} maxLength={key==='countryCode'?2:undefined} pattern={key==='countryCode'?'[A-Za-z]{2}':undefined}/>
  </label>)}</fieldset>;
}
export function AddProperty({clientId,onSaved}:{clientId:string;onSaved:(p:{id:string;addressLine:string;city:string})=>void}) {
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const attempt=useRef({body:'',id:''});
  return <div><button type="button" onClick={()=>setOpen(!open)} aria-expanded={open}>Add property</button>
    {open && <fieldset disabled={busy}><ServiceAddress/><button type="button" onClick={async e=>{
      const fields=e.currentTarget.closest('fieldset')!;
      for(const field of fields.querySelectorAll('input')) if(!field.reportValidity())return;
      const input={clientId,...readServiceAddress(new FormData(e.currentTarget.form!))}, body=JSON.stringify(input);
      if(body!==attempt.current.body)attempt.current={body,id:crypto.randomUUID()};
      setBusy(true);setError('');
      try{const r=await graph<{createProperty:{id:string;addressLine:string;city:string}}>('mutation($i:CreatePropertyInput!){createProperty(input:$i){id addressLine city}}',{i:{...input,requestId:attempt.current.id}});onSaved(r.createProperty);setOpen(false);}
      catch(ex){setError(message(ex));}finally{setBusy(false);}
    }}>Save property</button>{error && <p role="alert">{error}</p>}</fieldset>}</div>;
}
