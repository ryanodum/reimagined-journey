import {readFile} from 'node:fs/promises';
import {fail,str,scalar,row,jsonRequest,type Credential,type FleetPort,type FleetPosition} from './partner-rails.ts';
export type FleetVendor='fleetsharp'|'force';
type Fields={vehicle:string;name:string;observedAt:string;latitude:string;longitude:string;motion:string};
type FleetContract={url:string;method:'GET'|'POST';header:string;prefix?:string;records:string;timeUnit:'milliseconds'|'seconds'|'iso';fields:Fields;motionMap:Record<string,string>};
const matchHost=(host:string,root:string)=>host===root||host.endsWith('.'+root);
const pointer=(value:unknown,path:string)=>path.split('/').slice(1).reduce<unknown>((obj,part)=>row(obj)[part.replaceAll('~1','/').replaceAll('~0','~')],value);
export async function fleetContract(v:FleetVendor):Promise<FleetContract>{
 const file=process.env['FSM_'+v.toUpperCase()+'_CONTRACT'];if(!file)return fail('Install the enrolled fleet account’s read-only positions specification on the server.');
 let c:FleetContract;try{c=JSON.parse(await readFile(file,'utf8')) as FleetContract}catch{return fail('Invalid fleet operation configuration.')}
 const u=new URL(c.url),hosts=v==='fleetsharp'?['fleetsharp.com','linxup.com']:['forcefleettracking.com','moj.io','forcefleet.com'];
 if(u.protocol!=='https:'||u.username||u.password||u.port||u.search||!hosts.some(h=>matchHost(u.hostname,h))||!['GET','POST'].includes(c.method)||!['authorization','x-api-key','api-key'].includes(str(c.header).toLowerCase()))return fail('Use the documented fleet operation on a vendor-owned HTTPS host.');
 if(!['iso','milliseconds','seconds'].includes(c.timeUnit)||!c.motionMap||[c.records,...['vehicle','name','observedAt','latitude','longitude','motion'].map(k=>c.fields?.[k as keyof Fields])].some(p=>!p||!/^\/[\w/~-]{1,180}$/.test(p)))return fail('Configure vehicle fields, timestamp units and status mappings from the enrolled vendor specification.');return c;
}
export class LicensedFleet implements FleetPort{
 private vendor:FleetVendor;private credential:Credential;
 constructor(v:FleetVendor,c:Credential){this.vendor=v;this.credential=c}
 async latest(){const c=await fleetContract(this.vendor),response=await jsonRequest(c.url,{method:c.method,headers:{[c.header]:(c.prefix??'')+this.credential.access,accept:'application/json','content-type':'application/json'},body:c.method==='POST'?'{}':undefined}),records=pointer(response,c.records);
 if(!Array.isArray(records))return fail('Fleet response does not match the enrolled schema.');
 return records.map((r):FleetPosition=>{const read=(field:keyof Fields)=>pointer(r,c.fields[field]),vehicleId=scalar(read('vehicle')),lat=Number(read('latitude')),lng=Number(read('longitude')),raw=read('observedAt');
 const stamp=c.timeUnit==='iso'?Date.parse(str(raw)):Number(raw)*(c.timeUnit==='seconds'?1000:1),motion=c.motionMap[scalar(read('motion'))];
 if(!vehicleId||!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180||!Number.isFinite(stamp)||stamp<=0||!['moving','stopped','idling','offline'].includes(motion))return fail('Invalid vehicle identity, observation time, motion or location.');
 return {vehicleId,name:str(read('name'))||vehicleId,observedAt:new Date(stamp).toISOString(),latitude:lat,longitude:lng,motion};
 });}}

