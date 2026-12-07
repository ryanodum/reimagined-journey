import { createHash,randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import sharp from 'sharp';

export type QuoteMediaKind='line'|'gallery'|'intro'|'attachment';
export interface QuoteAsset { assetId:string; byteCount:number; mimeType:string; name:string }
export const quoteMediaLimits:Record<QuoteMediaKind,number>={line:100000000,gallery:25000000,intro:25000000,attachment:100000000};
export class MediaError extends Error{
  readonly status:number;
  constructor(status:number,message:string){super(message);this.status=status;}
}
export async function assertQuoteAsset(db:PoolClient,tenant:string,quote:string,asset:string,kind:QuoteMediaKind):Promise<QuoteAsset>{
  const found=await db.query<QuoteAsset>(`SELECT m.id AS "assetId",m.byte_length::integer AS "byteCount",m.mime_type AS "mimeType",m.display_name AS name
    FROM quote_asset_links l JOIN media_assets m ON (m.tenant_id,m.id)=(l.tenant_id,l.asset_id)
    WHERE l.tenant_id=$1 AND l.quote_id=$2 AND l.asset_id=$3 AND l.kind=$4 AND m.scan_state='ready'`,[tenant,quote,asset,kind]);
  if(!found.rows[0])throw new MediaError(422,'Choose a file available to this quote.');
  return found.rows[0];
}

export async function inspectQuoteUpload(path:string,type:string,kind:QuoteMediaKind){
  const size=(await stat(path)).size;
  if(!size||size>quoteMediaLimits[kind])throw new MediaError(413,'The file exceeds the limit or is empty.');
  if(kind==='attachment'&&type==='application/pdf'){
    const file=await open(path,'r');
    try{
      const start=Buffer.alloc(8),end=Buffer.alloc(Math.min(size,1024));
      await file.read(start,0,start.length,0);
      await file.read(end,0,end.length,size-end.length);
      if(!/^%PDF-\d\.\d/.test(start.toString('ascii'))||!end.includes('%%EOF'))throw new MediaError(422,'Choose a valid PDF attachment.');
    }finally{await file.close();}
    return {preview:null,previewMime:null,size};
  }
  try{
    const image=sharp(path,{limitInputPixels:80_000_000,failOn:'warning'});
    const meta=await image.metadata();
    if(!['jpeg','png','webp'].includes(meta.format)||type!=='image/'+meta.format||(meta.pages??1)!==1)throw new Error();
    const resized=image.autoOrient().resize({width:2400,height:2400,fit:'inside',withoutEnlargement:true});
    const preview=meta.hasAlpha?await resized.png().toBuffer():await resized.jpeg({quality:88}).toBuffer();
    return {preview,previewMime:meta.hasAlpha?'image/png':'image/jpeg',size};
  }catch{throw new MediaError(422,'Choose a valid JPEG, PNG or WebP image.');}
}

export async function storeQuoteAsset(db:PoolClient,input:{tenant:string;quote:string;member:string;command:string;name:string;
  type:string;kind:QuoteMediaKind;path:string;hash:Buffer;inspection:Awaited<ReturnType<typeof inspectQuoteUpload>>}):Promise<QuoteAsset>{
  const {tenant,quote,member,command,name,type,kind,path,hash,inspection}=input;
  const prior=(await db.query<{quote_id:string;member_id:string;asset_id:string;kind:string;sha256:Buffer;display_name:string;mime_type:string}>(`
    SELECT l.*,m.sha256,m.display_name,m.mime_type FROM quote_asset_links l JOIN media_assets m
    ON (m.tenant_id,m.id)=(l.tenant_id,l.asset_id) WHERE l.tenant_id=$1 AND l.command_id=$2`,[tenant,command])).rows[0];
  if(prior){
    if(prior.quote_id!==quote||prior.member_id!==member||prior.kind!==kind||!prior.sha256.equals(hash)||prior.display_name!==name||prior.mime_type!==type)
      throw new MediaError(409,'The upload key was already used for a different file.');
    return assertQuoteAsset(db,tenant,quote,prior.asset_id,kind);
  }
  const asset=randomUUID();
  await db.query(`INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'ready')`,[tenant,asset,member,'quote/'+asset,inspection.size,type,name,hash]);
  await db.query('INSERT INTO quote_asset_content(tenant_id,id,preview,preview_mime) VALUES($1,$2,$3,$4)',[tenant,asset,inspection.preview,inspection.previewMime]);
  let part=0;
  for await(const chunk of createReadStream(path,{highWaterMark:1048576})){
    await db.query('INSERT INTO quote_asset_parts(tenant_id,asset_id,part,content) VALUES($1,$2,$3,$4)',[tenant,asset,part++,chunk]);
  }
  await db.query('INSERT INTO quote_asset_links(tenant_id,quote_id,asset_id,kind,member_id,command_id) VALUES($1,$2,$3,$4,$5,$6)',
    [tenant,quote,asset,kind,member,command]);
  return {assetId:asset,byteCount:inspection.size,mimeType:type,name};
}

// Delivery callers separately authorize the chosen revision and its visible asset IDs.
export async function readQuoteAsset(db:PoolClient,tenant:string,quote:string,asset:string){
  const data=(await db.query<{bytes:Buffer|null;mimeType:string;name:string}>(`SELECT c.preview AS bytes,
    coalesce(c.preview_mime,m.mime_type) AS "mimeType",m.display_name AS name FROM quote_asset_content c
    JOIN media_assets m USING(tenant_id,id) WHERE c.tenant_id=$1 AND c.id=$2 AND m.scan_state='ready'
    AND EXISTS(SELECT FROM quote_asset_links l WHERE l.tenant_id=c.tenant_id AND l.asset_id=c.id AND l.quote_id=$3)`,[tenant,asset,quote])).rows[0];
  if(!data)return null;
  if(data.bytes)return {...data,bytes:data.bytes};
  const result=await db.query<{bytes:Buffer}>("SELECT string_agg(content,''::bytea ORDER BY part) AS bytes FROM quote_asset_parts WHERE tenant_id=$1 AND asset_id=$2",[tenant,asset]);
  return {...data,bytes:result.rows[0].bytes};
}

// Called only from the authorized template-application command.
export async function reuseQuoteAsset(db:PoolClient,tenant:string,fromQuote:string,toQuote:string,asset:string,kind:QuoteMediaKind) {
  const existing=await assertQuoteAsset(db,tenant,fromQuote,asset,kind);
  await db.query(`INSERT INTO quote_asset_links(tenant_id,quote_id,asset_id,kind,member_id,command_id)
    SELECT tenant_id,$3,asset_id,kind,member_id,gen_random_uuid() FROM quote_asset_links
    WHERE tenant_id=$1 AND quote_id=$2 AND asset_id=$4 AND kind=$5
    ON CONFLICT(tenant_id,quote_id,asset_id,kind) DO NOTHING`,[tenant,fromQuote,toQuote,asset,kind]);
  return existing;
}
export async function reuseCatalogQuoteAsset(db:PoolClient,tenant:string,quote:string,catalogItem:string,member:string) {
  const item=(await db.query<{image_asset_id:string|null}>(`SELECT image_asset_id FROM catalog_items
    WHERE tenant_id=$1 AND id=$2 AND archived_at IS NULL`,[tenant,catalogItem])).rows[0];
  if(!item?.image_asset_id)return null;
  await db.query(`INSERT INTO quote_asset_links(tenant_id,quote_id,asset_id,kind,member_id,command_id)
    SELECT c.tenant_id,$2,c.id,'line',$4,gen_random_uuid() FROM quote_asset_content c JOIN media_assets m USING(tenant_id,id)
    WHERE c.tenant_id=$1 AND c.id=$3 AND c.preview IS NOT NULL AND m.scan_state='ready' AND m.byte_length<=100000000
    ON CONFLICT(tenant_id,quote_id,asset_id,kind) DO NOTHING`,[tenant,quote,item.image_asset_id,member]);
  return assertQuoteAsset(db,tenant,quote,item.image_asset_id,'line');
}

export async function storeCatalogPhoto(db:PoolClient,tenant:string,member:string,bytes:Buffer) {
  let photo:Buffer;
  try {
    const input=sharp(bytes,{limitInputPixels:24000000,failOn:'warning'});
    const meta=await input.metadata();
    if (!['jpeg','png','webp'].includes(meta.format) || (meta.pages ?? 1)!==1) throw new Error();
    photo=await input.autoOrient().resize({width:900,height:900,fit:'inside',withoutEnlargement:true}).flatten({background:'#fff'}).jpeg({quality:85}).toBuffer();
  } catch { throw new MediaError(422,'Choose a valid JPEG, PNG or WebP photo.'); }
  const id=randomUUID();
  await db.query(`INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state)
    VALUES($1,$2,$3,$4,$5,'image/jpeg','Pricebook photo.jpg',$6,'ready')`,
    [tenant,id,member,'catalog/'+id,photo.length,createHash('sha256').update(photo).digest()]);
  await db.query("INSERT INTO quote_asset_content(tenant_id,id,preview,preview_mime) VALUES($1,$2,$3,'image/jpeg')",[tenant,id,photo]);
  await db.query('INSERT INTO quote_asset_parts(tenant_id,asset_id,part,content) VALUES($1,$2,0,$3)',[tenant,id,photo]);
  return {assetId:id};
}
