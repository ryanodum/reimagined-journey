import { Readable,Transform } from 'node:stream';
import type { FastifyReply,FastifyRequest } from 'fastify';

export class UploadCapacityError extends Error {}
/** Reserve memory only for requests whose declared or observed payload exceeds the threshold. */
export function streamedUploadLimit(threshold=8_000_000,maxLarge=1) {
  const large=new Set<FastifyRequest>();
  return (req:FastifyRequest,reply:FastifyReply,payload:Readable,done:(error:Error|null,output?:Readable)=>void)=>{
    const reserve=()=>{
      if(large.has(req))return;
      if(large.size>=maxLarge)throw new UploadCapacityError('A large upload is already in progress.');
      large.add(req);
      const release=()=>large.delete(req);
      reply.raw.once('close',release);
      reply.raw.once('finish',release);
    };
    const rawLength=req.headers['content-length'];
    if(rawLength!==undefined) {
      try{if(Number(rawLength)>threshold)reserve();}catch(error){done(error as Error);return;}
      done(null,payload);return;
    }
    let size=0;
    const stream=new Transform({
      transform(chunk,encoding,callback){
        size+=Buffer.isBuffer(chunk)?chunk.length:Buffer.byteLength(chunk,encoding);
        try { if(size>threshold)reserve();callback(null,chunk); }
        catch(error){callback(error as Error);}
      }
    });
    Object.defineProperty(stream,'receivedEncodedLength',{get:()=>size});
    payload.on('error',err=>stream.destroy(err));
    done(null,stream);
    payload.pipe(stream);
  };
}
