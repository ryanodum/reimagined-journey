import { proxyFetch } from '../../../../../../packages/contracts/src/proxy-fetch';
import {NextResponse} from 'next/server';
export async function GET(_req:Request,{params}:{params:Promise<{token:string}>}){
 const {token}=await params;if(!/^[a-zA-Z0-9_-]{43}$/.test(token))return new NextResponse(null,{status:404});
 const api=new URL(process.env.FSM_API_ORIGIN??'http://127.0.0.1:4000');const res=await proxyFetch(api.origin+'/public/arrival/'+token,{cache:'no-store',redirect:'error'});
 return new NextResponse(res.ok?res.body:null,{status:res.status,headers:{'Content-Type':'application/json','Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
}

