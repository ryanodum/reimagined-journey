'use client';
import {useState} from 'react';
import {graph,message} from '../lib/staff';
import {Alert} from './ui';
import type {Service,Worker,Definition,Boundary} from './FormBuilderModel';
const weekdays=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
const serviceFields='id name unitPriceMinor currency durationMinutes quantityAllowed published';
export const serviceCatalogQuery='{bookableServices{'+serviceFields+'}}';
function ServiceEditor({onCreated,currency}:{onCreated:(s:Service)=>void;currency:string}){
 const [open,setOpen]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const [name,setName]=useState(''),[description,setDescription]=useState(''),[price,setPrice]=useState(''),[duration,setDuration]=useState(60),[scales,setScales]=useState(false);
 const [commandId,setCommand]=useState('');
 async function save(){
  if(!name.trim()||!/^\d+(?:\.\d{1,2})?$/.test(price)||!Number.isInteger(duration)||duration<15||duration>720){setError('Enter a service name, price and a duration between 15 and 720 minutes.');return;}
  setBusy(true);setError('');
  const [whole,fraction='']=price.split('.');
  try{const {setBookableService:service}=await graph<{setBookableService:Service}>(
   'mutation($input:SetBookableServiceInput!){setBookableService(input:$input){'+serviceFields+'}}',
   {input:{commandId,name:name.trim(),description:description.trim()||null,unitPriceMinor:(BigInt(whole)*BigInt(100)+BigInt(fraction.padEnd(2,'0'))).toString(),durationMinutes:duration,quantityAllowed:scales,published:true}});
   onCreated(service);setOpen(false);setName('');setPrice('');setDescription('');setDuration(60);setScales(false);
  }catch(e){setError(message(e));}finally{setBusy(false);}
 }
 if(!open)return <button type="button" className="secondary" onClick={()=>{setCommand(crypto.randomUUID());setOpen(true);}}>Add catalog service</button>;
 return <fieldset className="builder-question"><legend>New bookable service</legend><label>Service name<input value={name} onChange={e=>setName(e.target.value)}/></label>
  <label>Description<textarea value={description} onChange={e=>setDescription(e.target.value)}/></label>
  <div className="builder-columns"><label>Price {currency&&'('+currency+')'}<input inputMode="decimal" value={price} onChange={e=>setPrice(e.target.value)}/></label>
  <label>Minutes per unit<input type="number" min={15} max={720} value={duration} onChange={e=>setDuration(+e.target.value)}/></label></div>
  <label className="builder-check"><input type="checkbox" checked={scales} onChange={e=>setScales(e.target.checked)}/>Allow multiple units</label>
  <Alert>{error}</Alert><div className="actions"><button type="button" disabled={busy} className="secondary" onClick={save}>Save service to catalog</button>
  <button type="button" className="text-button" disabled={busy} onClick={()=>setOpen(false)}>Cancel</button></div></fieldset>;
}
export function BoundaryEditor({boundary,onChange}:{boundary:Boundary|null;onChange:(v:Boundary|null)=>void}){
 const [raw,setRaw]=useState(()=>boundary?JSON.stringify(boundary,null,2):'');
 const [editing,setEditing]=useState(false),[error,setError]=useState('');
 const [south,setSouth]=useState(''),[west,setWest]=useState(''),[north,setNorth]=useState(''),[east,setEast]=useState('');
 const bounds=()=>{const vals=[south,west,north,east].map(Number),[s,w,n,e]=vals;
  if([south,west,north,east].some(v=>!v.trim())||!vals.every(Number.isFinite)||s>=n||w>=e||s< -90||n>90||w< -180||e>180){setError('Enter valid south, west, north and east boundaries.');return;}
  const next:Boundary={type:'Polygon',coordinates:[[[w,s],[e,s],[e,n],[w,n],[w,s]]]};
  onChange(next);setRaw(JSON.stringify(next,null,2));setEditing(false);setError('');
 };
 function applyGeo(){try{const data=JSON.parse(raw) as Boundary;if(!['Polygon','MultiPolygon'].includes(data.type)||!Array.isArray(data.coordinates)||!data.coordinates.length)throw new Error();
  onChange(data);setEditing(false);setError('');}catch{setError('Enter valid Polygon or MultiPolygon GeoJSON.');}}
 return <div className="builder-block"><div className="builder-section-title"><h3>Service area</h3><button type="button" className="text-button" onClick={()=>{setRaw(boundary?JSON.stringify(boundary,null,2):'');setEditing(!editing);}}>{editing?'Close boundary editor':boundary?'Edit boundary':'Set boundary'}</button></div>
  <p>{boundary?'Customers must book inside the saved boundary.':'No map boundary configured.'}</p>
  {editing&&<><div className="builder-columns">{[[south,setSouth,'South latitude'],[west,setWest,'West longitude'],[north,setNorth,'North latitude'],[east,setEast,'East longitude']].map(([v,set,label])=>
    <label key={String(label)}>{String(label)}<input type="number" step="any" value={String(v)} onChange={e=>(set as (s:string)=>void)(e.target.value)}/></label>)}</div>
    <button type="button" className="secondary" onClick={bounds}>Use rectangular boundary</button>
    <details><summary>Custom polygon</summary><label>GeoJSON, longitude before latitude<textarea rows={7} value={raw} onChange={e=>setRaw(e.target.value)}/></label>
    <button type="button" className="secondary" onClick={applyGeo}>Use polygon</button></details>
    {boundary&&<button type="button" className="text-button" onClick={()=>{if(confirm('Remove the geographic booking restriction?')){onChange(null);setRaw('');setEditing(false);}}}>Remove boundary</button>}
    <Alert>{error}</Alert></>}
 </div>;
}
function RadiusEditor({radius,onChange}:{radius:Definition['serviceRadius'];onChange:(v:Definition['serviceRadius'])=>void}) {
 const [line,setLine]=useState(''),[city,setCity]=useState(''),[region,setRegion]=useState(''),[postalCode,setPostalCode]=useState('');
 const [lat,setLat]=useState(String(radius?.latitude??'')),[lng,setLng]=useState(String(radius?.longitude??''));
 const [miles,setMiles]=useState(String(radius?.miles??'')),[manual,setManual]=useState(Boolean(radius));
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 async function apply(){
  setError(''); setBusy(true);
  try {
   if (!(Number(miles)>0 && Number(miles)<=250)) throw Error('Enter a radius between 0.01 and 250 miles.');
   let center;
   if(manual) {
    if (!lat.trim() || !lng.trim() || !Number.isFinite(+lat) || !Number.isFinite(+lng) || Math.abs(+lat)>90 || Math.abs(+lng)>180)
      throw Error('Enter valid center coordinates.');
    center={latitude:+lat,longitude:+lng};
   } else {
    center=(await graph<{bookingRadiusCenter:{latitude:number;longitude:number}}>(
      'query($line:String!,$city:String!,$region:String,$postalCode:String){bookingRadiusCenter(line:$line,city:$city,region:$region,postalCode:$postalCode)}',
      {line,city,region,postalCode})).bookingRadiusCenter;
    setLat(String(center.latitude));setLng(String(center.longitude));
   }
   onChange({...center,miles:+miles});
  } catch(e) {setError(message(e));} finally {setBusy(false);}
 }
 return <fieldset className="builder-block" disabled={busy}><legend>Service radius</legend>
  {radius && <p>{radius.miles} miles from {radius.latitude}, {radius.longitude}</p>}
  <label className="builder-check"><input type="checkbox" checked={manual} onChange={e=>setManual(e.target.checked)}/>Enter center coordinates</label>
  {manual ? <div className="builder-columns">
    <label>Center latitude<input type="number" step="any" value={lat} onChange={e=>setLat(e.target.value)}/></label>
    <label>Center longitude<input type="number" step="any" value={lng} onChange={e=>setLng(e.target.value)}/></label></div> : <>
    <label>Center street address<input value={line} onChange={e=>setLine(e.target.value)}/></label>
    <div className="builder-columns"><label>City<input value={city} onChange={e=>setCity(e.target.value)}/></label>
    <label>State or province<input value={region} onChange={e=>setRegion(e.target.value)}/></label>
    <label>Postal code<input value={postalCode} onChange={e=>setPostalCode(e.target.value)}/></label></div></>}
  <label>Radius in miles<input type="number" min="0.01" max="250" step="0.01" value={miles} onChange={e=>setMiles(e.target.value)}/></label>
  <button type="button" onClick={apply}>Apply radius</button>
  {radius && <button type="button" onClick={()=>onChange(null)}>Remove radius</button>}
  <Alert>{error}</Alert></fieldset>;
}
export function FormBuilderScheduling({form,update,services,workers,currency,onService}:{form:Definition;update:(p:Partial<Definition>)=>void;services:Service[];workers:Worker[];currency:string;onService:(s:Service)=>void}){
 const windows=form.workWindows;
 function patch(i:number,value:Partial<Definition['workWindows'][number]>){update({workWindows:windows.map((w,index)=>index===i?{...w,...value}:w)});}
 return <><div className="builder-block"><h3>Available services</h3>{!services.length&&<p>No published services in the catalog.</p>}
  <div className="builder-services">{services.map(s=><label key={s.id} className="builder-check"><input type="checkbox" checked={form.serviceIds.includes(s.id)}
   onChange={e=>update({serviceIds:e.target.checked?[...new Set([...form.serviceIds,s.id])]:form.serviceIds.filter(x=>x!==s.id)})}/>{s.name}<small>{s.durationMinutes} min</small></label>)}</div>
  <ServiceEditor onCreated={onService} currency={currency}/></div>
  <div className="builder-block"><h3>Booking times</h3><div className="builder-columns"><label>Minimum lead time (minutes)<input type="number" min={0} value={form.leadMinutes} onChange={e=>update({leadMinutes:+e.target.value})}/></label>
  <label>Start interval (minutes)<input type="number" min={1} max={1440} value={form.slotIntervalMinutes} onChange={e=>update({slotIntervalMinutes:+e.target.value})}/></label></div>
  {windows.map((w,i)=><div key={i} className="builder-window"><label>Worker<select value={w.memberId} onChange={e=>patch(i,{memberId:e.target.value})}>
    {!workers.some(m=>m.id===w.memberId)&&<option value={w.memberId}>Unavailable worker</option>}
    {workers.map(m=><option key={m.id} value={m.id}>{m.displayName}</option>)}</select></label>
    <label>Day<select value={w.isoWeekday} onChange={e=>patch(i,{isoWeekday:+e.target.value})}>{weekdays.map((day,i)=><option key={day} value={i+1}>{day}</option>)}</select></label>
    <label>From<input type="time" required value={w.localStart} onChange={e=>patch(i,{localStart:e.target.value})}/></label><label>Until<input type="time" required value={w.localEnd} onChange={e=>patch(i,{localEnd:e.target.value})}/></label>
    <button type="button" className="text-button" onClick={()=>update({workWindows:windows.filter((_,n)=>n!==i)})}>Remove</button></div>)}
   <button type="button" className="secondary" disabled={!workers.length} onClick={()=>update({workWindows:[...windows,{memberId:workers[0].id,isoWeekday:1,localStart:'09:00',localEnd:'17:00'}]})}>Add availability window</button></div>
   <label>Allowed postal codes (one per line)
     <textarea defaultValue={(form.allowedPostalCodes ?? []).join('\n')} onChange={e=>update({allowedPostalCodes:e.target.value.split(/\r?\n/).map(code=>code.trim().toUpperCase()).filter(Boolean)})}/>
   </label>
   <RadiusEditor radius={form.serviceRadius} onChange={serviceRadius=>update({serviceRadius,serviceArea:null})}/>
   {!form.serviceRadius && <BoundaryEditor boundary={form.serviceArea} onChange={serviceArea=>update({serviceArea,serviceRadius:null})}/>}</>;
}
