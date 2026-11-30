import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import sharp from 'sharp';
import type { PoolClient } from 'pg';
import type { IdentityPrincipal } from './identity.ts';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { financialCommand, id, bad, lost, conflict } from './financial-ledger.ts';
import { financialInvoiceTarget, financialPermission } from './financial-staff.ts';
import { clientFileDetails, invoicePickerOrigin, libraryChunk } from './media-library.ts';
import { WorkError } from './workforce-access.ts';
import { CrmError } from './crm.ts';
import { renderFinancialInvoicePdf } from './financial-batches.ts';
export interface InvoiceActor {
  actor: IdentityPrincipal;
  policy: TrustedPolicyContext;
}
type Source = { name: string; mimeType: string; size: number; sha: Buffer; stream: AsyncIterable<Buffer> };
export const SIGN_INVOICE_CONSENT = 'I acknowledge this invoice and consent to signing it electronically.';
export const INVOICE_SIGNATURE_CONSENT_ES =
  'Reconozco esta factura y doy mi consentimiento para firmarla electrónicamente.';
export async function contentPermission(db: PoolClient, c: InvoiceActor, k: string, feature: string) {
  const target = await financialInvoiceTarget(db, c, id(k)),
    read = financialPermission(c, 'FIN-037', target, false);
  const policy = {
    ...c.policy,
    evidence: {
      ...c.policy.evidence,
      requiredChecks: [{ kind: 'parent_media' as const, featureId: read.featureId, targetId: read.targetId }],
      nestedChecks: [{ kind: 'parent_media' as const, decision: read }],
    },
  };
  return financialPermission({ ...c, policy }, feature, target, feature !== 'OPS-SUP11');
}
function filename(raw: string) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > 255 || /[\x00-\x1f/\\]/.test(name)) return bad('Choose a safe filename.');
  return name;
}
async function invoiceRow(db: PoolClient, t: string, key: string, lock = false) {
  const row = (
    await db.query(
      'SELECT id,number,state,revision,client_id,property_id FROM invoices WHERE tenant_id=$1 AND id=$2' +
        (lock ? ' FOR UPDATE' : ''),
      [t, id(key)]
    )
  ).rows[0];
  if (!row || ['void', 'reverted'].includes(row.state)) return lost('Invoice unavailable.');
  return row;
}
async function saveContent(db: PoolClient, c: InvoiceActor, k: string, source: Source) {
  const t = c.actor.tenantId,
    key = randomUUID(),
    name = filename(source.name);
  if (!Number.isInteger(source.size) || source.size < 1 || source.size > 500000000 || source.sha.length !== 32)
    return bad('Invalid file size or checksum.');
  await db.query(
    "INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'ready')",
    [t, key, c.actor.memberId, 'invoice/' + key, source.size, source.mimeType, name, source.sha]
  );
  await db.query(
    "INSERT INTO field_asset_uploads(tenant_id,id,author_id,parent_kind,parent_id,purpose) VALUES($1,$2,$3,'invoice',$4,'note')",
    [t, key, c.actor.memberId, k]
  );
  let index = 0,
    bytes = 0;
  const digest = createHash('sha256');
  for await (const part of source.stream) {
    for (let at = 0; at < part.length; at += 1048576) {
      const chunk = part.subarray(at, at + 1048576);
      bytes += chunk.length;
      digest.update(chunk);
      await db.query(
        'INSERT INTO field_asset_chunks(tenant_id,asset_id,position,content) VALUES($1,$2,$3,$4)',
        [t, key, index++, chunk]
      );
    }
  }
  if (bytes !== source.size || !digest.digest().equals(source.sha))
    return conflict('The attachment bytes changed during publication.');
  return key;
}
async function publication(
  db: PoolClient,
  c: InvoiceActor,
  i: { commandId: string; invoiceId: string; caption?: string; assetId?: string; originKey?: string },
  source: Source
) {
  const t = c.actor.tenantId;
  await contentPermission(db, c, i.invoiceId, 'OPS-SUP10');
  const caption = i.caption?.trim() || source.name;
  if (caption.length > 256) return bad('Attachment labels must fit in 256 characters.');
  const command = { ...i, name: source.name, mimeType: source.mimeType, checksum: source.sha.toString('hex') };
  return financialCommand(db, c, 'invoice.publishAttachment', command, async () => {
    const inv = await invoiceRow(db, t, i.invoiceId, true),
      asset = await saveContent(db, c, inv.id, source);
    const media = (
      await db.query(
        `INSERT INTO invoice_media(tenant_id,invoice_id,asset_id,display_order,caption,purpose,consented_at)
   SELECT $1,$2,$3,coalesce(max(display_order)+1,0),$4,'published_attachment',now() FROM invoice_media WHERE tenant_id=$1 AND invoice_id=$2 AND purpose='published_attachment' RETURNING id`,
        [t, inv.id, asset, caption]
      )
    ).rows[0];
    const row = (
      await db.query(
        'INSERT INTO invoice_publications(tenant_id,invoice_id,media_id,asset_id,published_by,filename,mime_type,byte_length,digest,original_asset_id,original_origin_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id',
        [
          t,
          inv.id,
          media.id,
          asset,
          c.actor.memberId,
          source.name,
          source.mimeType,
          source.size,
          source.sha,
          i.assetId ?? null,
          i.originKey ?? null,
        ]
      )
    ).rows[0];
    return {
      id: row.id,
      invoiceId: inv.id,
      filename: source.name,
      caption,
      mimeType: source.mimeType,
      byteCount: source.size,
    };
  });
}
export async function publishInvoiceUpload(
  db: PoolClient,
  c: InvoiceActor,
  i: { commandId: string; invoiceId: string; name: string; mimeType: string; caption?: string },
  path: string,
  sha: Buffer
) {
  await contentPermission(db, c, i.invoiceId, 'OPS-SUP10');
  const size = (await stat(path)).size;
  if (size < 1 || size > 500000000) return bad('Maximum attachment size is 500 MB.');
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(i.mimeType) || i.mimeType.length > 100)
    return bad('Invalid attachment type.');
  if (i.mimeType.startsWith('image/')) {
    const types: Record<string, string[]> = {
      'image/jpeg': ['jpeg'],
      'image/png': ['png'],
      'image/webp': ['webp'],
      'image/heic': ['heif'],
      'image/heif': ['heif'],
      'image/gif': ['gif'],
    };
    if (!types[i.mimeType]) return bad('Choose a supported image format.');
    try {
      const picture = sharp(path, { limitInputPixels: 64000000, failOn: 'warning' }),
        meta = await picture.metadata();
      if (!meta.format || !types[i.mimeType].includes(meta.format))
        return bad('Image does not match its type.');
      await picture.resize({ width: 128, height: 128, fit: 'inside' }).png().toBuffer();
    } catch {
      return bad('Image could not be decoded.');
    }
  } else if (i.mimeType === 'application/pdf') {
    const f = await open(path, 'r');
    try {
      const h = Buffer.alloc(8),
        end = Buffer.alloc(Math.min(size, 1024));
      await f.read(h, 0, 8, 0);
      await f.read(end, 0, end.length, size - end.length);
      if (!h.toString('ascii').startsWith('%PDF-') || !end.includes('%%EOF')) return bad('Invalid PDF file.');
    } finally {
      await f.close();
    }
  }
  return publication(db, c, i, {
    name: filename(i.name),
    size,
    mimeType: i.mimeType,
    sha,
    stream: createReadStream(path),
  });
}
async function relatedPublishedFiles(db:PoolClient,c:InvoiceActor,destination:string,publicationId?:string){
 const t=c.actor.tenantId;
 const candidates=(await db.query(`SELECT DISTINCT p.id,p.asset_id,p.invoice_id,p.filename,p.mime_type,p.byte_length::int AS size,p.digest
 FROM invoice_sources a JOIN invoice_sources b ON(b.tenant_id,b.job_id)=(a.tenant_id,a.job_id)
 JOIN invoices original ON(original.tenant_id,original.id)=(b.tenant_id,b.invoice_id)
 JOIN invoices target ON(target.tenant_id,target.id)=(a.tenant_id,a.invoice_id)
 JOIN invoice_publications p ON(p.tenant_id,p.invoice_id)=(original.tenant_id,original.id)
 WHERE a.tenant_id=$1 AND a.invoice_id=$2 AND original.id<>target.id AND original.state NOT IN('void','reverted')
 AND original.client_id=target.client_id AND (original.property_id IS NULL OR target.property_id IS NULL OR original.property_id=target.property_id)
 AND ($3::uuid IS NULL OR p.id=$3) ORDER BY p.filename,p.id`,[t,destination,publicationId??null])).rows;
 const allowed=[];for(const file of candidates){try{financialPermission(c,'FIN-037',await financialInvoiceTarget(db,c,file.invoice_id),false);allowed.push(file);}catch(e){if(!(e instanceof WorkError))throw e;}}
 return allowed;
}
export async function publishLibraryInvoiceFile(
  db: PoolClient,
  c: InvoiceActor,
  i: { commandId: string; invoiceId: string; assetId: string; originKey: string; caption?: string }
) {
  await contentPermission(db, c, i.invoiceId, 'OPS-SUP10');
  const t = c.actor.tenantId,
    inv = await invoiceRow(db, t, i.invoiceId);
  if(i.originKey.startsWith('invoice:')){
    await contentPermission(db,c,i.invoiceId,'OPS-SUP11');
    const row=(await relatedPublishedFiles(db,c,inv.id,id(i.originKey.slice(8))))[0];
    if(!row||row.asset_id!==id(i.assetId))return lost('Related invoice attachment unavailable.');
    async function* approvedBytes(){for(let part=0;;part++){const item=(await db.query('SELECT content FROM field_asset_chunks WHERE tenant_id=$1 AND asset_id=$2 AND position=$3',[t,row.asset_id,part])).rows[0];if(!item)break;yield item.content as Buffer;}}
    return publication(db,c,i,{name:row.filename,mimeType:row.mime_type,size:row.size,sha:row.digest,stream:approvedBytes()});
  }
  const row = await invoicePickerOrigin(db,c,i.assetId,i.originKey);
  if (
    row.clientId !== inv.client_id ||
    (row.propertyId && inv.property_id && inv.property_id !== row.propertyId)
  )
    return lost('Choose a file from this invoice’s customer and property.');
  const expected = (await db.query('SELECT sha256 FROM media_assets WHERE tenant_id=$1 AND id=$2', [t, row.id]))
    .rows[0];
  async function* content() {
    for (let n = 0; ; n++) {
      const part = await libraryChunk(db, t, row, n);
      if (!part) break;
      yield part;
    }
  }
  return publication(db, c, i, {
    name: row.name,
    mimeType: row.mimeType,
    size: row.byteCount,
    sha: expected.sha256,
    stream: content(),
  });
}
export async function invoiceFileChoices(
  db: PoolClient,
  c: InvoiceActor,
  input: { invoiceId: string; after?: string | null; search?: string | null; kind?: string | null }
) {
  await contentPermission(db, c, input.invoiceId, 'OPS-SUP10');
  const invoice = await invoiceRow(db, c.actor.tenantId, input.invoiceId);
  const needle = (input.search ?? '').trim(),
    kind = input.kind ?? 'all';
  if (needle.length > 128 || !['all', 'image', 'document'].includes(kind))
    return bad('Choose a valid file search.');
  let cursor = ['', '00000000-0000-0000-0000-000000000000'];
  if (input.after) {
    try {
      if (input.after.length > 700) throw Error();
      const value: unknown = JSON.parse(Buffer.from(input.after, 'base64url').toString());
      if (
        !Array.isArray(value) ||
        value.length !== 2 ||
        typeof value[0] !== 'string' ||
        value[0].length > 160 ||
        typeof value[1] !== 'string'
      )
        throw Error();
      cursor = [value[0], id(value[1])];
    } catch {
      return bad('Invalid attachment page.');
    }
  }
  const items: { id: string; originKey: string; name: string; source: string }[] = [];
  let lastVisible = '';
  while (true) {
    const rows = (
      await db.query<{ asset_id: string; origin_key: string }>(
        `SELECT o.asset_id,o.origin_key FROM fsm.library_origins o
      JOIN media_assets m ON(m.tenant_id,m.id)=(o.tenant_id,o.asset_id)
      WHERE o.tenant_id=$1 AND o.client_id=$2 AND ($3::uuid IS NULL OR o.property_id IS NULL OR o.property_id=$3)
      AND m.scan_state='ready' AND ($4='all' OR (m.mime_type LIKE 'image/%')=($4='image'))
      AND ($5='' OR strpos(lower(m.display_name||' '||coalesce(o.title,'')),lower($5))>0)
      AND (o.origin_key,o.asset_id)>($6,$7::uuid) ORDER BY o.origin_key,o.asset_id LIMIT 64`,
        [c.actor.tenantId, invoice.client_id, invoice.property_id, kind, needle, ...cursor]
      )
    ).rows;
    for (const row of rows) {
      cursor = [row.origin_key, row.asset_id];
      try {
        const origin = await invoicePickerOrigin(db, c, row.asset_id, row.origin_key);
        if (items.length === 40) return { items, nextCursor: lastVisible };
        items.push({
          id: origin.id,
          originKey: origin.originKey,
          name: origin.name,
          source: origin.parentKind,
        });
        lastVisible = Buffer.from(JSON.stringify(cursor)).toString('base64url');
      } catch (e) {
        if (!(e instanceof CrmError) || !['FORBIDDEN', 'NOT_FOUND'].includes(e.code)) throw e;
      }
    }
    if (rows.length < 64) return { items, nextCursor: null };
  }
}
export async function listInvoicePublications(db: PoolClient, t: string, k: string) {
  return (
    await db.query(
      `SELECT p.id,p.filename,m.caption,p.mime_type AS "mimeType",p.byte_length::int AS "byteCount",p.published_at AS "publishedAt"
 FROM invoice_publications p JOIN invoice_media m ON(m.tenant_id,m.id)=(p.tenant_id,p.media_id) WHERE p.tenant_id=$1 AND p.invoice_id=$2 ORDER BY m.display_order,p.id`,
      [t, id(k)]
    )
  ).rows;
}
export async function invoicePublicFile(db: PoolClient, t: string, inv: string, key: string) {
  const file = (
    await db.query(
      'SELECT asset_id,filename,mime_type,byte_length::int size FROM invoice_publications WHERE tenant_id=$1 AND invoice_id=$2 AND id=$3',
      [t, id(inv), id(key)]
    )
  ).rows[0];
  if (!file) return lost('Published attachment unavailable.');
  return file as { asset_id: string; filename: string; mime_type: string; size: number };
}
export async function openInvoiceEditor(
  db: PoolClient,
  c: InvoiceActor,
  i: { commandId: string; invoiceId: string }
) {
  const t = c.actor.tenantId;
  await contentPermission(db, c, i.invoiceId, 'OPS-SUP10');
  const inv = await invoiceRow(db, t, i.invoiceId);
  let canSuggest = true;
  try {
    await contentPermission(db, c, i.invoiceId, 'OPS-SUP11');
  } catch (e) {
    if (e instanceof WorkError) canSuggest = false;
    else throw e;
  }
  const published = await listInvoicePublications(db, t, inv.id);
  if (!canSuggest) return { published, canSuggest, autoOpen: false, suggestions: [] };
  const candidates = (
    await db.query(
      `WITH related_jobs AS(SELECT j.id,j.quote_id FROM invoice_sources s JOIN jobs j ON(j.tenant_id,j.id)=(s.tenant_id,s.job_id) WHERE s.tenant_id=$1 AND s.invoice_id=$2),
 related_visits AS(SELECT v.id FROM visits v JOIN related_jobs j ON j.id=v.job_id WHERE v.tenant_id=$1),
 related_invoices AS(SELECT DISTINCT s.invoice_id FROM invoice_sources s JOIN related_jobs j ON j.id=s.job_id WHERE s.tenant_id=$1)
 SELECT DISTINCT o.asset_id,o.origin_key FROM fsm.library_origins o WHERE o.tenant_id=$1 AND o.client_id=$3 AND (
 (o.parent_kind='job' AND o.parent_id IN(SELECT id FROM related_jobs)) OR (o.parent_kind='quote' AND o.parent_id IN(SELECT quote_id FROM related_jobs)) OR
 (o.parent_kind='visit' AND o.parent_id IN(SELECT id FROM related_visits)) OR (o.parent_kind='invoice' AND o.parent_id IN(SELECT invoice_id FROM related_invoices)))
 ORDER BY o.origin_key,o.asset_id`,
      [t, inv.id, inv.client_id]
    )
  ).rows;
  const suggestions: { id: string; originKey: string; name: string; source: string }[] = [];
  for (const item of candidates) {
    try {
      const row = await clientFileDetails(db, c, { assetId: item.asset_id, originKey: item.origin_key });
      suggestions.push({ id: row.id, originKey: row.originKey, name: row.name, source: row.parentKind });
    } catch (e) {
      if (!(e instanceof CrmError)) throw e;
    }
  }
  for(const file of await relatedPublishedFiles(db,c,inv.id))suggestions.push({id:file.asset_id,originKey:'invoice:'+file.id,name:file.filename,source:'invoice'});
  const view = await financialCommand(db, c, 'invoice.mediaView', i, async () => {
    const row = (
      await db.query(
        'INSERT INTO invoice_edit_views(tenant_id,invoice_id,member_id,view_count) VALUES($1,$2,$3,1) ON CONFLICT(tenant_id,invoice_id,member_id) DO UPDATE SET view_count=invoice_edit_views.view_count+1 RETURNING view_count',
        [t, inv.id, c.actor.memberId]
      )
    ).rows[0];
    return { count: Number(row.view_count) };
  });
  return { published, canSuggest, autoOpen: suggestions.length > 0 && view.count <= 3, suggestions };
}
export type StrokePoint = { x: number; y: number };
export async function signInvoiceOnDevice(
  db: PoolClient,
  c: InvoiceActor,
  i: {
    commandId: string;
    invoiceId: string;
    expectedRevision: number;
    signer: string;
    strokes: StrokePoint[][];
    consented: boolean;
    language?: string;
  }
) {
  const t = c.actor.tenantId;
  const target = await financialInvoiceTarget(db, c, i.invoiceId);
  financialPermission(c, 'FIN-037', target, false);
  if (
    i.consented !== true ||
    typeof i.signer !== 'string' ||
    !i.signer.trim() ||
    i.signer.length > 200 ||
    !Array.isArray(i.strokes) ||
    i.strokes.length < 1 ||
    i.strokes.length > 32 ||
    !i.strokes.every(
      (s) =>
        Array.isArray(s) &&
        s.length >= 2 &&
        s.length <= 256 &&
        s.every((p) => p && [p.x, p.y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1))
    ) ||
    !i.strokes.some((s) => s.some((p) => Math.hypot(p.x - s[0].x, p.y - s[0].y) > 0.02))
  )
    return bad('A signer, drawn signature and explicit consent are required.');
  if (!target.customerId) return lost('Invoice customer unavailable.');
  financialPermission(
    {
      ...c,
      policy: {
        ...c.policy,
        evidence: {
          ...c.policy.evidence,
          customerConsent: { customerId: target.customerId, targetId: target.id, signed: true },
        },
      },
    },
    'FIN-036',
    target,
    true
  );
  const consentText = i.language === 'es' ? INVOICE_SIGNATURE_CONSENT_ES : SIGN_INVOICE_CONSENT;
  return financialCommand(db, c, 'invoice.signOnDevice', i, async () => {
    const inv = await invoiceRow(db, t, i.invoiceId, true);
    if (inv.revision !== i.expectedRevision || !['issued', 'paid'].includes(inv.state))
      return conflict('Refresh the issued invoice before signing.');
    if (
      (
        await db.query('SELECT FROM invoice_signatures WHERE tenant_id=$1 AND invoice_id=$2 AND revision=$3', [
          t,
          inv.id,
          inv.revision,
        ])
      ).rowCount
    )
      return conflict('This revision is already signed.');
    const when = new Date().toISOString();
    const pdf = await renderFinancialInvoicePdf(db, t, inv.id, {
      signer: i.signer.trim(),
      when,
      strokes: i.strokes,
      consent: consentText,
      revision: inv.revision,
    });
    const name = filename('Signed invoice ' + inv.number + '.pdf'),
      sha = createHash('sha256').update(pdf).digest();
    async function* bytes() {
      yield pdf;
    }
    const asset = await saveContent(db, c, inv.id, {
        name,
        mimeType: 'application/pdf',
        size: pdf.length,
        sha,
        stream: bytes(),
      }),
      noteId = randomUUID();
    await db.query('INSERT INTO field_notes(tenant_id,id,author_id,body) VALUES($1,$2,$3,$4)', [
      t,
      noteId,
      c.actor.memberId,
      'Invoice ' + inv.number + ' was signed by ' + i.signer.trim() + '.',
    ]);
    await db.query(
      "INSERT INTO note_links(tenant_id,note_id,record_kind,record_id) VALUES($1,$2,'invoice',$3)",
      [t, noteId, inv.id]
    );
    await db.query(
      "INSERT INTO field_attachments(tenant_id,asset_id,client_id,property_id,record_kind,record_id,linked_by) VALUES($1,$2,$3,$4,'note',$5,$6)",
      [t, asset, inv.client_id, inv.property_id, noteId, c.actor.memberId]
    );
    await db.query(
      "INSERT INTO invoice_media(tenant_id,invoice_id,asset_id,display_order,caption,purpose,consented_at) VALUES($1,$2,$3,$4,$5,'signed_pdf',$6)",
      [t, inv.id, asset, inv.revision, name, when]
    );
    const result = (
      await db.query(
        'INSERT INTO invoice_signatures(tenant_id,invoice_id,revision,signer,consent_text,strokes,asset_id,note_id,signed_by_member,signed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
        [
          t,
          inv.id,
          inv.revision,
          i.signer.trim(),
          consentText,
          JSON.stringify(i.strokes),
          asset,
          noteId,
          c.actor.memberId,
          when,
        ]
      )
    ).rows[0];
    return { id: result.id, noteId, assetId: asset, revision: inv.revision, signedAt: when };
  });
}
