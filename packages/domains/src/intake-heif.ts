import {isMainThread,parentPort,Worker,workerData} from 'node:worker_threads';
import {createRequire} from 'node:module';

interface HeifFrame {width:number;height:number;decode():Promise<unknown>}
interface Frames extends Array<HeifFrame> {dispose():void}

if(!isMainThread && workerData?.kind==='decode-booking-photo') {
  try {
    const decode=createRequire(import.meta.url)('heic-decode') as {all(options:{buffer:Uint8Array}):Promise<Frames>};
    const frames=await decode.all({buffer:workerData.bytes});
    try{
      const pixels=frames.reduce((sum,f)=>sum+f.width*f.height,0);
      if(frames.length===0 || frames.length>32 || pixels<=0 || pixels>64000000) throw new Error('Invalid HEIF dimensions.');
      for(const frame of frames)await frame.decode();
      parentPort!.postMessage(true);
    }finally{frames.dispose();}
  }catch{parentPort!.postMessage(false);}
}

/** The standard Linux Sharp binary lacks an HEVC decoder. Keep large WASM work off the API event loop. */
export async function validateHeif(bytes:Buffer):Promise<void>{
  const worker=new Worker(new URL('./intake-heif.ts',import.meta.url),{
    workerData:{kind:'decode-booking-photo',bytes},resourceLimits:{maxOldGenerationSizeMb:256}
  });
  let timeout:ReturnType<typeof setTimeout>|undefined;
  try{
    await new Promise<void>((resolve,reject)=>{
      timeout=setTimeout(()=>reject(new Error('HEIF processing timed out')),15000);
      worker.once('message',ok=>ok===true?resolve():reject(new Error('Invalid HEIF data')));
      worker.once('error',reject);
      worker.once('exit',()=>reject(new Error('HEIF decoder exited before producing a result')));
    });
  }finally{
    clearTimeout(timeout);
    await worker.terminate();
  }
}
