import { proxyFetch } from '../../../../../../../packages/contracts/src/proxy-fetch';
import {NextRequest} from 'next/server';
export async function GET(req:NextRequest,{params}:{params:Promise<{id:string}>}){
  const token=req.cookies.get('fsm_central_access')?.value;
  if(!token)return new Response('Sign in to Central to download this report.',{status:401});
  const {id}=await params;
  if(!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id))return new Response(null,{status:404});
  const res=await proxyFetch(new URL('/v1/central/exports/'+id,process.env.FSM_API_ORIGIN??'http://127.0.0.1:4000'),{headers:{authorization:'Bearer '+token},cache:'no-store',redirect:'error'});
  const headers=new Headers({'cache-control':'private,no-store'});
  for(const k of ['content-type','content-disposition']){const v=res.headers.get(k);if(v)headers.set(k,v);}
  return new Response(res.body,{status:res.status,headers});
}
