import {NextRequest} from 'next/server';
import {apiOrigin,staffCookie} from '../../../../../../../lib/origin';
import {signedIngressHeaders} from '../../../../../../../../../packages/contracts/src/ingress';
const uuid=/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export async function GET(request:NextRequest,{params}:{params:Promise<{id:string;lineId:string}>}){
  const {id,lineId}=await params;
  if(!uuid.test(id)||!uuid.test(lineId))return new Response(null,{status:404});
  const token=request.cookies.get(staffCookie)?.value;if(!token)return new Response(null,{status:401});
  const path='/v1/jobs/'+id+'/lines/'+lineId+'/image';
  try{
    const asset=await fetch(apiOrigin()+path,{headers:{...signedIngressHeaders(request.headers,'GET',path),authorization:'Bearer '+token},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(30000)});
    return new Response(asset.body,{status:asset.status,headers:{'content-type':asset.headers.get('content-type')??'application/octet-stream','cache-control':'private,no-store','x-content-type-options':'nosniff'}});
  }catch{return new Response(null,{status:503});}
}
