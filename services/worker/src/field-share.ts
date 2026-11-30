import type { Pool, PoolClient } from 'pg';
import {
  ProductionQuoteMessenger,
  type Envelope,
  type QuoteMessenger,
  quoteSenderAvailable,
  simulatedMessagingFailure
} from '../../../packages/connectors/src/quote-messenger.ts';
import type { FieldParent } from '../../../packages/contracts/src/field-records.ts';
import { fieldParent, fieldDecision } from '../../../packages/domains/src/field-records-access.ts';
import {
  authorizeChecklistExport,
  fieldRecipients
} from '../../../packages/domains/src/field-records-export.ts';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from '../../api/src/staff-context.ts';
import {
  libraryOrigin,
  authorizeLibraryOrigin,
  permittedLibraryRecipients
} from '../../../packages/domains/src/media-library.ts';
import { mediaEmbeddings } from '../../../packages/connectors/src/media-embeddings.ts';
type Share = {
  id: string;
  requested_by: string;
  parent_kind: FieldParent['kind'];
  parent_id: string;
  kind: 'note' | 'checklist' | 'treatment' | 'asset';
  document_id: string;
  contact_id: string;
  client_id: string;
  destination: string;
  attempts: number;
  subject: string;
  body: string;
  attachments: { name: string; mime: string; base64: string }[];
};
class LocalFieldMail implements QuoteMessenger {
  async send(db: PoolClient, m: Envelope) {
    const failed = await simulatedMessagingFailure(db, m);
    if (failed) return failed;
    await db.query(
      'INSERT INTO fsm_hub_mail.field_mailbox(tenant_id,id,recipient,subject,body,attachments) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
      [
        m.tenantId,
        m.id,
        m.recipient,
        m.subject,
        m.body,
        JSON.stringify(
          m.files.map((f) => ({ name: f.name, mime: f.mime, base64: f.bytes.toString('base64') }))
        )
      ]
    );
    return { state: 'sent' as const, providerRef: 'local-field-' + m.id };
  }
}
async function authorized(db: PoolClient, t: string, m: Share) {
  const live = (
    await db.query<LiveRow>(
      `SELECT statement_timestamp() AS "asOf",statement_timestamp()+interval '5 minutes' AS "expiresAt",${memberPolicyColumns}
 FROM tenants t JOIN members m ON m.tenant_id=t.id WHERE t.id=$1 AND m.id=$2 AND m.state='active'`,
      [t, m.requested_by]
    )
  ).rows[0];
  if (!live || live.access !== 'open') return false;
  const ctx = {
    actor: { tenantId: t, memberId: m.requested_by, roleKey: live.role },
    policy: {
      ...policyFromMemberRow(live, t, m.requested_by, 'authenticated_service', true),
      transaction: db
    }
  };
  const parent = { kind: m.parent_kind, id: m.parent_id };
  try {
    const b = await fieldParent(db, ctx, parent);
    if (b.clientId !== m.client_id) return false;
    if (m.kind === 'asset') {
      const row = (
        await db.query<{ origin_key: string }>(
          'SELECT origin_key FROM library_share_sources WHERE tenant_id=$1 AND id=$2 AND asset_id=$3',
          [t, m.id, m.document_id]
        )
      ).rows[0];
      if (!row) return false;
      const r = await libraryOrigin(db, t, m.document_id, row.origin_key, mediaEmbeddings().revision);
      if (r.parentKind !== parent.kind || r.parentId !== parent.id || r.clientId !== m.client_id)
        return false;
      await authorizeLibraryOrigin(db, ctx, r, 'AP-108', 'write');
      return (await permittedLibraryRecipients(db, ctx, r)).some(
        (c) => c.id === m.contact_id && c.email === m.destination
      );
    } else if (m.kind === 'checklist') {
      const p = await authorizeChecklistExport(db, ctx, m.document_id);
      if (p.kind !== parent.kind || p.id !== parent.id) return false;
    } else if (m.kind === 'note') {
      fieldDecision(b, 'OPS068');
      if (
        !(
          await db.query(
            'SELECT FROM note_links WHERE tenant_id=$1 AND note_id=$2 AND record_kind=$3 AND record_id=$4',
            [t, m.document_id, parent.kind, parent.id]
          )
        ).rowCount
      )
        return false;
    } else {
      fieldDecision(b, 'OPS080', 'read');
      if (
        parent.kind !== 'job' ||
        !(
          await db.query('SELECT FROM chemical_applications WHERE tenant_id=$1 AND id=$2 AND job_id=$3', [
            t,
            m.document_id,
            parent.id
          ])
        ).rowCount
      )
        return false;
    }
    return (await fieldRecipients(db, ctx, parent)).some(
      (r) => r.id === m.contact_id && r.email === m.destination
    );
  } catch (e) {
    if (['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) return false;
    throw e;
  }
}
/** The provider idempotency key survives acknowledgement loss. Wait no longer than the provider's deduplication window. */
export async function drainFieldShare(pool: Pool, t: string, adapter?: QuoteMessenger) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const row = (
      await db.query<Share>(
        "SELECT * FROM field_share_deliveries WHERE tenant_id=$1 AND state='pending' AND next_attempt<=now() ORDER BY next_attempt,id LIMIT 1 FOR UPDATE SKIP LOCKED",
        [t]
      )
    ).rows[0];
    if (!row) {
      await db.query('COMMIT');
      return false;
    }
    if (!(await authorized(db, t, row))) {
      await db.query("UPDATE field_share_deliveries SET state='cancelled' WHERE tenant_id=$1 AND id=$2", [
        t,
        row.id
      ]);
    } else {
      // Resend retains idempotency receipts for 24h. An old send without an acknowledgement requires reconciliation.
      const expired = (
        await db.query(
          "SELECT FROM field_share_deliveries WHERE tenant_id=$1 AND id=$2 AND created_at<now()-interval '23 hours'",
          [t, row.id]
        )
      ).rowCount;
      const messenger =
        adapter ??
        ((process.env.FSM_QUOTE_MESSAGES_MODE ?? 'simulator') === 'production'
          ? new ProductionQuoteMessenger()
          : new LocalFieldMail());
      const result = expired
        ? { state: 'rejected' as const, code: 'receipt_window_expired' }
        : !quoteSenderAvailable(t, 'email')
          ? { state: 'rejected' as const, code: 'sender_unavailable' }
          : await messenger.send(db, {
              tenantId: t,
              id: row.id,
              channel: 'email',
              recipient: row.destination,
              subject: row.subject,
              body: row.body,
              files: row.attachments.map((f) => ({
                name: f.name,
                mime: f.mime,
                bytes: Buffer.from(f.base64, 'base64')
              }))
            });
      const state =
        result.state === 'sent'
          ? 'delivered'
          : result.state === 'retryable' && row.attempts < 5
            ? 'pending'
            : 'failed';
      await db.query(
        `UPDATE field_share_deliveries SET state=$3,attempts=attempts+1,delivered_at=CASE WHEN $3='delivered' THEN now() END,provider_receipt=$4,next_attempt=now()+make_interval(secs=>10*power(2,attempts)::int) WHERE tenant_id=$1 AND id=$2`,
        [t, row.id, state, result.state === 'sent' ? result.providerRef : result.code]
      );
      if (state === 'delivered' && row.kind === 'treatment')
        await db.query(
          'UPDATE chemical_applications SET client_emailed_at=now() WHERE tenant_id=$1 AND id=$2',
          [t, row.document_id]
        );
    }
    await db.query('COMMIT');
    return true;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
