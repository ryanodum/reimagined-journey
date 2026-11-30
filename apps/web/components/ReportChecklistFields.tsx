'use client';
import {useEffect,useState} from 'react';
import {graph,message} from '../lib/staff';
interface Choices {templates:{id:string;name:string}[];questions:{id:string;heading:string}[]}
export interface ChecklistFilter {checklistId: string; questionIds: string[]}
export default function ReportChecklistFields({value,onChange}:{value:ChecklistFilter;onChange:(v:ChecklistFilter)=>void}) {
  const [choices,setChoices]=useState<Choices>({templates:[],questions:[]}),[error,setError]=useState('');
  useEffect(()=>{
    let live=true;
    setError('');
    graph<{checklistReportChoices:Choices}>('query($t:ID){checklistReportChoices(template:$t)}',{t:value.checklistId||null})
      .then(r=>{if(live)setChoices(r.checklistReportChoices);})
      .catch(e=>{if(live)setError(message(e));});
    return ()=>{live=false;};
  },[value.checklistId]);
  return <fieldset>
    <legend>Checklist responses</legend>
    {error && <p role="alert">{error}</p>}
    <label>Template<select aria-label="Checklist template" value={value.checklistId} onChange={e=>{setChoices({...choices,questions:[]});onChange({checklistId:e.target.value,questionIds:[]});}}>
      <option value="">All templates</option>{choices.templates.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}
    </select></label>
    {choices.questions.length>0 && <fieldset><legend>Answer columns</legend>{choices.questions.map(q=>
      <label key={q.id}><input type="checkbox" checked={value.questionIds.includes(q.id)} onChange={e=>
        onChange({...value,questionIds:e.target.checked?[...value.questionIds,q.id]:value.questionIds.filter(id=>id!==q.id)})}/>{q.heading}</label>)}</fieldset>}
  </fieldset>;
}
