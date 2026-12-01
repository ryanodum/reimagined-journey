import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { DisputeMovement, DisputeState, Settlement } from '../../connectors/src/settlements.ts';
import { fail } from './accounting-access.ts';
import { postJournal, type Posting } from './financial-ledger.ts';
import type { Gateway } from './processor-settlement.ts';

type Dispute = Extract<Settlement, { kind: 'dispute' }>;
const isInquiry = (state: DisputeState) => state.startsWith('inquiry_');
const finalStates: ReadonlySet<DisputeState> = new Set(['won', 'lost', 'withdrawn', 'prevented']);

function advance(previous: DisputeState | undefined, incoming: DisputeState, amountReturned: boolean) {
  if (!previous || previous === incoming) return { state: incoming, review: null };
  if (isInquiry(previous)) {
    if (previous === 'inquiry_closed' && isInquiry(incoming)) return { state: previous, review: null };
    if (previous === 'inquiry_submitted' && incoming === 'inquiry_needs_response')
      return { state: previous, review: null };
    return { state: incoming, review: null };
  }
  if (isInquiry(incoming)) return { state: previous, review: null };
  if (finalStates.has(previous)) {
    // An issuer can award a late win; released funds corroborate the changed result.
    if (previous === 'lost' && incoming === 'won' && amountReturned) return { state: incoming, review: null };
    return {
      state: previous,
      review: finalStates.has(incoming)
        ? 'The processor reported differing final dispute decisions. Review the provider case.'
        : null,
    };
  }
  return {
    state: previous === 'submitted' && incoming === 'needs_response' ? previous : incoming,
    review: null,
  };
}

export function simulatedDisputeMovements(
  ref: string,
  state: DisputeState,
  amount: string,
  fee: string,
  day: string,
  previous: DisputeMovement[],
) {
  const result = [...previous];
  if (
    !isInquiry(state) &&
    !['prevented', 'withdrawn'].includes(state) &&
    !result.some((m) => BigInt(m.amount) < 0n)
  )
    result.push({ ref: 'txn_hold_' + ref, amount: '-' + amount, fee, day });
  if (state === 'won' && !result.some((m) => BigInt(m.amount) > 0n))
    result.push({ ref: 'txn_release_' + ref, amount, fee: '0', day });
  return result;
}

export async function knownDisputeMovements(db: PoolClient, tenant: string, id: string) {
  return (
    await db.query<DisputeMovement>(
      `SELECT provider_ref AS ref,gross_minor::text AS amount,fee_minor::text AS fee,source_day::text AS day
     FROM processor_dispute_movements WHERE tenant_id=$1 AND dispute_id=$2 ORDER BY source_day,provider_ref`,
      [tenant, id],
    )
  ).rows;
}

export async function applyDispute(
  db: PoolClient,
  gateway: Gateway,
  f: Dispute,
  payment: { id: string; principal_minor: string; tip_minor: string },
  eventId: string,
) {
  const tenant = gateway.tenantId;
  const principal = BigInt(f.amount);
  if (principal <= 0n || principal > BigInt(payment.principal_minor) + BigInt(payment.tip_minor))
    return fail('CONFLICT', 'Disputed amount exceeds its source payment.');
  const old = (
    await db.query('SELECT * FROM payment_disputes WHERE tenant_id=$1 AND provider_ref=$2 FOR UPDATE', [
      tenant,
      f.id,
    ])
  ).rows[0];
  if (old && (old.payment_id !== payment.id || BigInt(old.amount_minor) !== principal))
    return fail('CONFLICT', 'Dispute changed the original payment or disputed principal.');
  const disputeId = old?.id ?? randomUUID();
  const prior = await knownDisputeMovements(db, tenant, disputeId);
  const movements =
    f.movements ??
    (gateway.credentialRef.startsWith('simulator:')
      ? simulatedDisputeMovements(f.id, f.state, f.amount, f.fee, f.day, prior)
      : undefined);
  if (!movements) return fail('CONFLICT', 'A confirmed balance transaction history is required.');
  if (!old)
    await db.query(
      `INSERT INTO payment_disputes(tenant_id,id,payment_id,provider_ref,state,amount_minor,fee_minor,evidence_due_at)
       VALUES($1,$2,$3,$4,$5,$6,0,$7)`,
      [tenant, disputeId, payment.id, f.id, f.state, f.amount, f.due],
    );
  const journal = (key: string, event: string, date: string, lines: Posting[], reversalOf?: string) =>
    postJournal(db, {
      tenantId: tenant,
      key: 'processor/' + gateway.id + '/' + key,
      document: 'payment/' + payment.id,
      event,
      date,
      currency: f.currency,
      memo: event.replaceAll('.', ' '),
      externalSettlement: true,
      lines,
      reversalOf,
    });
  if (old?.ledger_basis === 'legacy') {
    // Earlier releases booked the disputed amount from status alone, including inquiries.
    // Undo only this case's own known legacy postings before reconstructing verified movements.
    const oldKeys = ['opened', 'won', 'lost'].map(
      (stage) => 'processor/' + gateway.id + '/dispute.' + stage + '/' + f.id,
    );
    const legacy = (
      await db.query(
        `SELECT j.id FROM journal_entries j WHERE j.tenant_id=$1 AND j.posted AND j.document_key=$2
       AND (j.id=$3 OR j.idempotency_key=ANY($4::text[]))
       AND NOT EXISTS(SELECT FROM journal_entries r WHERE r.tenant_id=j.tenant_id AND r.reversal_of=j.id AND r.posted)
       ORDER BY j.created_at DESC,j.id`,
        [tenant, 'payment/' + payment.id, old.entry_id, oldKeys],
      )
    ).rows;
    for (const previous of legacy) {
      const lines = (
        await db.query<{ account: Posting['account']; delta: string }>(
          `SELECT a.control_role AS account,(l.credit_minor-l.debit_minor)::text AS delta
         FROM journal_lines l JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id)
         WHERE l.tenant_id=$1 AND l.entry_id=$2 ORDER BY l.sequence`,
          [tenant, previous.id],
        )
      ).rows.map((line) => ({ account: line.account, amount: BigInt(line.delta) }));
      await journal(
        'dispute.legacy_correction/' + previous.id,
        'dispute.legacy_correction',
        f.day,
        lines,
        previous.id,
      );
    }
    if (isInquiry(f.state))
      await db.query(
        "UPDATE processor_dispute_submissions SET stage='inquiry' WHERE tenant_id=$1 AND dispute_id=$2 AND stage='dispute'",
        [tenant, disputeId],
      );
  }
  for (const movement of movements) {
    if (
      !movement.ref ||
      movement.ref.length > 255 ||
      !/^-?\d{1,18}$/.test(movement.amount) ||
      !/^-?\d{1,18}$/.test(movement.fee)
    )
      return fail('INVALID_INPUT', 'Invalid dispute balance transaction.');
    const gross = BigInt(movement.amount),
      fee = BigInt(movement.fee);
    const existing = (
      await db.query(
        'SELECT dispute_id,gross_minor,fee_minor,source_day::text AS day FROM processor_dispute_movements WHERE tenant_id=$1 AND gateway_id=$2 AND provider_ref=$3',
        [tenant, gateway.id, movement.ref],
      )
    ).rows[0];
    if (existing) {
      if (
        existing.dispute_id !== disputeId ||
        BigInt(existing.gross_minor) !== gross ||
        BigInt(existing.fee_minor) !== fee ||
        existing.day !== movement.day
      )
        return fail('CONFLICT', 'A dispute balance transaction changed its case, amount, fee or date.');
      continue;
    }
    const event =
      gross < 0n
        ? 'dispute.opened'
        : gross > 0n
          ? f.state === 'won'
            ? 'dispute.won'
            : 'dispute.reinstated'
          : 'dispute.fee';
    const entry =
      gross || fee
        ? await journal('dispute.movement/' + movement.ref, event, movement.day, [
            { account: 'processor_clearing', amount: gross - fee },
            { account: 'disputed_funds', amount: -gross },
            { account: 'processor_fees', amount: fee },
          ])
        : null;
    await db.query(
      `INSERT INTO processor_dispute_movements(tenant_id,gateway_id,dispute_id,provider_ref,gross_minor,fee_minor,source_day,entry_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [tenant, gateway.id, disputeId, movement.ref, gross.toString(), fee.toString(), movement.day, entry],
    );
  }
  const totals = (
    await db.query<{ held: string; fee: string; returned: boolean }>(
      `SELECT COALESCE(-sum(gross_minor),0)::text AS held,COALESCE(sum(fee_minor),0)::text AS fee,
        COALESCE(bool_or(gross_minor>0),false) AS returned FROM processor_dispute_movements WHERE tenant_id=$1 AND dispute_id=$2`,
      [tenant, disputeId],
    )
  ).rows[0]!;
  const priorState =
    old?.ledger_basis === 'legacy' && isInquiry(f.state) && !finalStates.has(old.state)
      ? old.state === 'submitted'
        ? 'inquiry_submitted'
        : undefined
      : old?.state;
  const next = advance(priorState, f.state, totals.returned);
  const held = BigInt(totals.held);
  const loss = next.state === 'lost' && held > 0n ? held : 0n;
  const delta = loss - BigInt(old?.loss_minor ?? 0);
  if (delta)
    await journal('dispute.loss/' + f.id + '/' + eventId, 'dispute.loss', f.day, [
      { account: 'bad_debt_expense', amount: delta },
      { account: 'disputed_funds', amount: -delta },
    ]);
  const anomaly =
    held < 0n || held > principal
      ? 'Dispute balance transactions exceed the expected principal. Reconcile the provider statement.'
      : null;
  await db.query(
    `UPDATE payment_disputes SET state=$3,loss_minor=$4,fee_minor=greatest($5::bigint,0),ledger_basis='movements',
      entry_id=coalesce(entry_id,(SELECT m.entry_id FROM processor_dispute_movements m WHERE m.tenant_id=$1 AND m.dispute_id=$2 AND m.gross_minor<0 ORDER BY m.source_day,m.provider_ref LIMIT 1)),
      evidence_due_at=CASE WHEN $3=$6 THEN $7 ELSE evidence_due_at END,review_message=coalesce($8,review_message)
     WHERE tenant_id=$1 AND id=$2`,
    [tenant, disputeId, next.state, loss.toString(), totals.fee, f.state, f.due, anomaly ?? next.review],
  );
}
