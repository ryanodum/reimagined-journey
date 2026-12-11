export const fieldTypes={text:'Short text',number:'Number',area:'Area measurement',date:'Date',boolean:'Yes or no',single:'Choose one',multiple:'Choose several',images:'Photos'} as const;
export type Kind=keyof typeof fieldTypes;
export type Question={id:string;label:string;kind:Kind;required?:boolean;choices?:string[]};
export type Page={heading:string;questions:Question[]};
export type WorkWindow={memberId:string;isoWeekday:number;localStart:string;localEnd:string};
export type Boundary={type:'Polygon'|'MultiPolygon';coordinates:unknown[]};
export type Definition={
 formId?:string;expectedVersion?:number;name:string;slug:string;bookingType:'request'|'assessment'|'service';
 approvalRequired:boolean;accentColor:string;logoUpload?:string|null;timezone:string;pages:Page[];serviceIds:string[];serviceArea:Boundary|null;serviceRadius?:{latitude:number;longitude:number;miles:number}|null;allowedPostalCodes:string[];
 workWindows:WorkWindow[];leadMinutes:number;slotIntervalMinutes:number;isDefault:boolean;visibleInHub:boolean
};
export type Summary={id:string;name:string;slug:string;version:number;bookingType:Definition['bookingType'];token:string;isDefault:boolean};
export type Model={definition:Definition;logoAssetId?:string|null;token:string;history:{version:number;publishedAt:string;pageCount:number;questionCount:number}[]};
export type Service={id:string;name:string;unitPriceMinor:string;currency:string;durationMinutes:number;quantityAllowed:boolean;published:boolean};
export type Worker={id:string;displayName:string;state:string};
export function blank():Definition{return {name:'',slug:'',bookingType:'request',approvalRequired:true,accentColor:'#24533b',
 timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC',pages:[{heading:'Service details',questions:[]}],serviceIds:[],serviceArea:null,allowedPostalCodes:[],
 workWindows:[],leadMinutes:0,slotIntervalMinutes:15,isDefault:false,visibleInHub:false};}
export function move<T>(rows:T[],index:number,offset:number):T[]{
 const next=rows.slice();const to=index+offset;
 if(to>=0&&to<rows.length)[next[index],next[to]]=[next[to],next[index]];
 return next;
}
