import {notFound} from 'next/navigation';import {showcaseApi} from '../../../api-origin';
export const dynamic='force-dynamic';
export default async function ShowcasePage({params}:{params:Promise<{tenant:string;slug:string}>}){
 const {tenant,slug}=await params;if(![tenant,slug].every(x=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x)))notFound();
 const response=await fetch(showcaseApi(tenant,slug),{cache:'no-store',redirect:'error'});if(!response.ok)notFound();
 const result=await response.json() as {title:string;business:string;summary:string;photos:string[]};
 return <main className="public-showcase fw-card"><header><strong>{result.business}</strong><h1>{result.title}</h1></header><p className="site-paragraph">{result.summary}</p><section>{result.photos.map((id,i)=><img key={id} src={'/showcase-image/'+tenant+'/'+slug+'/'+id} alt={result.title+' · photo '+(i+1)}/>)}</section></main>;
}
