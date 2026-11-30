import assert from 'node:assert/strict';
import {it} from 'node:test';
import {request} from 'node:http';
import Fastify from '../../services/api/node_modules/fastify/fastify.js';
import {signedIngressHeaders,verifiedIngressSource} from '../../packages/contracts/src/ingress.ts';
import {streamedUploadLimit,UploadCapacityError} from '../../services/api/src/upload-limit.ts';

it('authenticates a forwarded source only on the signed route from a trusted BFF',()=>{
  process.env.FSM_INGRESS_HMAC_KEY='x'.repeat(40);
  process.env.FSM_TRUST_INGRESS_CLIENT_HEADER='true';
  try{
    const ip='198.51.100.12',route='/hub/access/request',headers=signedIngressHeaders(new Headers({'x-fsm-client-ip':ip}),'POST',route);
    assert.equal(verifiedIngressSource(headers,'127.0.0.1','POST',route),ip);
    assert.equal(verifiedIngressSource(headers,'198.51.100.99','POST',route),'198.51.100.99');
    for(const [h,method,path] of [[{...headers,'x-fsm-client-ip':'192.0.2.1'},'POST',route],[headers,'GET',route],[headers,'POST','/public/forms/x']] as const) {
      assert.equal(verifiedIngressSource(h,'127.0.0.1',method,path),'127.0.0.1');
    }
  }finally{delete process.env.FSM_INGRESS_HMAC_KEY;delete process.env.FSM_TRUST_INGRESS_CLIENT_HEADER;}
});

it('admits simultaneous small chunked uploads and limits a second large stream until the first completes',async()=>{
  const api=Fastify({forceCloseConnections:true});
  api.setErrorHandler((err,_req,reply)=>reply.code(err instanceof UploadCapacityError?429:500).send());
  api.post('/upload',{preParsing:streamedUploadLimit(32,1)},async()=>({saved:true}));
  const origin=await api.listen({host:'127.0.0.1',port:0});
  function upload(){
    let done!:(code:number)=>void;
    const result=new Promise<number>(resolve=>{done=resolve;});
    const req=request(origin+'/upload',{method:'POST',headers:{'content-type':'application/json','transfer-encoding':'chunked'}},res=>{
      res.resume();res.on('end',()=>done(res.statusCode!));
    });
    return {req,result};
  }
  try{
    const a=upload(),b=upload();a.req.write('{"x":');b.req.write('{"x":');a.req.end('1}');b.req.end('1}');
    assert.deepEqual(await Promise.all([a.result,b.result]),[200,200]);
    const large=upload();large.req.write('{"v":"'+'a'.repeat(40));
    // Observe the first stream on the server before opening its competitor.
    await new Promise<void>((resolve,reject)=>{
      const check=request(origin+'/upload',{method:'POST',headers:{'content-type':'application/json'}},r=>{
        r.resume();r.once('end',()=>r.statusCode===200?resolve():reject(Error('Small probe failed')));
      });check.end('{}');
    });
    const delayed=upload();delayed.req.end('{"v":"'+'b'.repeat(40)+'"}');
    assert.equal(await delayed.result,429);large.req.end('"}');assert.equal(await large.result,200);
    const after=upload();after.req.end('{"v":"'+'c'.repeat(40)+'"}');assert.equal(await after.result,200);
  }finally{api.server.closeAllConnections();await api.close();}
});
