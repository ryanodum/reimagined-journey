/** Node-only. The edge must replace x-fsm-client-ip and isolate the BFF from direct callers. */
import { createHmac,randomBytes,timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
const ipHeader='x-fsm-client-ip';
const proofHeader='x-fsm-source-proof';
interface HeadersReader {get:(name:string)=>string|null}
function proof(key:string,ip:string,time:string,nonce:string,method:string,path:string) {
  return createHmac('sha256',key).update([ip,time,nonce,method.toUpperCase(),path].join('\n')).digest('hex');
}
export function signedIngressHeaders(headers:HeadersReader,method:string,path:string):Record<string,string> {
  const key=process.env.FSM_INGRESS_HMAC_KEY;
  const ip=headers.get(ipHeader);
  if(process.env.FSM_TRUST_INGRESS_CLIENT_HEADER!=='true'||!key||key.length<32||!ip||!isIP(ip))return {};
  const time=String(Date.now());
  const nonce=randomBytes(12).toString('hex');
  return {[ipHeader]:ip,[proofHeader]:[time,nonce,proof(key,ip,time,nonce,method,path)].join('.')};
}
export function requireProductionIngress(env: NodeJS.ProcessEnv) {
  if (env.NODE_ENV === 'production' && (env.FSM_TRUST_INGRESS_CLIENT_HEADER !== 'true' || (env.FSM_INGRESS_HMAC_KEY?.length ?? 0) < 32))
    throw new Error('Production ingress requires FSM_TRUST_INGRESS_CLIENT_HEADER=true and a signing key of at least 32 characters.');
}
function normalized(ip:string){return ip.startsWith('::ffff:')&&isIP(ip.slice(7))===4?ip.slice(7):ip;}
export function verifiedIngressSource(headers:Record<string,string|string[]|undefined>,peer:string,method:string,path:string):string {
  const key=process.env.FSM_INGRESS_HMAC_KEY;
  const trusted=(process.env.FSM_TRUSTED_BFF_IPS??'127.0.0.1,::1').split(',').map(i=>normalized(i.trim()));
  if(!key||key.length<32||!trusted.includes(normalized(peer)))return peer;
  const ip=headers[ipHeader],value=headers[proofHeader];
  if(typeof ip!=='string'||!isIP(ip)||typeof value!=='string')return peer;
  const parts=/^(\d{13})\.([a-f0-9]{24})\.([a-f0-9]{64})$/.exec(value);
  if(!parts||Math.abs(Number(parts[1])-Date.now())>30_000)return peer;
  const expected=proof(key,ip,parts[1],parts[2],method,path);
  return timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(parts[3],'hex'))?normalized(ip):peer;
}
