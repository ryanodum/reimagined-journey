import { expectedWorkspaceHeader } from '../../../../../../packages/contracts/src/workspace-actor';
import { signedIngressHeaders } from '../../../../../../packages/contracts/src/ingress';
import { NextRequest, NextResponse } from 'next/server';
import { apiOrigin, graphPath, staffCookie } from '../../../../lib/origin';

const paths: Record<string, string> = {
  comms: '/v1/settings/comms',
  commsSave: '/v1/settings/comms',
  commsProvision: '/v1/settings/comms/twilio/provision',
  commsRegister: '/v1/settings/comms/10dlc/submit',
  commsSync: '/v1/settings/comms/10dlc/status',
  commsUsage: '/v1/settings/comms/sms-usage',
  signup: '/v1/session/signup',
  'billing-checkout': '/v1/billing/checkout',
  'billing-portal': '/v1/billing/portal',
  connectOnboard: '/v1/payments/connect/onboard',
  connectRefresh: '/v1/payments/connect/refresh',
  connectStatus: '/v1/payments/connect/status',
  login: '/v1/session/login',
  workspaces: '/v1/session/workspaces',
  beginOwnership: '/v1/team/ownership/begin',
  confirmOwnership: '/v1/team/ownership/confirm',
  enrollTotp: '/v1/security/totp/enroll',
  verifyTotp: '/v1/security/totp/verify',
  disableTotp: '/v1/security/totp/disable',
  confirmLogin: '/v1/security/confirm-login',
  recover: '/v1/credential/recover',
  resetPassword: '/v1/credential/reset',
  enrollSms: '/v1/security/enroll',
  changePhone: '/v1/security/change-phone',
  recoverPhone: '/v1/security/recover-phone',
  confirmRecoveredPhone: '/v1/security/confirm-recovered-phone',
  logout: '/v1/session/logout',
  switchLocation: '/v1/session/switch-location',
  linkedGrant: '/v1/franchise/member-permission',
  graphql: graphPath,
  invite: '/v1/team/invitations',
  invitationList: '/v1/team/invitations/list',
  invitationPreview: '/v1/team/invitations/preview',
  invitationAccept: '/v1/team/invitations/accept',
};
const cacheHeaders = { 'cache-control': 'private, no-store' };

function error(message: string, status: number) {
  return NextResponse.json({ error: { message } }, { status, headers: cacheHeaders });
}

export async function POST(request: NextRequest, context: { params: Promise<{ action: string }> }) {
  const { action } = await context.params;
  if (!Object.hasOwn(paths, action)) return error('Unknown action.', 404);
  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  const expectedOrigin = process.env.FSM_WEB_ORIGIN
    ? new URL(process.env.FSM_WEB_ORIGIN).origin
    : request.nextUrl.protocol + '//' + host;
  let sameOrigin = false;
  try {
    sameOrigin = !!origin && new URL(origin).origin === expectedOrigin;
  } catch {
    sameOrigin = false;
  }
  if (!sameOrigin || request.headers.get('sec-fetch-site') === 'cross-site')
    return error('This action requires the staff workspace.', 403);
  if (action !== 'connectStatus' && !request.headers.get('content-type')?.startsWith('application/json'))
    return error('Send a JSON request.', 415);

  const token = request.cookies.get(staffCookie)?.value;
  const publicAction=['signup','login','workspaces','confirmLogin','recover','recoverPhone','confirmRecoveredPhone','resetPassword','invitationPreview','invitationAccept'].includes(action);
  if (!publicAction && !token) return error('Sign in to continue.', 401);
  const method = ['connectStatus','comms','commsUsage'].includes(action) ? 'GET' : action==='commsSave' ? 'PUT' : 'POST';
  const headers = new Headers({ ...signedIngressHeaders(request.headers, method, paths[action]), 'content-type': 'application/json' });
  const ua=request.headers.get('user-agent');
  if(ua) headers.set('user-agent',ua.slice(0,512));
  const expectedActor = request.headers.get(expectedWorkspaceHeader);
  if ((['graphql','billing-checkout','billing-portal'].includes(action) || action.startsWith('comms')) && expectedActor !== null) headers.set(expectedWorkspaceHeader, expectedActor);
  const trustedDevice=request.cookies.get('fw_owner_device')?.value;
  if((action==='login'||action==='switchLocation')&&trustedDevice)headers.set('x-fieldwork-device-trust',trustedDevice);
  if (!publicAction && token) headers.set('authorization', 'Bearer ' + token);
  const maxBytes = action === 'graphql' ? 18_000_000 : 128000;
  if (Number(request.headers.get('content-length') ?? 0) > maxBytes)
    return error('Request is too large.', 413);
  const reader = request.body?.getReader();
  if (!reader && method !== 'GET') return error('Send a JSON request.', 400);
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (reader) {
    const chunk = await reader.read();
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return error('Request is too large.', 413);
    }
    chunks.push(chunk.value);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  if(action==='linkedGrant'){
    let input:{destinationId:string;originMemberId:string;permission:Record<string,unknown>;proof?:{handle:string;code:string}};
    try{input=JSON.parse(body);}catch{return error('Send a valid permission request.',400);}
    if(!input || typeof input.destinationId!=='string' || typeof input.originMemberId!=='string' || !input.permission)return error('Choose a teammate and destination.',400);
    const exchange=input.proof?'/v1/security/confirm-login':'/v1/session/switch-location';
    const relayHeaders=(path:string)=>new Headers({...signedIngressHeaders(request.headers,'POST',path),'content-type':'application/json',authorization:'Bearer '+token});
    const begin=relayHeaders(exchange);
    if(trustedDevice)begin.set('x-fieldwork-device-trust',trustedDevice);
    const transient=await fetch(new URL(exchange,apiOrigin()),{method:'POST',headers:begin,body:JSON.stringify(input.proof?{...input.proof,remember:false}:{tenantId:input.destinationId}),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000)});
    const challenge=await transient.json();
    if(transient.status===202 || !transient.ok)return NextResponse.json(challenge,{status:transient.status,headers:cacheHeaders});
    if(!challenge.accessToken)return error('Verify the destination workspace.',403);
    headers.set('x-fsm-destination-session',challenge.accessToken);
    try{
      const response=await fetch(new URL(paths.linkedGrant,apiOrigin()),{method:'POST',headers,body:JSON.stringify({destinationId:input.destinationId,originMemberId:input.originMemberId,permission:input.permission}),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000)});
      return NextResponse.json(await response.json(),{status:response.status,headers:cacheHeaders});
    }finally{
      const close=relayHeaders('/v1/session/logout');close.set('authorization','Bearer '+challenge.accessToken);
      await fetch(new URL('/v1/session/logout',apiOrigin()),{method:'POST',headers:close,body:'{}',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10000)}).catch(()=>{});
    }
  }
  let deadline=action==='commsRegister' ? 120000 : action==='commsProvision' ? 60000 : 20000;
  if (action==='graphql' && /\b(?:bulkChangeSchedule|importInvoiceCsv|revertInvoiceImport|importClients|importCatalogCsv|importJobsCsv)\b/.test(body)) {
    // Old clients still wait synchronously. The API extends its socket deadline
    // only when the authenticated resolver actually executes the bulk command.
    try {
      const {query}=JSON.parse(body);
      if (typeof query==='string' && /\b(?:bulkChangeSchedule|importInvoiceCsv|revertInvoiceImport|importClients|importCatalogCsv|importJobsCsv)\b/.test(query)) deadline=120000;
    } catch { return error('Send a valid GraphQL request.',400); }
  }
  let result: Response;
  try {
    result = await fetch(apiOrigin() + paths[action], {
      method,
      headers,
      body: method === 'GET' ? undefined : body,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(deadline),
    });
  } catch {
    return error('The workspace service is unavailable. Try again.', 503);
  }
  if((action==='login'||action==='switchLocation')&&result.status===202)return NextResponse.json(await result.json(),{status:202,headers:cacheHeaders});
  if ((action === 'signup'||action === 'login'||action==='confirmLogin'||action==='switchLocation'||action==='invitationAccept') && result.ok) {
    const { accessToken, expiresAt,deviceProof } = (await result.json()) as { accessToken: string; expiresAt: string;deviceProof?:string };
    const response = NextResponse.json({ ok: true, workspaceId: accessToken.split('.')[1] }, { headers: cacheHeaders });
    if(deviceProof)response.cookies.set('fw_owner_device',deviceProof,{path:'/api/staff',maxAge:2592000,httpOnly:true,sameSite:'strict',secure:request.nextUrl.protocol==='https:'});
    response.cookies.set(staffCookie, accessToken, {
      path: '/',
      expires: new Date(expiresAt),
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
    });
    return response;
  }
  const response = new NextResponse(result.status === 204 ? null : await result.text(), {
    status: result.status,
    headers: { ...cacheHeaders, 'content-type': 'application/json' },
  });
  const retryAfter = result.headers.get('retry-after');
  if (retryAfter && result.status === 429) response.headers.set('retry-after', retryAfter);
  if (
    (action === 'logout' && (result.ok || result.status === 401)) ||
    (action === 'graphql' && result.status === 401)
  )
    response.cookies.delete(staffCookie);
  return response;
}
