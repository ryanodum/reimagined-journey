import type { PoolClient } from 'pg';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { reserveSmsBody } from './comms-provisioning.ts';
import { retentionGuard, retentionClock, serviceMember, workerPermission } from './retention-core.ts';
import { fieldCommand, uuid, label, fail, type FieldRecordContext } from './field-records-access.ts';
import {
  canUseCampaignSender,
  ProductionQuoteMessenger,
  prepareDispatch,
  type QuoteMessenger,
  simulatedMessagingFailure,
  type DeliveryResult,
  type Envelope
} from '../../connectors/src/quote-messenger.ts';
import { retentionOrigin } from '../../connectors/src/review-directory.ts';
function hash(s: string) {
  return createHash('sha256').update(s).digest();
}
export async function senders(db: PoolClient, c: FieldRecordContext) {
  retentionGuard(c, 'AP-018', 'read');
  return (
    await db.query(
      'SELECT id,email,display_name name,verified_at IS NOT NULL AS verified FROM sender_identities WHERE tenant_id=$1 ORDER BY email',
      [c.actor.tenantId]
    )
  ).rows;
}
export async function verifySender(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; email: string; name: string }
) {
  retentionGuard(c, 'AP-018', 'write');
  const t = c.actor.tenantId,
    address = label(i.email, 254).toLowerCase(),
    name = label(i.name, 120);
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address) || !canUseCampaignSender(t, address))
    fail('INVALID_INPUT', 'Choose the verified provider sender configured for this business.');
  return fieldCommand(db, c, i.commandId, 'marketing.sender.verify', i, async () => {
    const token = randomBytes(32).toString('base64url'),
      sender = (
        await db.query(
          'INSERT INTO sender_identities(tenant_id,email,display_name,challenge_hash) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,email) DO UPDATE SET display_name=excluded.display_name,challenge_hash=excluded.challenge_hash,verified_at=NULL RETURNING id',
          [t, address, name, hash(token)]
        )
      ).rows[0].id;
    const id = randomUUID(),
      s = retentionOrigin() + '/r/campaign-sender/' + t + '/' + id + '/' + token;
    await db.query(
      `INSERT INTO campaign_diagnostics(tenant_id,id,member_id,sender_id,recipient,subject,body,due_at,expires_at) VALUES($1,$2,$3,$4,$5,'Verify your campaign sender',$6,${retentionClock},${retentionClock}+interval '24 hours')`,
      [
        t,
        id,
        c.actor.memberId,
        sender,
        address,
        'Confirm ownership of this email address to use it for campaigns.\n\n' + s
      ]
    );
    return { id: sender };
  });
}
export async function confirmSender(db: PoolClient, t: string, id: string, token: string) {
  if (!/^[-_A-Za-z0-9]{43}$/.test(token)) fail('NOT_FOUND', 'Verification unavailable.');
  const changed = await db.query(
    `UPDATE sender_identities s SET verified_at=coalesce(verified_at,${retentionClock}) FROM campaign_diagnostics m WHERE(s.tenant_id,s.id)=(m.tenant_id,m.sender_id) AND s.tenant_id=$1 AND m.id=$2 AND s.challenge_hash=$3 AND m.state='accepted' AND m.expires_at>${retentionClock}`,
    [t, uuid(id), hash(token)]
  );
  if (!changed.rowCount) fail('NOT_FOUND', 'Verification expired or incomplete.');
}
export async function previewEmail(
  db: PoolClient,
  c: FieldRecordContext,
  i: { commandId: string; campaignId: string; senderId: string }
) {
  retentionGuard(c, 'AP-018', 'write');
  const t = c.actor.tenantId;
  return fieldCommand(db, c, i.commandId, 'marketing.campaign.test', i, async () => {
    const r = (
      await db.query(
        "SELECT s.email,c.subject,c.body_blocks,c.cta_label,c.cta_url FROM sender_identities s JOIN campaign_drafts c ON c.tenant_id=s.tenant_id WHERE s.tenant_id=$1 AND s.id=$2 AND s.verified_at IS NOT NULL AND c.id=$3 AND c.state='draft'",
        [t, uuid(i.senderId), uuid(i.campaignId)]
      )
    ).rows[0];
    if (!r || !canUseCampaignSender(t, r.email))
      fail('NOT_FOUND', 'Select a verified sender and editable campaign.');
    const body =
      r.body_blocks.join('\n\n').replace(/\{\{\s*(?:first_name|client_name)\s*\}\}/g, 'Sample recipient') +
      (r.cta_url ? '\n\n' + r.cta_label + ': ' + r.cta_url : '');
    const id = randomUUID();
    await db.query(
      `INSERT INTO campaign_diagnostics(tenant_id,id,member_id,campaign_id,recipient,subject,body,due_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,${retentionClock},${retentionClock}+interval '24 hours')`,
      [t, id, c.actor.memberId, i.campaignId, r.email, '[Preview] ' + r.subject, body]
    );
    await db.query(
      'UPDATE campaign_drafts SET sender_id=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2',
      [t, i.campaignId, i.senderId]
    );
    return { id };
  });
}
// Campaign sends and review reminders share the retention delivery queue.
export async function prepareMarketingDispatch(db: PoolClient, m: Envelope, rail: QuoteMessenger) {
  if (m.channel === 'sms' && !await reserveSmsBody(db, m.tenantId, m.id, m.body))
    return async (): Promise<DeliveryResult> => ({ state: 'rejected', code: 'sms_quota_exceeded' });
  return prepareDispatch(db, m, rail);
}

// Sender verification and campaign previews are email-only.
export async function drainCampaignDiagnostic(db: PoolClient, t: string) {
  const row = (
    await db.query(
      `SELECT * FROM campaign_diagnostics WHERE tenant_id=$1 AND state='queued' AND due_at<=${retentionClock} ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [t]
    )
  ).rows[0];
  if (!row) return false;
  const c = await serviceMember(db, t, row.member_id),
    eligible = (
      await db.query(
        `SELECT 1 FROM campaign_diagnostics WHERE tenant_id=$1 AND id=$2 AND expires_at>${retentionClock}`,
        [t, row.id]
      )
    ).rowCount;
  let result: DeliveryResult = { state: 'rejected', code: 'sender_unavailable' };
  if (c && eligible && canUseCampaignSender(t, row.recipient)) {
    try {
      await workerPermission(db, c, 'AP-018', 'write', { id: t, tenantId: t }, row.id);
      const m: Envelope = {
        tenantId: t,
        id: row.id,
        channel: 'email',
        recipient: row.recipient,
        subject: row.subject,
        body: row.body,
        files: [],
        callbackKind: 'retention'
      };
      if (process.env.FSM_QUOTE_MESSAGES_MODE === 'production')
        result = await new ProductionQuoteMessenger().send(db, m);
      else {
        const failure = await simulatedMessagingFailure(db, m);
        if (failure) result = failure;
        else {
          await db.query(
            'INSERT INTO campaign_diagnostic_mailbox(tenant_id,id,recipient,subject,body) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
            [t, row.id, m.recipient, m.subject, m.body]
          );
          result = { state: 'sent', providerRef: 'local-diagnostic/' + row.id };
        }
      }
    } catch (e) {
      if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
    }
  }
  const state =
    result.state === 'sent'
      ? 'accepted'
      : result.state === 'retryable' && row.attempts < 5
        ? 'queued'
        : result.state === 'uncertain'
          ? 'uncertain'
          : 'failed';
  await db.query(
    `UPDATE campaign_diagnostics SET state=$3,provider_ref=$4,attempts=attempts+1,due_at=${retentionClock}+make_interval(secs=>10*power(2,attempts)::int),sent_at=CASE WHEN $3='accepted' THEN ${retentionClock} END WHERE tenant_id=$1 AND id=$2`,
    [t, row.id, state, result.state === 'sent' ? result.providerRef : null]
  );
  return true;
}
