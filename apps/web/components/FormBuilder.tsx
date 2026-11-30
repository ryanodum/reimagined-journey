'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import {graph,message,titleCase} from '../lib/staff';
import {Alert,Feedback,Icon} from './ui';
import {FormBuilderQuestions} from './FormBuilderQuestions';
import {FormBuilderScheduling,serviceCatalogQuery} from './FormBuilderScheduling';
import {blank,type Definition,type Model,type Service,type Summary,type Worker} from './FormBuilderModel';
import './FormBuilder.css';

const catalogQuery='{intakeFormCatalog{id name slug bookingType version token isDefault}}';
const editorQuery='query($formId:ID!){intakeFormEditor(formId:$formId)}';
const publishMutation='mutation($input:PublishBookingFormInput!){publishBookingForm(input:$input){formId version token}}';
const tabs=['Form settings','Pages & questions','Services & availability','Sharing'] as const;
type Tab=typeof tabs[number];

export function FormBuilder({sitesOrigin}:{sitesOrigin:string}){
 const [forms,setForms]=useState<Summary[]>([]),[services,setServices]=useState<Service[]>([]),[workers,setWorkers]=useState<Worker[]>([]);
 const [currency,setCurrency]=useState(''),[form,setForm]=useState<Definition|null>(null),[token,setToken]=useState(''),[history,setHistory]=useState<Model['history']>([]);
 const [hasLogo,setHasLogo]=useState(false);
 const [tab,setTab]=useState<Tab>(tabs[0]),[dirty,setDirty]=useState(false),[loading,setLoading]=useState(true),[saving,setSaving]=useState(false);
 const [error,setError]=useState(''),[status,setStatus]=useState('');
 const command=useRef<{fingerprint:string;id:string}|null>(null);
 const alive=useRef(true);
 const load=useCallback(async()=>{
  setLoading(true);setError('');
  try{
   const [catalog,available,regional]=await Promise.all([
    graph<{intakeFormCatalog:Summary[]}>(catalogQuery),graph<{bookableServices:Service[]}>(serviceCatalogQuery),
    graph<{regionalSettings:{currency:string}}>('{regionalSettings{currency}}')]);
   const roster:Worker[]=[];let after:string|null=null;
   for(;;){
    const page:Worker[]=(await graph<{teamMembers:Worker[]}>('query($after:ID){teamMembers(limit:100,afterId:$after){id displayName state}}',{after})).teamMembers;
    roster.push(...page.filter(worker=>worker.state==='active'));
    if(page.length<100)break;after=page[99].id;
   }
   if(alive.current){setForms(catalog.intakeFormCatalog);setServices(available.bookableServices.filter(s=>s.published));setWorkers(roster);setCurrency(regional.regionalSettings.currency);}
  }catch(e){if(alive.current)setError(message(e));}finally{if(alive.current)setLoading(false);}
 },[]);
 useEffect(()=>{alive.current=true;void load();return()=>{alive.current=false;};},[load]);
 useEffect(()=>{
  if(!dirty)return;
  const guard=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue='';};
  const guardLink=(event:MouseEvent)=>{
    if(event.defaultPrevented||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey||event.button!==0)return;
    const link=event.target instanceof Element?event.target.closest('a[href]'):null;
    if(link instanceof HTMLAnchorElement && link.target!=='_blank' && link.origin===location.origin && link.pathname!==location.pathname
      && !confirm('Discard your unpublished changes?')){event.preventDefault();event.stopPropagation();}
  };
  window.addEventListener('beforeunload',guard);document.addEventListener('click',guardLink,true);
  return()=>{window.removeEventListener('beforeunload',guard);document.removeEventListener('click',guardLink,true);};
 },[dirty]);
 function update(patch:Partial<Definition>){setForm(f=>f?{...f,...patch}:f);setDirty(true);setStatus('');}
 function close(){
   if(dirty&&!confirm('Discard your unpublished changes?'))return;
   setForm(null);setDirty(false);setToken('');setTab(tabs[0]);setError('');setStatus('');void load();
 }
 async function edit(id:string){
  setLoading(true);setError('');setStatus('');
  try{const {intakeFormEditor:model}=await graph<{intakeFormEditor:Model}>(editorQuery,{formId:id});
   setHasLogo(Boolean(model.logoAssetId));setForm(model.definition);setToken(model.token);setHistory(model.history);setTab(tabs[0]);setDirty(false);command.current=null;
  }catch(e){setError(message(e));}finally{setLoading(false);}
 }
 function newForm(){setHasLogo(false);setForm(blank());setToken('');setHistory([]);setTab(tabs[0]);setError('');setStatus('');setDirty(false);command.current=null;}
 async function publish(){
  if(!form)return;setError('');setStatus('');
  if(!form.name.trim()||!form.slug.trim()){setError('Enter a form name and URL slug.');setTab(tabs[0]);return;}
  if(form.bookingType!=='request'&&!form.workWindows.length){setError('Add an availability window so customers can select a time.');setTab(tabs[2]);return;}
  if(form.bookingType==='service'&&!form.serviceIds.length){setError('Select at least one service.');setTab(tabs[2]);return;}
  if(form.pages.some(p=>!p.heading.trim()||p.questions.some(q=>!q.label.trim()||(['single','multiple'].includes(q.kind)&&!q.choices?.every(c=>c.trim()))))){setError('Complete the page headings, question labels and choices before publishing.');setTab(tabs[1]);return;}
  setSaving(true);
  try{
   const fingerprint=JSON.stringify(form);
   if(command.current?.fingerprint!==fingerprint)command.current={fingerprint,id:crypto.randomUUID()};
   const {publishBookingForm:saved}=await graph<{publishBookingForm:{formId:string;version:number;token:string}}>(publishMutation,{input:{...form,commandId:command.current.id}});
   if(form.logoUpload!==undefined)setHasLogo(!!form.logoUpload);
   setForm(f=>f?{...f,logoUpload:undefined,formId:saved.formId,expectedVersion:saved.version}:f);setToken(saved.token);setDirty(false);setTab('Sharing');
   setHistory(h=>[{version:saved.version,publishedAt:new Date().toISOString(),pageCount:form.pages.length,questionCount:form.pages.reduce((n,p)=>n+p.questions.length,0)},...h.filter(v=>v.version!==saved.version)]);
   setStatus('Version '+saved.version+' is published.');command.current=null;
  }catch(e){setError(message(e));}finally{setSaving(false);}
 }
 const url=token?new URL('/book/'+token,sitesOrigin).href:'';
 async function copy(value:string){try{await navigator.clipboard.writeText(value);setStatus('Copied to clipboard.');}catch{setStatus('Select the link or embed code below to copy it.');}}
 if(!form)return <section className="builder"><div className="builder-heading"><div><h1>Booking forms</h1></div><button type="button" className="primary" disabled={loading||!!error} onClick={newForm}><Icon name="plus"/>New form</button></div>
   <Alert>{error}</Alert>{error&&<button className="secondary" onClick={load}>Retry</button>}
   {loading?<p role="status">Loading forms…</p>:!error&&<div className="list">{!forms.length?<div className="builder-empty"><h2>Publish your first form</h2><p>Add the questions and services customers need to request work.</p><button type="button" className="secondary" onClick={newForm}>Create form</button></div>:
    <><div className="builder-list-head"><span>Form</span><span>Type</span><span>Version</span></div>{forms.map(f=><button key={f.id} className="builder-list-row" onClick={()=>edit(f.id)}>
     <strong>{f.name}{f.isDefault&&<small>Default form</small>}</strong><span>{titleCase(f.bookingType)}</span><span>{f.version}</span></button>)}</>}</div>}</section>;
 return <section className="builder"><button type="button" className="text-button builder-back" disabled={saving} onClick={close}><Icon name="back"/>Booking forms</button>
  <div className="builder-heading"><div><h1>{form.formId?form.name||'Edit form':'New form'}</h1>
   <p>{dirty?'Unpublished changes':form.expectedVersion?'Published version '+form.expectedVersion:'Draft'}</p></div>
   <button type="button" className="primary" disabled={saving||(!dirty&&!!form.formId)} onClick={publish}>{saving?'Publishing…':form.formId?'Publish revision':'Publish form'}</button></div>
  <Alert>{error}</Alert><Feedback>{status}</Feedback>
  <div className="builder-tabs" aria-label="Form editor sections">{tabs.map(t=><button key={t} type="button" aria-current={tab===t?'step':undefined} onClick={()=>setTab(t)}>{t}</button>)}</div>
  <fieldset className="builder-panel form" disabled={saving}><legend className="builder-visually-hidden">{tab}</legend>
   {tab===tabs[0]&&<><h2>Form settings</h2><div className="builder-columns">
    <label>Form name<input autoComplete="off" required maxLength={150} value={form.name} onChange={e=>{const name=e.target.value;
      const auto=(v:string)=>v.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
      update({name,...(!form.formId&&(!form.slug||auto(form.name)===form.slug)?{slug:auto(name)}:{})});}}/></label>
    <label>URL slug<input required maxLength={100} value={form.slug} onChange={e=>update({slug:e.target.value})}/></label>
    <label>Form type<select value={form.bookingType} onChange={e=>update({bookingType:e.target.value as Definition['bookingType']})}>
      <option value="request">Work request</option><option value="assessment">Assessment booking</option><option value="service">Service booking</option></select></label>
    <label>Time zone<input required list="builder-timezones" value={form.timezone} onChange={e=>update({timezone:e.target.value})}/><datalist id="builder-timezones">
      {['UTC','America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Toronto','Europe/London','Australia/Sydney'].map(z=><option key={z}>{z}</option>)}</datalist></label></div>
    <label>Business logo<input type="file" accept="image/png,image/jpeg" onChange={async e=>{
      const file=e.target.files?.[0];if(!file)return;
      if(file.size>1048576||!['image/png','image/jpeg'].includes(file.type)){setError('Choose a PNG or JPEG logo up to 1 MiB.');return;}
      const reader=new FileReader();reader.onload=()=>{setError('');update({logoUpload:String(reader.result).split(',')[1]});};reader.onerror=()=>setError('Could not read that logo.');reader.readAsDataURL(file);
    }}/></label>
    {(form.logoUpload || (hasLogo && form.logoUpload!==null))&&<div><span>Business logo selected</span> <button type="button" className="secondary" onClick={()=>update({logoUpload:null})}>Remove logo</button></div>}
    <label className="builder-color">Brand color<input type="color" value={form.accentColor} onChange={e=>update({accentColor:e.target.value})}/><span>{form.accentColor}</span></label>
    {form.bookingType==='assessment'&&<label className="builder-check"><input type="checkbox" checked={form.approvalRequired} onChange={e=>update({approvalRequired:e.target.checked})}/>Require staff approval for assessments</label>}
    <label className="builder-check"><input type="checkbox" checked={form.isDefault} onChange={e=>update({isDefault:e.target.checked})}/>Make this the default form</label>
    <label className="builder-check"><input type="checkbox" checked={form.visibleInHub} onChange={e=>update({visibleInHub:e.target.checked})}/>Show in Client Hub</label></>}
   {tab===tabs[1]&&<><h2>Pages &amp; questions</h2><FormBuilderQuestions pages={form.pages} onChange={pages=>update({pages})}/></>}
   {tab===tabs[2]&&<><h2>Services &amp; availability</h2><FormBuilderScheduling form={form} update={update} services={services} currency={currency} workers={workers}
    onService={s=>{setServices(list=>[...list.filter(old=>old.id!==s.id),s]);update({serviceIds:[...new Set([...form.serviceIds,s.id])]});}}/></>}
   {tab===tabs[3]&&<><h2>Share form</h2>{url?<><label>Customer link<input readOnly value={url} onFocus={e=>e.target.select()}/></label>
    <div className="actions"><a className="primary" href={url} target="_blank" rel="noreferrer">Open customer form</a><button type="button" className="secondary" onClick={()=>copy(url)}>Copy link</button></div>
    <label>Website embed code<textarea readOnly rows={3} value={'<iframe title="Service booking" src="'+url+'" width="100%" height="850" loading="lazy"></iframe>'} onFocus={e=>e.target.select()}/></label>
    <h3>Publication history</h3><ul className="builder-history">{history.map(v=><li key={v.version}><strong>Version {v.version}</strong><span>{v.pageCount} {v.pageCount===1?'page':'pages'} · {v.questionCount} {v.questionCount===1?'question':'questions'}</span><time dateTime={v.publishedAt}>{new Date(v.publishedAt).toLocaleString()}</time></li>)}</ul></>:<p>Publish this form to create its customer link.</p>}</>}
  </fieldset></section>;
}
