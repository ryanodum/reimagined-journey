import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { staffQuoteContext, requireFeature, invalid, conflict, denied, uuid } from './quotes-access.ts';
import { sealQuoteRevision } from './quotes-read.ts';
import { assertQuoteAsset } from './quote-media.ts';
import { renderSignedQuotePdf } from './quote-pdf.ts';
import { tenantSenderAvailable } from '../../connectors/src/quote-messenger.ts';

export type QuoteChannel = 'email' | 'sms';
export interface SendQuoteInput {
  quoteId: string;
  expectedRevision: number;
  contactId: string;
  channel: QuoteChannel;
  includePdf: boolean;
  attachmentIds?: string[] | null;
  reminderDays?: number[] | null;
  internalReminderDays?: number[] | null;
  commandId: string;
}
export interface QuoteDelivery {
  id: string;
  quoteId: string;
  revision: number;
  channel: QuoteChannel;
  status: string;
}
const projection = 'id,quote_id AS "quoteId",revision,channel,delivery_state AS status';
export async function quoteRecipient(
  db: PoolClient,
  t: string,
  client: string,
  contact: string,
  channel: QuoteChannel,
  quoteId: string
) {
  const result = await db.query<{ address: string; allowed: boolean; optedOut: boolean; country: string }>(
    `SELECT CASE WHEN $4='sms' THEN fsm.contact_phone(m.normalized_value,t.country) ELSE m.normalized_value END address,
   CASE WHEN $4='email' THEN coalesce((c.communication_preferences->>'emailAllowed')::boolean,true) ELSE coalesce((c.communication_preferences->>'smsAllowed')::boolean,false) END allowed,
   EXISTS(SELECT FROM channel_suppressions s WHERE s.tenant_id=t.id AND (s.address=m.normalized_value OR ($4='sms' AND fsm.contact_phone(s.address,t.country)=fsm.contact_phone(m.normalized_value,t.country))) AND s.channel=$4 AND s.scope='all' AND s.resumed_at IS NULL) AS "optedOut",t.country
   FROM contacts c JOIN tenants t ON t.id=c.tenant_id JOIN contact_methods m ON (m.tenant_id,m.contact_id)=(c.tenant_id,c.id)
   JOIN quotes q ON q.tenant_id=c.tenant_id AND q.client_id=c.client_id AND q.id=$5
   WHERE (NOT EXISTS(SELECT FROM property_contacts pc WHERE pc.tenant_id=c.tenant_id AND pc.contact_id=c.id) OR
    EXISTS(SELECT FROM property_contacts pc WHERE pc.tenant_id=c.tenant_id AND pc.contact_id=c.id AND pc.property_id=q.property_id))
   AND t.id=$1 AND c.client_id=$2 AND c.id=$3 AND m.kind=CASE WHEN $4='email' THEN 'email' ELSE 'phone' END ORDER BY m.is_primary DESC,m.id LIMIT 1`,
    [t, client, contact, channel, quoteId]
  );
  return result.rows[0];
}
function dayList(values: number[] | null | undefined) {
  if (values == null) return [];
  if (
    !Array.isArray(values) ||
    values.length > 2 ||
    new Set(values).size !== values.length ||
    values.some((v) => !Number.isInteger(v) || v < 1 || v > 90)
  )
    invalid('Choose up to two distinct reminder delays from 1 to 90 days.');
  return [...values].sort((a, b) => a - b);
}
export async function listQuoteDeliveries(db: PoolClient, ctx: TrustedPolicyContext, quote: string) {
  const t = ctx.account.id,
    memberId = ctx.principal.memberId ?? denied();
  const access = await staffQuoteContext(db, { actor: { tenantId: t, memberId }, policy: ctx }, quote);
  requireFeature(access, 'FIN-013', 'read');
  return (
    await db.query<QuoteDelivery>(
      `SELECT ${projection} FROM quote_deliveries WHERE tenant_id=$1 AND quote_id=$2 ORDER BY created_at DESC,id LIMIT 100`,
      [t, quote]
    )
  ).rows;
}
export async function sendQuote(
  db: PoolClient,
  ctx: TrustedPolicyContext,
  raw: SendQuoteInput,
  depositLink = false
): Promise<QuoteDelivery> {
  const t = ctx.account.id,
    memberId = ctx.principal.memberId ?? denied(),
    quote = uuid(raw.quoteId),
    contact = uuid(raw.contactId),
    cmd = uuid(raw.commandId);
  if (!['email', 'sms'].includes(raw.channel) || typeof raw.includePdf !== 'boolean')
    invalid('Choose email or SMS delivery.');
  const files = (raw.attachmentIds ?? []).map(uuid),
    reminders = dayList(raw.reminderDays),
    internal = dayList(raw.internalReminderDays);
  if (
    files.length > 10 ||
    new Set(files).size !== files.length ||
    (raw.channel === 'sms' && (raw.includePdf || files.length))
  )
    invalid('Only email accepts PDF and file attachments.');
  const access = await staffQuoteContext(db, { actor: { tenantId: t, memberId }, policy: ctx }, quote, true);
  const recipient = await quoteRecipient(db, t, access.target.customerId!, contact, raw.channel, quote);
  if (!recipient?.address) invalid('The selected contact has no address for this channel.');
  const region =
    raw.channel === 'email' ||
    (['US', 'CA'].includes(recipient.country) && /^\+1[2-9][0-9]{9}$/.test(recipient.address));
  access.policy = {
    ...access.policy,
    evidence: {
      ...access.policy.evidence,
      communication: {
        purposeAllowed: !!recipient.allowed && region,
        optedOut: recipient.optedOut,
        verifiedSender: await tenantSenderAvailable(db, t, raw.channel)
      }
    }
  };
  requireFeature(access, 'FIN-008');
  if (
    reminders.length &&
    !authorize(access.policy, {
      featureId: 'FIN-015',
      operation: 'write',
      surface: 'api',
      target: { id: t, tenantId: t }
    }).allowed
  )
    denied();
  if (internal.length) requireFeature(access, 'FIN-014');
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        quote,
        raw.expectedRevision,
        contact,
        raw.channel,
        raw.includePdf,
        files,
        reminders,
        internal,
        ...(depositLink ? ['deposit_link'] : [])
      ])
    )
    .digest('hex');
  const past = (
    await db.query<QuoteDelivery & { hash: string; sender: string }>(
      `SELECT ${projection},request_hash hash,requested_by AS sender FROM quote_deliveries WHERE tenant_id=$1 AND command_id=$2`,
      [t, cmd]
    )
  ).rows[0];
  if (past) {
    if (past.hash !== hash || past.sender !== memberId)
      conflict('Delivery command was previously used for another request.');
    const { hash: _, sender: _sender, ...delivery } = past;
    return delivery;
  }
  const current = (
    await db.query<{ revision: number; status: string; clientName: string }>(
      `SELECT q.revision,q.status,c.display_name AS "clientName" FROM quotes q JOIN clients c ON(c.tenant_id,c.id)=(q.tenant_id,q.client_id) WHERE q.tenant_id=$1 AND q.id=$2`,
      [t, quote]
    )
  ).rows[0];
  if (
    current.revision !== raw.expectedRevision ||
    !(depositLink ? current.status === 'approved' : ['draft', 'changes_requested', 'awaiting_response'].includes(current.status))
  )
    conflict('Quote changed or is unavailable for delivery.');
  const snap = await sealQuoteRevision(db, t, quote);
  const delivery = (
    await db.query<QuoteDelivery>(
      `INSERT INTO quote_deliveries(tenant_id,quote_id,revision,client_id,contact_id,channel,includes_pdf,attachment_keys,requested_by,
   command_id,request_hash,email_reminder_days,staff_reminder_days,deposit_link) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING ${projection}`,
      [
        t,
        quote,
        snap.revision,
        access.target.customerId,
        contact,
        raw.channel,
        raw.includePdf,
        files,
        memberId,
        cmd,
        hash,
        reminders,
        internal,
        depositLink
      ]
    )
  ).rows[0];
  const queue = (
    await db.query(
      'INSERT INTO quote_message_queue(tenant_id,delivery_id,recipient) VALUES($1,$2,$3) RETURNING id',
      [t, delivery.id, recipient.address]
    )
  ).rows[0].id;
  let size = 0;
  async function attach(name: string, mime: string, bytes: Buffer) {
    size += bytes.length;
    if (size > 20000000) invalid('Keep delivery attachments under 20 MB in total.');
    await db.query(
      'INSERT INTO quote_message_files(tenant_id,message_id,name,mime_type,content) VALUES($1,$2,$3,$4,$5)',
      [t, queue, name, mime, bytes]
    );
  }
  if (raw.includePdf) {
    const pdf = await renderSignedQuotePdf(
      db,
      t,
      snap,
      {
        lineIds: snap.lines.filter((x) => x.selected).map((x) => x.id),
        totalMinor: snap.totalMinor,
        depositMinor: snap.depositMinor
      },
      undefined,
      { customerName: current.clientName }
    );
    await attach(
      snap.label + '-' + snap.number.replace(/[^A-Za-z0-9.-]/g, '_') + '.pdf',
      'application/pdf',
      pdf
    );
  }
  for (const id of files) {
    const info = await assertQuoteAsset(db, t, quote, id, 'attachment');
    if (size + info.byteCount > 20000000) invalid('Keep delivery attachments under 20 MB in total.');
    const file = (
      await db.query<{ bytes: Buffer }>(
        "SELECT string_agg(content,''::bytea ORDER BY part) AS bytes FROM quote_asset_parts WHERE tenant_id=$1 AND asset_id=$2",
        [t, id]
      )
    ).rows[0];
    if (!file?.bytes || file.bytes.length !== info.byteCount)
      invalid('The requested attachment is unavailable.');
    await attach(info.name, info.mimeType, file.bytes);
  }
  if (depositLink) return delivery;
  await db.query(
    "UPDATE quotes SET status='awaiting_response',issued_at=coalesce(issued_at,now()) WHERE tenant_id=$1 AND id=$2",
    [t, quote]
  );
  await db.query(
    `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
   VALUES($1,'quote.issued','quote',$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [
      t,
      quote,
      snap.revision,
      { quoteId: quote, revision: snap.revision, netMinor: snap.totalMinor, currency: snap.currency },
      cmd
    ]
  );
  return delivery;
}

export async function sendDepositLink(db:PoolClient,policy:TrustedPolicyContext,quoteId:string,commandId:string) {
  const tenant=policy.account.id;
  const access=await staffQuoteContext(db,{actor:{tenantId:tenant,memberId:policy.principal.memberId ?? denied()},policy},quoteId,true);
  requireFeature(access,'FIN-013','read');
  const recipients=await db.query(`SELECT c.id,q.revision FROM quotes q JOIN quote_acceptances a
    ON (a.tenant_id,a.quote_id,a.revision)=(q.tenant_id,q.id,q.revision)
    JOIN contacts c ON (c.tenant_id,c.client_id)=(q.tenant_id,q.client_id)
    WHERE q.tenant_id=$1 AND q.id=$2 AND q.status='approved' AND a.deposit_minor>0 AND c.hub_access
    ORDER BY c.billing_contact DESC,c.id`,[tenant,quoteId]);
  for (const c of recipients.rows) {
    const recipient=await quoteRecipient(db,tenant,access.target.customerId!,c.id,'email',quoteId);
    if (recipient?.allowed && !recipient.optedOut) {
      await sendQuote(db,policy,{quoteId,contactId:c.id,expectedRevision:c.revision,commandId,channel:'email',includePdf:false},true);
      return true;
    }
  }
  return invalid('No eligible Hub contact for this approved deposit.');
}
