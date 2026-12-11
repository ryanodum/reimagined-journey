import { randomBytes } from 'node:crypto';
import { signedIngressHeaders } from '../../../../../../packages/contracts/src/ingress';
import { NextRequest, NextResponse } from 'next/server';

const cookieName = 'fsm_client_hub';
const upstream: Record<string, string> = {
  invoiceFiles:'/hub/invoices',invoiceFile:'/hub/invoices',
  quoteLogo: '/hub/quotes',
  portrait: '/hub/appointments',
  logo: '/hub/logo',
  lienPdf:'/hub/waivers',
  changeOrderPdf:'/hub/change-orders',
  pdf: '/hub/documents',
  document: '/hub/documents',
  manageMembership: "/hub/memberships/manage",
  signWaiver: '/hub/waivers/sign',
  answerChangeOrder: "/hub/change-orders/respond",
  overview: '/hub/overview',
  business: '/hub/business',
  invite: '/hub/access/request',
  exchange: '/hub/access/exchange',
  preview: '/hub/overview',
  reverify: '/hub/access/reverify',
  logout: '/hub/access/logout',
  confirm: '/hub/appointments/confirm',
  reschedule:'/hub/appointments/reschedule',
  slots: '/hub/appointments/slots',
  submit: '/hub/requests',
  quote: '/hub/quotes',
  quoteSelection: '/hub/quotes',
  quoteApprove: '/hub/quotes',
  quoteChanges: '/hub/quotes',
  quoteMedia: '/hub/quotes',
  authorizePayment:'/hub/invoices',authorizeQuoteDeposit:'/hub/quotes',
  depositOptions:'/hub/quotes',depositCheckout:'/hub/quotes',depositRefresh:'/hub/quotes',depositSimulate:'/hub/quotes',
  financing:'/hub/financing',financingApply:'/hub/financing',financingConfirm:'/hub/financing',
  invoiceOptions:'/hub/invoices',invoiceCheckout:'/hub/invoices',invoiceResume:'/hub/invoices',invoiceRelease:'/hub/invoices',invoiceRefresh:'/hub/invoices',invoiceSimulate:'/hub/invoices',
  recurring: '/hub/recurring-payments',
  recurringConsent: '/hub/recurring-payments/consent',
  bankMethods:'/hub/wallet/banks',startBank:'/hub/wallet/banks',bankScan:'/hub/wallet/banks',bankAuthorize:'/hub/wallet/banks',bankVerify:'/hub/wallet/banks',bankRevoke:'/hub/wallet/banks',bankSimulate:'/hub/wallet/banks',
  savedMethods:'/hub/invoices',savedPayment:'/hub/invoices',savedStatus:'/hub/invoices',
  wallet: '/hub/wallet',
  walletSetup: '/hub/wallet/setup',
  walletComplete: '/hub/wallet/complete',
  walletSimulate: '/hub/wallet/simulate',
  walletDefault: '/hub/wallet/change-default',
  walletRemove: '/hub/wallet/remove'
};
const fail = (status: number, message: string) =>
  NextResponse.json({ error: { message } }, { status, headers: { 'cache-control': 'no-store' } });
type Route = { params: Promise<{ action: string }> };
async function serve(req: NextRequest, route: Route) {
  const { action } = await route.params;
  if (!Object.hasOwn(upstream, action)) return fail(404, 'This action is unavailable.');
  if (
    [
      'invoiceFile','invoiceFiles',
      'authorizePayment','authorizeQuoteDeposit','depositOptions',
      'financing',
      'invoiceOptions',
      'overview', 'business',
      'document',
      'wallet','bankMethods','savedMethods',
      'recurring',
      'logo',
      'pdf','lienPdf','changeOrderPdf',
      'portrait',
      'quoteLogo',
      'quote',
      'quoteMedia'
    ].includes(action) !==
    (req.method === 'GET')
  )
    return fail(405, 'Unsupported request method.');
  if (
    req.method === 'POST' &&
    (req.headers.get('origin') !== req.nextUrl.protocol + '//' + req.headers.get('host') ||
      req.headers.get('sec-fetch-site') === 'cross-site' ||
      !req.headers.get('content-type')?.startsWith('application/json'))
  ) {
    return fail(403, 'This request must come from your Client Hub.');
  }
  const target = new URL(upstream[action], process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000');
  if (action === 'authorizePayment' || action === 'authorizeQuoteDeposit') {
    const id=req.nextUrl.searchParams.get('id')??'',attempt=req.nextUrl.searchParams.get('attempt')??'';
    if(![id,attempt].every(s=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s)))return fail(404,'Checkout unavailable.');
    target.pathname+='/'+id+'/hosted/'+attempt;
  }
  if(action==='invoiceFiles'||action==='invoiceFile'){
    const inv=req.nextUrl.searchParams.get('id')??'',file=req.nextUrl.searchParams.get('file')??'',valid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if(!valid.test(inv)||(action==='invoiceFile'&&!valid.test(file)))return fail(404,'Attachment unavailable.');
    target.pathname += '/'+inv+'/files'+(action==='invoiceFile'?'/'+file:'');
  }
  if (action === 'financing' || action === 'financingApply' || action === 'financingConfirm') {
    const id=req.nextUrl.searchParams.get('id') ?? '';
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return fail(404,'Financing application unavailable.');
    target.pathname += '/'+id+(action==='financingConfirm'?'/confirm':action==='financingApply'?'/application':'');
  }
  const bankActions:Record<string,string>={bankScan:'scan',bankAuthorize:'authorize',bankVerify:'verify',bankRevoke:'revoke',bankSimulate:'simulate'};
  if(Object.hasOwn(bankActions,action)){
    const key=req.nextUrl.searchParams.get('id')??'';
    if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(key))return fail(404,'Bank setup unavailable.');
    target.pathname+='/'+key+'/'+bankActions[action];
  }
  const invoiceActions:Record<string,string>={depositOptions:'deposit-options',depositCheckout:'deposit-checkout',depositRefresh:'deposit-refresh',depositSimulate:'deposit-simulate',savedMethods:'saved-methods',savedPayment:'checkout-saved',savedStatus:'saved-status',invoiceOptions:'payment-options',invoiceCheckout:'checkout',invoiceResume:'resume',invoiceRelease:'release',invoiceRefresh:'refresh',invoiceSimulate:'simulate'};
  if (action==='invoiceOptions' && req.nextUrl.searchParams.has('expectedRevision'))
    target.searchParams.set('expectedRevision',req.nextUrl.searchParams.get('expectedRevision')!);
  if(Object.hasOwn(invoiceActions,action)){
    const id=req.nextUrl.searchParams.get('id')??'';
    if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))return fail(404,'Invoice unavailable.');
    target.pathname+='/'+id+'/'+invoiceActions[action];
  }
  if (['quote', 'quoteSelection', 'quoteApprove', 'quoteChanges', 'quoteMedia'].includes(action)) {
    const quote = req.nextUrl.searchParams.get('id') ?? '';
    const validId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    if (!validId.test(quote)) return fail(404, 'Quote unavailable.');
    target.pathname += '/' + quote;
    if (action === 'quoteMedia') {
      const asset = req.nextUrl.searchParams.get('asset') ?? '';
      if (!validId.test(asset)) return fail(404, 'Quote file unavailable.');
      target.pathname += '/media/' + asset;
    } else if (action !== 'quote') {
      target.pathname +=
        '/' +
        (
          { quoteSelection: 'selection', quoteApprove: 'approve', quoteChanges: 'changes' } as Record<
            string,
            string
          >
        )[action];
    }
  }
  if (action==='changeOrderPdf' || action==='lienPdf') {
    const key=req.nextUrl.searchParams.get('id') ?? '';
    if (!/^[a-f0-9-]{36}$/i.test(key)) return fail(404,'Change order unavailable.');
    target.pathname+='/'+key+'/pdf';
  }
  if (action === 'document' || action === 'pdf') {
    const kind = req.nextUrl.searchParams.get('kind') ?? '',
      id = req.nextUrl.searchParams.get('id') ?? '';
    if (!['quote', 'invoice', 'receipt'].includes(kind) || !/^[0-9a-f-]{36}$/i.test(id))
      return fail(404, 'Document unavailable.');
    target.pathname += '/' + kind + '/' + id + (action === 'pdf' ? '/pdf' : '');
  }
  if (action === 'quoteLogo') {
    const id = req.nextUrl.searchParams.get('id') ?? '';
    if (!/^[0-9a-f-]{36}$/i.test(id)) return fail(404, 'Document logo unavailable.');
    target.pathname += '/' + id + '/logo';
  }
  if (action === 'portrait') {
    const appointment = req.nextUrl.searchParams.get('appointment') ?? '',
      asset = req.nextUrl.searchParams.get('asset') ?? '';
    if (![appointment, asset].every((v) => /^[0-9a-f-]{36}$/i.test(v)))
      return fail(404, 'Team photo unavailable.');
    target.pathname += '/' + appointment + '/photos/' + asset;
  }
  if (action === 'overview') {
    target.searchParams.set('upcomingOffset', req.nextUrl.searchParams.get('upcomingOffset') ?? '0');
    target.searchParams.set('pastOffset', req.nextUrl.searchParams.get('pastOffset') ?? '0');
  }
  let token = req.cookies.get(cookieName)?.value;
  if (action === 'overview' && !token) {
    const out = NextResponse.json(
      { error: { code: 'UNAUTHORIZED', message: 'Open a current Client Hub sign-in link.' } },
      { status: 401, headers: { 'cache-control': 'private, no-store' } }
    );
    if (req.cookies.has('fsm_hub_present')) out.cookies.delete('fsm_hub_present');
    return out;
  }
  let body: string | ReadableStream | null = null;
  if (action === 'preview') {
    const data = await req.json().catch(() => null);
    token = typeof data?.token === 'string' ? data.token : undefined;
    if (!token || token.length > 512) return fail(400, 'Invalid preview session.');
  } else if (req.method === 'POST') {
    const max = action === 'submit' ? 140000000 : (action === 'quoteApprove' || action==='answerChangeOrder') ? 650000 : action==='bankScan'?6_700_000:65536;
    if (Number(req.headers.get('content-length') ?? 0) > max) return fail(413, 'The request is too large.');
    let seen = 0;
    body =
      req.body?.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, control) {
            seen += chunk.byteLength;
            if (seen > max) control.error(new Error('Body limit exceeded'));
            else control.enqueue(chunk);
          }
        })
      ) ?? null;
  }
  const headers = new Headers({ accept: 'application/json' });
  for (const [name, value] of Object.entries(
    signedIngressHeaders(req.headers, action === 'preview' ? 'GET' : req.method, target.pathname)
  ))
    headers.set(name, value);
  if(action==='quoteApprove' && req.headers.get('user-agent')) headers.set('user-agent',req.headers.get('user-agent')!.slice(0,512));
  if(action==='bankAuthorize' && req.headers.get('user-agent')) headers.set('user-agent',req.headers.get('user-agent')!.slice(0,500));
  if (action === 'exchange') headers.set('x-hub-portal-exchange','1');
  let binding = req.cookies.get('fsm_hub_browser')?.value;
  if (action === 'invite' || action === 'reverify') binding = binding && /^[a-f0-9]{64}$/.test(binding) ? binding : randomBytes(32).toString('hex');
  if (binding && ['invite','reverify','exchange'].includes(action)) headers.set('x-hub-browser', binding);
  if (body) headers.set('content-type', 'application/json');
  if (token) headers.set('authorization', 'Bearer ' + token);
  const options: RequestInit & { duplex?: 'half' } = {
    method: action === 'preview' ? 'GET' : req.method,
    headers,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(60000)
  };
  if (body) {
    options.body = body;
    options.duplex = 'half';
  }
  let result: Response;
  try {
    result = await fetch(target, options);
  } catch {
    return fail(503, 'The Client Hub is temporarily unavailable.');
  }
  if(result.ok&&(action==='authorizePayment'||action==='authorizeQuoteDeposit')){
    const data=await result.json() as {token:string;formAction:string};
    if(!['https://accept.authorize.net/payment/payment','https://test.authorize.net/payment/payment'].includes(data.formAction)||typeof data.token!=='string')return fail(502,'Hosted checkout unavailable.');
    const escaped=data.token.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    return new Response('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Secure invoice payment</title><main><h1>Secure invoice payment</h1><form method="post" action="'+data.formAction+'"><input type="hidden" name="token" value="'+escaped+'"><button type="submit">Continue to Authorize.net</button></form></main></html>',{headers:{'content-type':'text/html;charset=utf-8','cache-control':'private, no-store','content-security-policy':"default-src 'none'; form-action "+new URL(data.formAction).origin+"; frame-ancestors 'none'; base-uri 'none'",'referrer-policy':'no-referrer','x-content-type-options':'nosniff'}});
  }
  if (result.ok && action === 'quoteMedia') {
    const headers = new Headers({
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'content-type': result.headers.get('content-type') ?? 'application/octet-stream',
      'content-disposition': result.headers.get('content-disposition') ?? 'attachment'
    });
    return new NextResponse(result.body, { headers });
  }
  if (
    result.ok &&
    (action === 'logo' || action === 'lienPdf' || action === 'changeOrderPdf' || action === 'pdf' || action === 'portrait' || action === 'quoteLogo')
  ) {
    const headers = new Headers({
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-type': ['pdf','lienPdf','changeOrderPdf'].includes(action) ? 'application/pdf' : 'image/png'
    });
    if (action === 'pdf')
      headers.set('content-disposition', result.headers.get('content-disposition') ?? 'inline');
    return new NextResponse(result.body, { headers });
  }
  if(action==='invoiceFile'&&result.ok){
    const headers=new Headers({'cache-control':'private,no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; sandbox"});
    for(const key of ['content-type','content-disposition','content-length']){const value=result.headers.get(key);if(value)headers.set(key,value);}
    return new NextResponse(result.body,{headers});
  }
  const payload = result.status === 204 ? null : await result.json().catch(() => null);
  if (action === 'preview' && result.ok && !payload?.preview)
    return fail(403, 'A read-only preview session is required.');
  const setSession = result.ok && ((action === 'exchange' && !payload?.confirmationRequired) || action === 'preview');
  const exposed = setSession ? { verified: true } : payload;
  const out =
    result.status === 204
      ? new NextResponse(null, { status: 204 })
      : NextResponse.json(exposed, { status: result.status });
  out.headers.set('cache-control', 'no-store');
  if (result.ok && binding && (action === 'invite' || action === 'reverify'))
    out.cookies.set('fsm_hub_browser', binding, {httpOnly:true,sameSite:'lax',secure:process.env.NODE_ENV==='production',path:'/api/hub',maxAge:86400});
  if (setSession) {
    const session = action === 'preview' ? token : payload?.sessionToken;
    if (typeof session !== 'string') return fail(502, 'Unable to establish a client session.');
    out.cookies.set(cookieName, session, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/api/hub',
      maxAge: action === 'preview' ? 900 : 60 * 60 * 24 * 28
    });
  }
  if (setSession || (action === 'overview' && result.ok && !req.cookies.has('fsm_hub_present'))) {
    out.cookies.set('fsm_hub_present', '1', {
      httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict',
      path: '/', maxAge: action === 'preview' ? 900 : 60 * 60 * 24 * 28
    });
  }
  if (action === 'logout') {
    out.cookies.set(cookieName, '', { path: '/api/hub', maxAge: 0 });
    out.cookies.delete('fsm_hub_present');
  }
  return out;
}
export const GET = serve;
export const POST = serve;
