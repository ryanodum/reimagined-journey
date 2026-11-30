import type { PoolClient } from 'pg';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import {
  fail,
  fieldCommand,
  label,
  uuid,
  type FieldRecordContext,
  type FieldScopeContext
} from './field-records-access.ts';
import { retentionGuard, retentionNow, serviceMember } from './retention-core.ts';
import { clientFileDetails, libraryPhotoInput } from './media-library.ts';
import type { PostPhoto } from './marketing-social.ts';
import { currentBrand, marketingCopy } from './marketing-brand.ts';
import { retentionOrigin } from '../../connectors/src/review-directory.ts';
import { quoteSenderAvailable } from '../../connectors/src/quote-messenger.ts';
import { addressPermission, type Recipient } from './retention-campaigns.ts';
const digest = (text: string) => createHash('sha256').update(text).digest();
function esc(x: string) {
  return x.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!
  );
}
function cta(v: string | undefined | null) {
  if (!v) return null;
  if (v.length > 1600) fail('INVALID_INPUT', 'CTA URL too long.');
  let link: URL;
  try {
    link = new URL(v);
  } catch {
    fail('INVALID_INPUT', 'Enter an HTTPS call-to-action URL.');
  }
  if (link.protocol !== 'https:' || link.username || link.password)
    fail('INVALID_INPUT', 'Enter an HTTPS call-to-action URL.');
  return link.href;
}
const tokenExpr = /\{\{\s*(\w+)\s*\}\}/g;
export async function configureCampaignCopy(
  db: PoolClient,
  c: FieldRecordContext,
  i: {
    commandId: string;
    id: string;
    expectedRevision: number;
    format: string;
    ctaLabel?: string;
    ctaUrl?: string;
    photos: PostPhoto[];
    confirmRights: boolean;
    referral: boolean;
  }
) {
  retentionGuard(c, 'AP-017', 'write');
  if (i.referral)
    retentionGuard(c, 'AP-028', 'write', undefined, {
      communication: {
        purposeAllowed: true,
        verifiedSender: quoteSenderAvailable(c.actor.tenantId, 'email'),
        optedOut: false
      }
    });
  if (
    !['paragraphs', 'bullets'].includes(i.format) ||
    Boolean(i.ctaLabel) !== Boolean(i.ctaUrl) ||
    !Array.isArray(i.photos) ||
    i.photos.length > 10 ||
    new Set(i.photos.map((x) => x.assetId)).size !== i.photos.length ||
    (i.photos.length && !i.confirmRights)
  )
    fail('INVALID_INPUT', 'Choose one complete CTA and confirm publication rights for selected photos.');
  const t = c.actor.tenantId,
    url = cta(i.ctaUrl);
  return fieldCommand(db, c, i.commandId, 'marketing.campaign.content', i, async () => {
    const r = (
      await db.query(
        "UPDATE campaign_drafts SET format=$4,cta_label=$5,cta_url=$6,kind=CASE WHEN $7 THEN 'referral' WHEN kind='referral' THEN 'one_off' ELSE kind END,revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND revision=$3 AND state='draft' RETURNING revision",
        [
          t,
          uuid(i.id),
          i.expectedRevision,
          i.format,
          i.ctaLabel ? label(i.ctaLabel, 80) : null,
          url,
          i.referral
        ]
      )
    ).rows[0];
    if (!r) fail('CONFLICT', 'Refresh this editable draft.');
    await db.query('DELETE FROM campaign_pictures WHERE tenant_id=$1 AND campaign_id=$2', [t, i.id]);
    for (const [p, photo] of i.photos.entries()) {
      const img = await clientFileDetails(db, c, photo);
      if (!img.mimeType.startsWith('image/') || img.byteCount >= 5000000)
        fail('INVALID_INPUT', 'Each campaign image must be under 5 MB.');
      await db.query(
        'INSERT INTO campaign_pictures(tenant_id,campaign_id,asset_id,origin_key,ordering,approved_by) VALUES($1,$2,$3,$4,$5,$6)',
        [t, i.id, img.id, img.originKey, p, c.actor.memberId]
      );
    }
    return { id: i.id, revision: r.revision };
  });
}
export async function copyCampaign(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; id: string; name: string; template: boolean }
) {
  retentionGuard(c, 'AP-013', 'write');
  const t = c.actor.tenantId;
  return fieldCommand(db, c, i.commandId, 'marketing.campaign.copy', i, async () => {
    const id = randomUUID();
    const r = await db.query(
      "INSERT INTO campaign_drafts(tenant_id,id,name,kind,copied_from,sender_id,brand_version_id,subject,body_blocks,cta_label,cta_url,state,format,generation_prompt,created_by) SELECT tenant_id,$3,$4,CASE WHEN $5 THEN 'template' WHEN kind='template' THEN 'one_off' ELSE kind END,id,sender_id,brand_version_id,subject,body_blocks,cta_label,cta_url,'draft',format,generation_prompt,$6 FROM campaign_drafts WHERE tenant_id=$1 AND id=$2 RETURNING id",
      [t, uuid(i.id), id, label(i.name, 160), i.template, c.actor.memberId]
    );
    if (!r.rowCount) fail('NOT_FOUND', 'Campaign unavailable.');
    await db.query(
      'INSERT INTO campaign_filters(tenant_id,campaign_id,field,predicate,operand) SELECT tenant_id,$3,field,predicate,operand FROM campaign_filters WHERE tenant_id=$1 AND campaign_id=$2',
      [t, i.id, id]
    );
    await db.query(
      'INSERT INTO campaign_exceptions(tenant_id,campaign_id,client_id,include_client) SELECT tenant_id,$3,client_id,include_client FROM campaign_exceptions WHERE tenant_id=$1 AND campaign_id=$2',
      [t, i.id, id]
    );
    const media = (
      await db.query(
        'SELECT asset_id,origin_key,ordering FROM campaign_pictures WHERE tenant_id=$1 AND campaign_id=$2',
        [t, i.id]
      )
    ).rows;
    for (const pic of media)
      await clientFileDetails(db, c, { assetId: pic.asset_id, originKey: pic.origin_key });
    await db.query(
      'INSERT INTO campaign_pictures(tenant_id,campaign_id,asset_id,origin_key,ordering,approved_by) SELECT tenant_id,$3,asset_id,origin_key,ordering,approved_by FROM campaign_pictures WHERE tenant_id=$1 AND campaign_id=$2',
      [t, i.id, id]
    );
    return { id, revision: 1 };
  });
}
export async function generateCampaign(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; name: string; prompt: string; tone: string; length: string; ctaUrl?: string }
) {
  retentionGuard(c, 'AP-014', 'write');
  if (
    !['short', 'standard', 'long'].includes(i.length) ||
    !['friendly', 'energetic', 'professional'].includes(i.tone)
  )
    fail('INVALID_INPUT', 'Choose a supported tone and length.');
  const t = c.actor.tenantId,
    brand = await currentBrand(db, t),
    prompt = label(i.prompt, 1000);
  return fieldCommand(db, c, i.commandId, 'marketing.campaign.generate', i, async () => {
    const url = cta(i.ctaUrl),
      subject = prompt.split(/[.!?\n]/)[0].slice(0, 160) || 'Service news';
    let body = await marketingCopy(t, 'email', prompt, { ...brand, voice: i.tone as 'friendly' }, [
      { label: 'Length', value: i.length }
    ]);
    if ((process.env.FSM_MARKETING_TEXT_PROVIDER ?? 'simulator') === 'simulator') {
      if (i.length === 'short')
        body = body
          .split(/(?<=[.!?])\s+/)
          .slice(0, 2)
          .join(' ');
      else if (i.length === 'long')
        body += '\n\nTell us what your property needs and we will help you plan the next visit.';
    }
    const id = randomUUID();
    await db.query(
      "INSERT INTO campaign_drafts(tenant_id,id,name,kind,subject,body_blocks,brand_version_id,cta_label,cta_url,state,generation_prompt,created_by) VALUES($1,$2,$3,'one_off',$4,$5,$6,$7,$8,'draft',$9,$10)",
      [
        t,
        id,
        label(i.name, 160),
        subject,
        JSON.stringify([body]),
        brand.id,
        url ? 'Request a visit' : null,
        url,
        prompt,
        c.actor.memberId
      ]
    );
    return { id, revision: 1 };
  });
}
export async function materializeCampaign(
  db: PoolClient,
  c: FieldScopeContext,
  campaignId: string,
  run: string,
  recipients: Recipient[],
  due: Date
) {
  const t = c.actor.tenantId,
    record = (
      await db.query(
        "SELECT d.sender_id,d.subject,d.body_blocks,d.cta_label,d.cta_url,d.kind,d.format,coalesce(b.primary_color,'#184c41') color,ten.display_name business FROM campaign_drafts d JOIN tenants ten ON ten.id=d.tenant_id LEFT JOIN LATERAL(SELECT primary_color FROM brand_versions WHERE tenant_id=ten.id ORDER BY revision DESC LIMIT 1)b ON true WHERE d.tenant_id=$1 AND d.id=$2",
        [t, campaignId]
      )
    ).rows[0];
  const txt: string = record.body_blocks.join('\n\n'),
    vars = [...record.subject.matchAll(tokenExpr), ...txt.matchAll(tokenExpr)].map((x) => x[1]);
  if (vars.some((v) => !['client_name', 'first_name', 'business_name', 'referral_link'].includes(v)))
    fail('INVALID_INPUT', 'Use a supported recipient variable.');
  const referral = record.kind === 'referral' || vars.includes('referral_link');
  let links = new Map<string, string>();
  if (referral) {
    retentionGuard(c, 'AP-028', 'write', undefined, addressPermission(true, true));
    const on = (
      await db.query(
        "SELECT FROM referral_programs r JOIN portal_settings p ON p.tenant_id=r.tenant_id WHERE r.tenant_id=$1 AND r.retired_at IS NULL AND p.show_referrals AND EXISTS(SELECT FROM booking_forms f WHERE f.tenant_id=r.tenant_id AND f.is_default AND f.status='published')",
        [t]
      )
    ).rowCount;
    if (!on) fail('CONFLICT', 'Enable rewarded referrals and a default published request form first.');
    const ids = recipients.map((r) => r.id);
    await db.query(
      "INSERT INTO hub_referral_links(tenant_id,client_id,opaque_code) SELECT $1,id,encode(gen_random_bytes(24),'hex') FROM unnest($2::uuid[]) id ON CONFLICT(tenant_id,client_id) DO NOTHING",
      [t, ids]
    );
    const rows = (
      await db.query(
        'SELECT client_id,opaque_code FROM hub_referral_links WHERE tenant_id=$1 AND client_id=ANY($2::uuid[])',
        [t, ids]
      )
    ).rows;
    links = new Map(
      rows.map((r) => [
        r.client_id,
        new URL('/refer/' + t + '/' + r.opaque_code, process.env.FSM_SITES_ORIGIN ?? 'http://127.0.0.1:3101')
          .href
      ])
    );
  }
  const pictures = (
      await db.query(
        'SELECT asset_id,origin_key FROM campaign_pictures WHERE tenant_id=$1 AND campaign_id=$2 ORDER BY ordering',
        [t, campaignId]
      )
    ).rows,
    imgs: string[] = [];
  for (const pic of pictures) {
    const original = await clientFileDetails(db, c, { assetId: pic.asset_id, originKey: pic.origin_key }),
      bytes = (await libraryPhotoInput(db, t, original)).jpeg,
      key = randomBytes(32).toString('base64url');
    await db.query(
      'INSERT INTO campaign_delivered_pictures(tenant_id,run_id,asset_id,origin_key,token_digest,approved_by,image_bytes) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [t, run, original.id, original.originKey, digest(key), c.actor.memberId, bytes]
    );
    imgs.push(
      '<img src="' +
        esc(retentionOrigin() + '/r/campaign-image/' + t + '/' + key) +
        '" alt="' +
        esc(original.name) +
        '" style="max-width:100%;height:auto">'
    );
  }
  const encoded = JSON.stringify(
    recipients.map((r, n) => {
      const values: Record<string, string> = {
          client_name: r.name,
          first_name: r.name.trim().split(/\s+/)[0],
          business_name: record.business,
          referral_link: links.get(r.id) ?? ''
        },
        render = (text: string) => text.replace(tokenExpr, (_a, k) => values[k]);
      const body = render(txt),
        lines = body.split(/\n+/).filter(Boolean).map(esc);
      const rich =
        record.format === 'bullets'
          ? '<ul>' + lines.map((s) => '<li>' + s + '</li>').join('') + '</ul>'
          : lines.map((s) => '<p>' + s + '</p>').join('');
      const footer =
        (record.cta_url
          ? '<p><a style="color:' +
            record.color +
            '" href="' +
            esc(record.cta_url) +
            '">' +
            esc(record.cta_label) +
            '</a></p>'
          : '') +
        (referral && !vars.includes('referral_link')
          ? '<p><a href="' + esc(values.referral_link) + '">Share your referral link</a></p>'
          : '');
      const plain =
        body +
        (record.cta_url ? '\n\n' + record.cta_label + ': ' + record.cta_url : '') +
        (referral && !vars.includes('referral_link')
          ? '\n\nYour referral link: ' + values.referral_link
          : '');
      return {
        ...r,
        recipient: randomUUID(),
        position: n + 1,
        subject: render(record.subject),
        body: plain,
        html: rich + imgs.join('') + footer
      };
    })
  );
  await db.query(
    'INSERT INTO campaign_recipients(tenant_id,id,run_id,client_id,email,position) SELECT $1,recipient,$2,id,email,position FROM jsonb_to_recordset($3) a(id uuid,recipient uuid,email text,position int)',
    [t, run, encoded]
  );
  await db.query(
    `INSERT INTO retention_deliveries(tenant_id,requested_by,client_id,contact_id,campaign_recipient_id,channel,address,subject,body,body_html,due_at,campaign_sender_id,includes_referral) SELECT $1,$2,id,"contactId",recipient,'email',email,subject,body,html,$4,$5,$6 FROM jsonb_to_recordset($3) a(id uuid,"contactId" uuid,recipient uuid,email text,subject text,body text,html text)`,
    [t, c.actor.memberId, encoded, due, record.sender_id, referral]
  );
}
export async function campaignPicture(db: PoolClient, t: string, token: string) {
  if (!/^[-_A-Za-z0-9]{43}$/.test(token)) return null;
  const p = (
    await db.query(
      "SELECT p.asset_id,p.origin_key,p.approved_by FROM campaign_delivered_pictures p WHERE p.tenant_id=$1 AND p.token_digest=$2 AND EXISTS(SELECT FROM campaign_recipients r JOIN retention_deliveries m ON(m.tenant_id,m.campaign_recipient_id)=(r.tenant_id,r.id) WHERE(r.tenant_id,r.run_id)=(p.tenant_id,p.run_id) AND m.state IN('accepted','delivered'))",
      [t, digest(token)]
    )
  ).rows[0];
  if (!p) return null;
  const c = await serviceMember(db, t, p.approved_by);
  if (!c) return null;
  try {
    await clientFileDetails(db, c, { assetId: p.asset_id, originKey: p.origin_key });
  } catch (e) {
    if (['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) return null;
    throw e;
  }
  return (
    (
      await db.query<{ image_bytes: Buffer }>(
        'SELECT image_bytes FROM campaign_delivered_pictures WHERE tenant_id=$1 AND token_digest=$2',
        [t, digest(token)]
      )
    ).rows[0]?.image_bytes ?? null
  );
}
