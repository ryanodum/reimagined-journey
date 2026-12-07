import { proxyFetch } from '../../../../../../../packages/contracts/src/proxy-fetch';
import {showcaseApi} from '../../../../api-origin';
export async function GET(_req:Request,{params}:{params:Promise<{tenant:string;slug:string;id:string}>}){
 const {tenant,slug,id}=await params;if(![tenant,slug,id].every(x=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x)))return new Response(null,{status:404});
 const r=await proxyFetch(showcaseApi(tenant,slug,id),{cache:'no-store',redirect:'error'});if(!r.ok)return new Response(null,{status:r.status});return new Response(r.body,{headers:{'content-type':'image/jpeg','cache-control':'private, no-store','x-content-type-options':'nosniff'}});
}
