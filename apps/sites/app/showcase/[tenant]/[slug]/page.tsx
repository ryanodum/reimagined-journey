import {notFound} from 'next/navigation';import {showcaseApi} from '../../../api-origin';
export const dynamic='force-dynamic';
export default async function ShowcasePage({params}:{params:Promise<{tenant:string;slug:string}>}){
 const {tenant,slug}=await params;if(![tenant,slug].every(x=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x)))notFound();
 const response=await fetch(showcaseApi(tenant,slug),{cache:'no-store',redirect:'error'});if(!response.ok)notFound();
 const result=await response.json() as {title:string;business:string;summary:string;photos:string[]};
 return <main style={{maxWidth:900,margin:'0 auto',padding:'clamp(20px,6vw,76px)'}}><header><strong>{result.business}</strong><h1>{result.title}</h1></header><p style={{lineHeight:1.6,whiteSpace:'pre-wrap'}}>{result.summary}</p><section>{result.photos.map((id,i)=><img key={id} src={'/showcase-image/'+tenant+'/'+slug+'/'+id} alt={result.title+' · photo '+(i+1)} style={{maxWidth:'100%',height:'auto',marginBottom:16}}/>)}</section></main>;
}
