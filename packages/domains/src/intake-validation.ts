import {createHash} from 'node:crypto';
export class IntakeError extends Error {
  code: 'INVALID_INPUT'|'FORBIDDEN'|'NOT_FOUND'|'CONFLICT'|'OUTSIDE_AREA';
  constructor(code:IntakeError['code'],message:string) { super(message); this.code=code; }
}
export function invalid(message:string): never { throw new IntakeError('INVALID_INPUT',message); }
export function uuid(value:unknown):string {
  if(typeof value!=='string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)) invalid('Invalid identifier.');
  return value.toLowerCase();
}
export function text(value:unknown,max:number,label:string):string {
  if(typeof value!=='string' || !value.trim() || value.length>max || value.includes('\0')) invalid('Invalid '+label+'.');
  return value.trim();
}
export function integer(value:unknown,min:number,max:number,label:string):number {
  if(typeof value!=='number' || !Number.isInteger(value) || value<min || value>max) invalid('Invalid '+label+'.');
  return value;
}
export function digest(value:unknown):Buffer {
  const canonical=JSON.stringify(value,(_key,v:unknown)=>v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)) : v);
  return createHash('sha256').update(canonical).digest();
}
export interface IntakeQuestion {id:string;label:string;kind:'text'|'number'|'area'|'date'|'boolean'|'single'|'multiple'|'images';required?:boolean;choices?:string[]}
export interface IntakePage {heading:string;questions:IntakeQuestion[]}
export interface Window {memberId:string;isoWeekday:number;localStart:string;localEnd:string}
export interface PublishFormInput {
  commandId:string;formId?:string;expectedVersion?:number;name:string;slug:string;
  bookingType:'request'|'assessment'|'service';approvalRequired?:boolean;accentColor?:string;logoUpload?:string|null;
  timezone:string;pages:IntakePage[];serviceIds?:string[];workWindows?:Window[];
  serviceRadius?: { latitude: number; longitude: number; miles: number } | null;
  allowedPostalCodes?: string[] | null;
  serviceArea?:{type:string;coordinates:unknown}|null;leadMinutes?:number;slotIntervalMinutes?:number;
  isDefault?:boolean;visibleInHub?:boolean;
}
export function normalizePostalCodes(codes: string[] | null) {
  if (codes == null) return [];
  if (!Array.isArray(codes)) invalid('Expected a list of postal codes.');
  return [...new Set(codes.map(code => text(code,32,'postal code').toUpperCase()))];
}
export function validatePublication(input:PublishFormInput) {
  uuid(input.commandId);
  if(input.formId) {uuid(input.formId);integer(input.expectedVersion,1,2147483646,'expected version');}
  text(input.name,150,'form name');text(input.timezone,100,'timezone');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(text(input.slug,100,'slug'))) invalid('Use a lowercase URL slug.');
  if (!['request','assessment','service'].includes(input.bookingType)) invalid('Invalid form type.');
  if(input.accentColor && !/^#[0-9a-fA-F]{6}$/.test(input.accentColor)) invalid('Invalid brand color.');
  integer(input.leadMinutes??0,0,525600,'lead time');integer(input.slotIntervalMinutes??15,1,1440,'slot interval');
  if(!Array.isArray(input.pages)||!input.pages.length||input.pages.length>100) invalid('Supply 1 to 100 form pages.');
  const ids=new Set<string>();
  for(const page of input.pages) {
    if(!page || !Array.isArray(page.questions) || page.questions.length>100) invalid('Invalid form page.');
    text(page.heading,160,'page heading');
    for(const q of page.questions) {
      if(!q || !['text','number','area','date','boolean','single','multiple','images'].includes(q.kind)) invalid('Unsupported question type.');
      const id=uuid(q.id); if(ids.has(id)) invalid('Question IDs must be distinct.');ids.add(id);
      text(q.label,500,'question label');
      if(q.kind==='single'||q.kind==='multiple'){
        if(!Array.isArray(q.choices)||!q.choices.length||q.choices.length>100||new Set(q.choices).size!==q.choices.length) invalid('Choices must be distinct.');
        for(const choice of q.choices)text(choice,255,'choice');
      } else if(q.choices?.length) invalid('This field cannot have choices.');
    }
  }
  if(input.serviceIds && (!Array.isArray(input.serviceIds)||input.serviceIds.length>100||new Set(input.serviceIds).size!==input.serviceIds.length)) invalid('Choose up to 100 distinct services.');
  for(const id of input.serviceIds??[])uuid(id);
  if(input.workWindows && (!Array.isArray(input.workWindows)||input.workWindows.length>1400))invalid('Invalid work windows.');
  for(const window of input.workWindows??[]) {
    uuid(window.memberId);integer(window.isoWeekday,1,7,'weekday');
    const hhmm=/^(?:[01]\d|2[0-3]):[0-5]\d$/;
    if(!hhmm.test(window.localStart)||!hhmm.test(window.localEnd)||window.localEnd<=window.localStart)invalid('Invalid local availability window.');
  }
  if (input.serviceRadius != null) {
    const { latitude, longitude, miles } = input.serviceRadius;
    if (![latitude, longitude, miles].every(Number.isFinite) || latitude < -90 || latitude > 90 ||
        longitude < -180 || longitude > 180 || miles <= 0 || miles > 250)
      invalid('Enter a valid center and a service radius of up to 250 miles.');
  }
  if(input.serviceArea && !['MultiPolygon','Polygon'].includes(input.serviceArea.type)) invalid('Service area must be a polygon.');
}
export interface SubmissionInput {
  turnstileToken?: string;
  submissionKey:string;version:number;referralCode?:string;name:string;email:string;phone?:string;summary:string;
  address:{line:string;city:string;country:string;region?:string;postalCode?:string;latitude:number;longitude:number};
  answers: Record<string,unknown>;photos?:{questionId:string;name:string;mimeType:string;base64:string}[];
  utm?:{source?:string;medium?:string;campaign?:string;term?:string;content?:string};
  services?:{serviceId:string;quantity:number}[];booking?:{startsAt:string;memberId?:string};
}
export interface StoredPhoto {questionId:string;name:string;mimeType:string;bytes:Buffer;sha256:Buffer}
function validPhotoMagic(bytes:Buffer,type:string):boolean {
  if(type==='image/png')return bytes.length>=33 && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && bytes.toString('ascii',12,16)==='IHDR' && bytes.toString('ascii',bytes.length-8,bytes.length-4)==='IEND';
  if(type==='image/jpeg')return bytes.length>4 && bytes[0]===255 && bytes[1]===216 && bytes[2]===255 && bytes.at(-2)===255 && bytes.at(-1)===217;
  return ['image/heic','image/heif'].includes(type) && bytes.length>=24 && bytes.toString('ascii',4,8)==='ftyp'
    && ['heic','heix','mif1','hevc','hevx','msf1'].includes(bytes.toString('ascii',8,12));
}
export function validateSubmission(input:SubmissionInput,pages:IntakePage[]):StoredPhoto[] {
  uuid(input.submissionKey);integer(input.version,1,2147483647,'form version');text(input.name,200,'name');
  text(input.email,254,'email');if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email))invalid('Enter a valid email.');
  if(input.phone)text(input.phone,50,'phone');text(input.summary,5000,'description');
  if(input.referralCode)text(input.referralCode,200,'referral link');
  const addr=input.address;
  if(!addr || !/^[A-Z]{2}$/.test(addr.country))invalid('Enter a service address.');
  text(addr.line,300,'street');text(addr.city,150,'city');
  if(addr.region)text(addr.region,150,'region');if(addr.postalCode)text(addr.postalCode,32,'postal code');
  if(!Number.isFinite(addr.latitude)||Math.abs(addr.latitude)>90||!Number.isFinite(addr.longitude)||Math.abs(addr.longitude)>180)invalid('Enter valid map coordinates.');
  if(input.utm) for(const [key,value] of Object.entries(input.utm)) {
    if(!['source','medium','campaign','term','content'].includes(key))invalid('Unsupported attribution field.');
    text(value,500,'attribution');
  }
  if(!input.answers||typeof input.answers!=='object'||Array.isArray(input.answers))invalid('Answers must be keyed by question.');
  const photos=input.photos??[];
  if(!Array.isArray(photos)||photos.length>10)invalid('Upload at most ten photos.');
  const questions=new Map(pages.flatMap(page=>page.questions.map(q=>[q.id,q] as const)));
  for(const id of Object.keys(input.answers))if(!questions.has(id))invalid('Question is absent from the published version.');
  const stored=photos.map(photo=>{
    if(!photo||questions.get(photo.questionId)?.kind!=='images'||typeof photo.base64!=='string'||!photo.base64.length||photo.base64.length>13333336
      || photo.base64.length%4!==0)invalid('Invalid image upload.');
    const bytes=Buffer.from(photo.base64,'base64');
    if(bytes.length>10000000||bytes.toString('base64')!==photo.base64||!validPhotoMagic(bytes,photo.mimeType))invalid('Image data does not match its declared format or exceeds 10 MB.');
    return {questionId:photo.questionId,name:text(photo.name,180,'image name').replace(/[\/\\\r\n]/g,'_'),mimeType:photo.mimeType,bytes,sha256:createHash('sha256').update(bytes).digest()};
  });
  for(const q of questions.values()) {
    const v=input.answers[q.id];
    if(q.kind==='images') {
      if(v!==undefined)invalid('Supply image bytes in photos.');
      if(q.required&&!stored.some(p=>p.questionId===q.id))invalid('A required photo is missing.');
      continue;
    }
    if(v==null||v==='') {if(q.required)invalid('Required answer missing: '+q.label);continue;}
    let valid=false;
    switch(q.kind){
      case 'text': valid=typeof v==='string'&&v.trim().length>0&&v.length<=10000;break;
      case 'number': valid=typeof v==='number'&&Number.isFinite(v);break;
      case 'boolean': valid=typeof v==='boolean';break;
      case 'date': {const timestamp=typeof v==='string'?Date.parse(v+'T00:00:00Z'):NaN;valid=Number.isFinite(timestamp)&&new Date(timestamp).toISOString().slice(0,10)===v;break;}
      case 'single': valid=typeof v==='string'&&!!q.choices?.includes(v);break;
      case 'multiple': valid=Array.isArray(v)&&(!q.required||v.length>0)&&new Set(v).size===v.length&&v.every(x=>typeof x==='string'&&q.choices?.includes(x));break;
      case 'area': valid=typeof v==='object'&&'value' in v&&typeof v.value==='number'&&Number.isFinite(v.value)&&v.value>=0&&'unit' in v&&['sqft','sqm','acre','hectare'].includes(String(v.unit));break;
    }
    if(!valid)invalid('Invalid answer: '+q.label);
  }
  return stored;
}
