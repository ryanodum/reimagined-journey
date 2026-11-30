'use client';
import {fieldTypes,move,type Kind,type Page,type Question} from './FormBuilderModel';
export function FormBuilderQuestions({pages,onChange}:{pages:Page[];onChange:(pages:Page[])=>void}){
 function update(index:number,page:Page){onChange(pages.map((p,i)=>i===index?page:p));}
 function updateQuestion(pi:number,qi:number,change:Partial<Question>){
  update(pi,{...pages[pi],questions:pages[pi].questions.map((q,i)=>i===qi?{...q,...change}:q)});
 }
 return <div className="builder-pages">{pages.map((page,pi)=><section key={pi} className="builder-page" aria-label={'Page '+(pi+1)}>
   <div className="builder-section-title"><h3>Page {pi+1}</h3><div className="builder-tools">
    <button type="button" disabled={pi===0} onClick={()=>onChange(move(pages,pi,-1))} aria-label={'Move page '+(pi+1)+' earlier'}>Move up</button>
    <button type="button" disabled={pi===pages.length-1} onClick={()=>onChange(move(pages,pi,1))} aria-label={'Move page '+(pi+1)+' later'}>Move down</button>
    <button type="button" disabled={pages.length<2} onClick={()=>{if(confirm('Remove this page and its questions from the next revision?'))onChange(pages.filter((_,i)=>i!==pi));}}>Remove page</button>
   </div></div>
   <label>Page heading<input required maxLength={160} value={page.heading} onChange={e=>update(pi,{...page,heading:e.target.value})}/></label>
   {page.questions.map((q,qi)=><fieldset key={q.id} className="builder-question"><legend>Question {qi+1}</legend>
    <div className="builder-columns"><label>Question label<input required value={q.label} maxLength={500} onChange={e=>updateQuestion(pi,qi,{label:e.target.value})}/></label>
    <label>Answer type<select value={q.kind} onChange={e=>{const kind=e.target.value as Kind;updateQuestion(pi,qi,{kind,choices:['single','multiple'].includes(kind)?q.choices??['']:undefined});}}>
      {Object.entries(fieldTypes).map(([v,label])=><option key={v} value={v}>{label}</option>)}</select></label></div>
    {(q.kind==='single'||q.kind==='multiple')&&<label>Choices, one per line<textarea required rows={3} value={(q.choices??[]).join('\n')}
      onChange={e=>updateQuestion(pi,qi,{choices:e.target.value.split('\n')})}/></label>}
    <div className="builder-row"><label className="builder-check"><input type="checkbox" checked={!!q.required} onChange={e=>updateQuestion(pi,qi,{required:e.target.checked})}/>Required</label>
    <div className="builder-tools">
    <button type="button" disabled={qi===0} onClick={()=>update(pi,{...page,questions:move(page.questions,qi,-1)})}>Move up</button>
    <button type="button" disabled={qi===page.questions.length-1} onClick={()=>update(pi,{...page,questions:move(page.questions,qi,1)})}>Move down</button>
    <button type="button" onClick={()=>{if(confirm('Remove this question from the next revision?'))update(pi,{...page,questions:page.questions.filter(x=>x.id!==q.id)});}}>Remove</button>
    </div></div>
   </fieldset>)}
   <button type="button" className="secondary" onClick={()=>update(pi,{...page,questions:[...page.questions,{id:crypto.randomUUID(),label:'',kind:'text',required:false}]})}>Add question</button>
 </section>)}<button type="button" className="secondary" onClick={()=>onChange([...pages,{heading:'',questions:[]}])}>Add page</button></div>;
}
