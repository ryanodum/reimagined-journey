import {cookies} from 'next/headers';
import {redirect} from 'next/navigation';
import {apiOrigin,staffCookie} from '../../../lib/origin';
import {DeveloperConsent} from '../../../components/DeveloperPanel';
import '../../../components/accounting-books.css';
export const dynamic='force-dynamic';
export default async function Page({searchParams}:{searchParams:Promise<Record<string,string|string[]|undefined>>}){
 const query=await searchParams,params=new URLSearchParams();
 for(const key of ['client_id','redirect_uri','scope','state','code_challenge']){const value=query[key];if(typeof value==='string'&&value.length<=1024)params.set(key,value);}
 const current='/developers/consent?'+params.toString(),credential=(await cookies()).get(staffCookie)?.value;
 const signed=credential?await fetch(apiOrigin()+'/v1/me',{headers:{authorization:'Bearer '+credential},cache:'no-store',signal:AbortSignal.timeout(10000)}):null;
 if(!signed?.ok)redirect('/login?returnTo='+encodeURIComponent(current));
 return <main style={{maxWidth:680,margin:'4rem auto',padding:'0 1rem'}}><DeveloperConsent/></main>;
}
