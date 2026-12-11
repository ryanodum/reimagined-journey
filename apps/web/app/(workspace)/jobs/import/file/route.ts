import {decodeCsv} from '../../../../../../../packages/contracts/src/competitor-csv';
import {NextRequest} from 'next/server';
import {apiOrigin,graphPath,staffCookie} from '../../../../../lib/origin';
import {signedIngressHeaders} from '../../../../../../../packages/contracts/src/ingress';
export async function POST(req:NextRequest){
  const token=req.cookies.get(staffCookie)?.value;
  if(!token)return Response.json({error:'Sign in to import jobs.'},{status:401});
  if(req.headers.get('origin')!==(process.env.FSM_WEB_ORIGIN??req.nextUrl.origin)||req.headers.get('sec-fetch-site')==='cross-site')return new Response(null,{status:403});
  if(!req.headers.get('content-type')?.startsWith('text/csv'))return new Response(null,{status:415});
  const key=req.headers.get('idempotency-key');if(!key||!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(key))return Response.json({error:'Invalid import request ID.'},{status:400});
  const reader=req.body?.getReader();if(!reader)return Response.json({error:'File is empty.'},{status:400});
  const chunks:Uint8Array[]=[];let bytes=0;
  while(true){const part=await reader.read();if(part.done)break;bytes+=part.value.length;
    if(bytes>3500000){await reader.cancel();return Response.json({error:'CSV exceeds the API request size.'},{status:413});}chunks.push(part.value);}
  const csv=decodeCsv(Buffer.concat(chunks));
  const body=JSON.stringify({query:'mutation($input:JobCsvInput!){importJobsCsv(input:$input){id count}}',variables:{input:{requestId:key,csv}}});
  if(Buffer.byteLength(body)>3500000)return Response.json({error:'CSV exceeds the API request size.'},{status:413});
  try{
    const response=await fetch(apiOrigin()+graphPath,{method:'POST',headers:{...signedIngressHeaders(req.headers,'POST',graphPath),authorization:'Bearer '+token,'content-type':'application/json'},body,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(180000)});
    const result=await response.json();
    if(!response.ok||result.errors?.length||!result.data)return Response.json({errorReportCsv:result.errors?.[0]?.extensions?.errorReportCsv,error:result.errors?.[0]?.message??'Import failed. Retry the same file.'},{status:response.ok?400:response.status});
    return Response.json(result.data.importJobsCsv,{headers:{'cache-control':'private,no-store'}});
  }catch{return Response.json({error:'Import status is unavailable. Retry the same file to retrieve its result.'},{status:503});}
}
