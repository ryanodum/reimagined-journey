export function formApi(token: string) {
  const origin = new URL(process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000');
  if (!['http:', 'https:'].includes(origin.protocol)) throw new Error('Invalid FSM_API_ORIGIN');
  return new URL('/public/forms/' + encodeURIComponent(token), origin).href;
}
export function showcaseApi(tenant:string,slug:string,photo?:string){
  const ids=photo?[tenant,slug,photo]:[tenant,slug];
  if(!ids.every(x=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x)))throw new Error('Invalid showcase URL.');
  const origin=new URL(process.env.FSM_API_ORIGIN??'http://127.0.0.1:4000');if(!['http:','https:'].includes(origin.protocol))throw new Error('Invalid FSM_API_ORIGIN');
  return new URL('/v1/public/showcases/'+ids.join('/'),origin).href;
}
