'use client';
import {useWebLocale} from '../WebLocale';
import {useEffect,useState,type FormEvent} from 'react';
import {graph,message} from '../../lib/staff';
export function ArrivalSettings(){
  const {t}=useWebLocale();
 const [value,setValue]=useState(''),[saved,setSaved]=useState(false),[issue,setIssue]=useState(''),[busy,setBusy]=useState(true);
 useEffect(()=>{let live=true;void graph<{defaultArrivalWindow:number|null}>('{defaultArrivalWindow}').then(r=>{if(live)setValue(r.defaultArrivalWindow?.toString()??'');}).catch(e=>{if(live)setIssue(message(e));}).finally(()=>{if(live)setBusy(false);});return()=>{live=false;};},[]);
 async function save(e:FormEvent){e.preventDefault();setBusy(true);setIssue('');setSaved(false);try{await graph('mutation($i:DefaultWindowInput!){setDefaultArrivalWindow(input:$i)}',{i:{requestId:crypto.randomUUID(),minutes:value?Number(value):null}});setSaved(true);}catch(e){setIssue(message(e));}finally{setBusy(false);}}
 return <details className="panel"><summary>{t('Default visit arrival window')}</summary><form className="form" onSubmit={save}><label>{t('Window in minutes')}<input type="number" min="15" max="240" value={value} onChange={e=>{setValue(e.target.value);setSaved(false);}} placeholder={t('Exact start time')}/></label><p className="subtitle">{t('Timed visits use this range unless the job has its own arrival window. Leave it blank to show the start time.')}</p><button disabled={busy} className="secondary">{t('Save default')}</button></form>{saved&&<p role="status">{t('Default updated.')}</p>}{issue&&<p role="alert">{t(issue)}</p>}</details>;
}
