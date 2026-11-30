import { randomUUID } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import {
  expenseExtractor,
  type ExpenseDocumentExtractor,
  type ExpenseFile,
} from '../../../packages/connectors/src/expense-ocr.ts';
import { delegatedExpenseAuthority } from '../../../packages/domains/src/expense-delegation.ts';
import { checkUpload } from '../../../packages/domains/src/expense-upload.ts';
import type { ExtractedExpense, ReceiptChannel } from '../../../packages/contracts/src/expense-intake.ts';
type Claim = {
  id: string;
  submission_id: string;
  ordinal: number;
  member_id: string;
  channel: ReceiptChannel;
  job_hint_id: string | null;
  currency: string;
  attempts: number;
};
async function scoped<T>(pool: Pool, t: string, work: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const value = await work(db);
    await db.query('COMMIT');
    return value;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
async function eligible(db: PoolClient, t: string, claim: Claim) {
  const c = await delegatedExpenseAuthority(db, t, claim.member_id, claim.submission_id);
  checkUpload(c, 'auto', claim.channel);
}
async function matchJob(db: PoolClient, t: string, f: ExtractedExpense, hint: string | null) {
  const numbers = new Set(f.jobNumbers);
  if (f.poReference && /^(?:JOB[- #]*)?\d{1,18}$/i.test(f.poReference))
    numbers.add(f.poReference.replace(/^JOB[- #]*/i, ''));
  const refs = await db.query<{ id: string; why: string }>(
    `SELECT id,'Job number' why FROM jobs WHERE tenant_id=$1 AND job_number::text=ANY($2::text[]) UNION ALL SELECT job_id id,'Purchase order' why FROM purchase_orders WHERE tenant_id=$1 AND job_id IS NOT NULL AND lower(number)=lower($3)`,
    [t, [...numbers], f.poReference],
  );
  const ids = [...new Set(refs.rows.map((r) => r.id))];
  if (ids.length > 1) return { id: null, reason: 'Several jobs match. Choose the correct job.' };
  return {
    id: ids[0] ?? hint,
    reason: ids.length
      ? (refs.rows.find((r) => r.why === 'Purchase order')?.why ?? 'Job number')
      : hint
        ? 'Upload job'
        : null,
  };
}
export async function drainExpenseOcr(pool: Pool, t: string, extractor?: ExpenseDocumentExtractor) {
  const lease = randomUUID();
  const claim = await scoped(pool, t, async (db) => {
    const r = (
      await db.query<Claim>(
        `SELECT d.id,d.submission_id,d.ordinal,s.member_id,s.channel,s.job_hint_id,a.currency,d.attempts FROM ocr_documents d JOIN ocr_submissions s ON(s.tenant_id,s.id)=(d.tenant_id,d.submission_id) JOIN tenants a ON a.id=d.tenant_id WHERE d.tenant_id=$1 AND d.state='queued' AND s.sealed_at IS NOT NULL AND d.due_at<=now() AND coalesce(d.claimed_until,'-infinity')<=now() ORDER BY d.due_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`,
        [t],
      )
    ).rows[0];
    if (!r) return null;
    await db.query(
      "UPDATE ocr_documents SET claim_id=$3,claimed_until=now()+interval '20 minutes',attempts=attempts+1 WHERE tenant_id=$1 AND id=$2",
      [t, r.id, lease],
    );
    return r;
  });
  if (!claim) return false;
  const dir = await mkdtemp(join(tmpdir(), 'fsm-receipts-'));
  try {
    const files = await scoped(pool, t, async (db) => {
      await eligible(db, t, claim);
      const slots = (
        await db.query<{ asset_id: string; mime: string; size: number }>(
          `SELECT asset_id,mime,expected_bytes::int size FROM expense_file_slots WHERE tenant_id=$1 AND batch_id=$2 AND ($3 OR ordinal=$4) ORDER BY ordinal`,
          [t, claim.submission_id, ['job', 'mobile'].includes(claim.channel), claim.ordinal],
        )
      ).rows;
      const files: ExpenseFile[] = [];
      for (const slot of slots) {
        const path = join(dir, slot.asset_id),
          fd = await open(path, 'wx', 0o600);
        let length = 0;
        try {
          for (let seq = 0; length < slot.size; seq++) {
            const row = (
              await db.query<{ content: Buffer }>(
                'SELECT content FROM expense_file_chunks WHERE tenant_id=$1 AND asset_id=$2 AND seq=$3',
                [t, slot.asset_id, seq],
              )
            ).rows[0];
            if (!row) throw Error('Incomplete receipt source.');
            await fd.writeFile(row.content);
            length += row.content.length;
          }
        } finally {
          await fd.close();
        }
        files.push({ path, mime: slot.mime });
      }
      return files;
    });
    const adapter = extractor ?? expenseExtractor(),
      fields = await adapter.extract({
        files,
        type: ['mobile', 'job'].includes(claim.channel) ? 'receipt' : 'supplier_invoice',
        currency: claim.currency,
      });
    await scoped(pool, t, async (db) => {
      await eligible(db, t, claim);
      const match = await matchJob(db, t, fields, claim.job_hint_id);
      await db.query(
        `UPDATE ocr_documents SET state=$4,revision=revision+1,fields=$5,supplier=$6,invoice_reference=$7,po_reference=$8,document_date=$9,total_minor=$10,currency=$11,proposed_job_id=$12,confidence=$13,review_note=$14,match_reason=$15,extraction_provider=$16,claim_id=NULL,claimed_until=NULL
 WHERE tenant_id=$1 AND id=$2 AND claim_id=$3 AND state='queued'`,
        [
          t,
          claim.id,
          lease,
          fields.amountMinor && fields.date ? 'extracted' : 'needs_manual',
          fields,
          fields.supplier,
          fields.invoiceReference,
          fields.poReference,
          fields.date,
          fields.amountMinor,
          fields.currency,
          match.id,
          fields.confidence,
          fields.warnings.join(' ') || null,
          match.reason,
          adapter.provider,
        ],
      );
    });
  } catch (e) {
    const isRevoked = ['FORBIDDEN', 'NOT_FOUND'].includes((e as { code?: string }).code ?? '');
    const final = isRevoked || claim.attempts >= 2;
    await scoped(pool, t, async (db) => {
      await db.query(
        `UPDATE ocr_documents SET state=$4,review_note=$5,revision=revision+1,claimed_until=NULL,claim_id=NULL,due_at=now()+interval '60 seconds',last_error=$6 WHERE tenant_id=$1 AND id=$2 AND claim_id=$3`,
        [
          t,
          claim.id,
          lease,
          final ? 'needs_manual' : 'queued',
          final ? 'Review the original document and enter its fields.' : null,
          isRevoked ? 'authority_changed' : 'extraction_failed',
        ],
      );
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return true;
}
