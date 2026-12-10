import { pendingProcessorDebits } from './processor-funds.ts';
import { estimatedSettlementDate } from './settlement-calendar.ts';
import type { PoolClient } from 'pg';
import { instantPayoutRail, instantPayoutFeeBps, payoutFee } from '../../connectors/src/instant-payouts.ts';
import type { Settlement } from '../../connectors/src/settlements.ts';
import { authorize, grantedScope, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { getGateway, type Gateway } from './processor-settlement.ts';
import { fail, workspaceTarget } from './accounting-access.ts';
import { emitMoneyEvent, financeTenant, id, money, postJournal } from './financial-ledger.ts';

function check(p: TrustedPolicyContext, feature: string, instant: boolean) {
  const binding = {
    ...p,
    evidence: {
      ...p.evidence,
      processor: { active: true, capabilities: ['online' as const] },
      payment: { instantEligible: instant, postedImmutable: true, transitionAllowed: true },
      transition: { expected: 'current', current: 'current', permitted: true },
    },
  };
  const r = authorize(binding, {
    featureId: feature,
    operation: feature === 'FIN-070' ? 'read' : 'write',
    surface: 'api',
    target: workspaceTarget(p),
  });
  if (!r.allowed || !grantedScope(p.grants, 'pricing', 'read'))
    fail('FORBIDDEN', 'Payout access is unavailable.');
}
async function context(db: PoolClient, p: TrustedPolicyContext) {
  const g = await getGateway(db, p.account.id);
  check(p, 'FIN-070', false);
  const settings = (
    await db.query<{ currency: string; configured: boolean }>(
      "SELECT t.currency,coalesce(g.risk_parameters->>'instant_payout_fee_bps','')=$3::text configured FROM payment_gateways g JOIN tenants t ON t.id=g.tenant_id WHERE g.tenant_id=$1 AND g.id=$2",
      [g.tenantId, g.id, instantPayoutFeeBps()]
    )
  ).rows[0];
  const available =
    ['US', 'CA'].includes(g.country) && (g.credentialRef.startsWith('simulator:') || settings.configured);
  let cards = available ? await instantPayoutRail(g).debitCards(db, g, settings.currency) : [];
  if (cards.length) {
    const holds = await pendingProcessorDebits(db, g, settings.currency);
    // The local adapter includes its pending payout reservations; Stripe's net-available
    // balance already reflects transmitted payouts. Both need outstanding refund holds.
    const held = holds.refunds + (g.credentialRef.startsWith('simulator:') ? 0n : holds.outbound);
    cards = cards
      .map((card) => ({ ...card, limitMinor: String(BigInt(card.limitMinor) - held) }))
      .filter((card) => BigInt(card.limitMinor) > 0n);
  }
  return { g, currency: settings.currency, cards, configured: settings.configured };
}
export async function payoutWorkspace(db: PoolClient, p: TrustedPolicyContext) {
  const { g, currency, cards, configured } = await context(db, p),
    t = p.account.id;
  const pending = (
    await db.query(
      `SELECT pay.id AS "paymentId",pay.method,pay.currency,pay.principal_minor::text AS principal,
   (pay.received_at AT TIME ZONE a.timezone)::date::text AS "receivedOn",
   CASE WHEN pay.method IN('card','online_card','tap_to_pay','tap','reader','apple_pay','google_pay') OR (at.channel='autopay' AND pm.type='card') THEN
     CASE WHEN EXISTS(SELECT FROM payouts prior WHERE prior.tenant_id=pay.tenant_id AND prior.gateway_id=gw.id AND prior.state='paid' AND prior.speed='standard' AND prior.arrival_on < (pay.received_at AT TIME ZONE a.timezone)::date)
     THEN 2 WHEN gw.risk_parameters->>'initial_card_payout_business_days'='4' THEN 4 ELSE 5 END END AS "windowDays"
   FROM payments pay JOIN tenants a ON a.id=pay.tenant_id
   LEFT JOIN payment_attempts at ON(at.tenant_id,at.id)=(pay.tenant_id,pay.attempt_id)
   LEFT JOIN payment_methods pm ON(pm.tenant_id,pm.id)=(at.tenant_id,at.method_id)
   LEFT JOIN processor_deposit_orders od ON(od.tenant_id,od.payment_id)=(pay.tenant_id,pay.id)
   JOIN payment_gateways gw ON gw.tenant_id=pay.tenant_id AND gw.id=coalesce(at.gateway_id,od.gateway_id)
   WHERE pay.tenant_id=$1 AND gw.id=$2 AND NOT EXISTS(SELECT FROM payout_components pc JOIN payouts pd ON(pd.tenant_id,pd.id)=(pc.tenant_id,pc.payout_id)
   WHERE pc.tenant_id=pay.tenant_id AND pc.payment_id=pay.id AND pd.state='paid') ORDER BY pay.received_at DESC,pay.id LIMIT 250`,
      [t, g.id]
    )
  ).rows;
  const orders = (
    await db.query(
      `SELECT id,provider_ref AS reference,state,net_minor::text AS "netMinor",quoted_fee_minor::text AS "quotedFeeMinor",
 actual_fee_minor::text AS "actualFeeMinor",arrival_on::text AS "arrivalOn",currency FROM instant_payout_orders WHERE tenant_id=$1 AND gateway_id=$2 ORDER BY requested_at DESC LIMIT 100`,
      [t, g.id]
    )
  ).rows;
  let eligible = false;
  try {
    check(p, 'FIN-071', cards.length > 0);
    eligible = true;
  } catch (e) {
    if ((e as { code?: string }).code !== 'FORBIDDEN') throw e;
  }
  return {
    currency,
    instantPayoutFeeBps: instantPayoutFeeBps(),
    cards: eligible ? cards : [],
    pending: pending.map(({ windowDays, ...payment }) => ({
      ...payment,
      estimatedOn: estimatedSettlementDate(g.country, payment.receivedOn, windowDays),
    })),
    orders,
    canConfirmPricing:
      !configured &&
      !g.credentialRef.startsWith('simulator:') &&
      ['US', 'CA'].includes(g.country) &&
      ['owner', 'admin'].includes(p.principal.role ?? '') &&
      grantedScope(p.grants, 'settings', 'configure') === 'all',
  };
}
export async function confirmInstantPricing(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; acknowledge: boolean }
) {
  const t = p.account.id,
    member = p.principal.memberId;
  if (
    !member ||
    !['owner', 'admin'].includes(p.principal.role ?? '') ||
    grantedScope(p.grants, 'settings', 'configure') !== 'all'
  )
    fail('FORBIDDEN', 'Live administrator access is required.');
  if (i.acknowledge !== true) fail('INVALID_INPUT', 'Confirm the connected platform pricing configuration.');
  await financeTenant(db, t);
  const g = await getGateway(db, t);
  check(p, 'FIN-070', false);
  if (!['US', 'CA'].includes(g.country) || g.credentialRef.startsWith('simulator:'))
    fail('INVALID_INPUT', 'Choose a live US or Canadian connected account.');
  const key = id(i.commandId);
  const old = (
    await db.query(
      "SELECT actor_id,object_id FROM audit_events WHERE tenant_id=$1 AND request_id=$2 AND event_type='payout.pricing_confirmed'",
      [t, key]
    )
  ).rows[0];
  if (old) {
    if (old.actor_id !== member || old.object_id !== g.id)
      fail('CONFLICT', 'Confirmation command already used.');
    return true;
  }
  await db.query(
    "UPDATE payment_gateways SET risk_parameters=jsonb_set(risk_parameters,'{instant_payout_fee_bps}',to_jsonb($3::integer),true) WHERE tenant_id=$1 AND id=$2",
    [t, g.id, instantPayoutFeeBps()]
  );
  await db.query(
    "INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,$2,'member','payout.pricing_confirmed','payment_gateway',$3,jsonb_build_object('instantPayoutBps',$5::integer),$4)",
    [t, member, g.id, key, instantPayoutFeeBps()]
  );
  return true;
}
export async function reserveInstantPayout(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { commandId: string; amountMinor: string; currency: string; destination: string }
) {
  const t = p.account.id,
    key = id(i.commandId),
    net = money(i.amountMinor, true),
    fee = payoutFee(net),
    actor = p.principal.memberId ?? fail('FORBIDDEN', 'Staff authorization required.');
  await financeTenant(db, t);
  const g = await getGateway(db, t);
  const old = (await db.query('SELECT * FROM instant_payout_orders WHERE tenant_id=$1 AND id=$2', [t, key]))
    .rows[0];
  if (old) {
    if (
      old.member_id !== actor ||
      old.gateway_id !== g.id ||
      old.destination !== i.destination ||
      old.net_minor !== net.toString() ||
      old.currency !== i.currency
    )
      fail('CONFLICT', 'This payout command identifies a different request.');
    check(p, 'FIN-071', true);
    return {
      id: key,
      reference: old.provider_ref,
      state: old.state,
      netMinor: old.net_minor,
      feeMinor: old.quoted_fee_minor,
      arrivalOn: old.arrival_on
        ? String(old.arrival_on instanceof Date ? old.arrival_on.toISOString().slice(0, 10) : old.arrival_on)
        : null,
    };
  }
  const { currency, cards } = await context(db, p),
    card = cards.find((c) => c.destination === i.destination);
  check(p, 'FIN-071', !!card);
  if (currency !== i.currency || !card || net > BigInt(card.limitMinor))
    fail('INVALID_INPUT', 'Amount exceeds the eligible debit card limit.');
  await db.query(
    `INSERT INTO instant_payout_orders(tenant_id,id,gateway_id,member_id,destination,currency,net_minor,quoted_fee_minor,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'queued')`,
    [t, key, g.id, actor, i.destination, currency, String(net), String(fee)]
  );
  return {
    id: key,
    reference: null,
    state: 'queued',
    netMinor: String(net),
    feeMinor: String(fee),
    arrivalOn: null,
  };
}
export async function submitReservedPayout(db: PoolClient, p: TrustedPolicyContext, commandId: string) {
  const t = p.account.id,
    key = id(commandId);
  await financeTenant(db, t);
  const local = (
    await db.query(
      'SELECT *,arrival_on::text AS arrival FROM instant_payout_orders WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
      [t, key]
    )
  ).rows[0];
  if (!local || local.member_id !== p.principal.memberId)
    fail('FORBIDDEN', 'The payout request belongs to another operator.');
  check(p, 'FIN-071', true);
  const output = (r: { provider_ref: string | null; state: string; arrival: string | null }) => ({
    id: key,
    reference: r.provider_ref,
    state: r.state,
    netMinor: local.net_minor,
    feeMinor: local.quoted_fee_minor,
    arrivalOn: r.arrival,
  });
  if (local.state !== 'queued') return output(local);
  // Provider idempotency records have a limited retention period. An ambiguous older
  // submission must be reconciled before another remote transfer may be initiated.
  if (Date.now() - local.requested_at.getTime() >= 23 * 3600000) {
    await db.query("UPDATE instant_payout_orders SET state='needs_review' WHERE tenant_id=$1 AND id=$2", [
      t,
      key,
    ]);
    return output({ ...local, state: 'needs_review' });
  }
  const g = await getGateway(db, t, local.gateway_id);
  if (!g.enabled || !['US', 'CA'].includes(g.country))
    fail('FORBIDDEN', 'The payout gateway is no longer authorized.');
  const confirmation = await instantPayoutRail(g).submit(db, g, {
    commandId: key,
    currency: local.currency,
    destination: local.destination,
    netMinor: local.net_minor,
    feeMinor: local.quoted_fee_minor,
  });
  await db.query(
    "UPDATE instant_payout_orders SET provider_ref=$3,arrival_on=$4,state='pending' WHERE tenant_id=$1 AND id=$2",
    [t, key, confirmation.ref, confirmation.arrival]
  );
  return output({ provider_ref: confirmation.ref, state: 'pending', arrival: confirmation.arrival });
}
export async function postInstantPayout(
  db: PoolClient,
  g: Gateway,
  f: Extract<Settlement, { kind: 'payout' }>
) {
  const o = f.order!;
  const t = g.tenantId,
    local = (
      await db.query(
        'SELECT * FROM instant_payout_orders WHERE tenant_id=$1 AND id=$2 AND gateway_id=$3 FOR UPDATE',
        [t, id(o.id), g.id]
      )
    ).rows[0];
  if (
    !local ||
    (local.provider_ref && local.provider_ref !== f.id) ||
    local.net_minor !== f.net ||
    local.destination !== o.destination ||
    local.currency !== f.currency
  )
    fail('CONFLICT', 'Instant payout does not match the original destination, amount and currency.');
  if (!local.provider_ref)
    await db.query('UPDATE instant_payout_orders SET provider_ref=$3 WHERE tenant_id=$1 AND id=$2', [
      t,
      local.id,
      f.id,
    ]);
  if (local.state === 'paid' && o.status === 'paid' && BigInt(local.actual_fee_minor) !== BigInt(o.fee))
    fail('CONFLICT', 'The processor fee differs from the posted payout.');
  if (local.state === o.status || ['reversed', 'failed', 'cancelled'].includes(local.state)) return;
  const net = money(f.net, true),
    fee = money(o.fee),
    paid = o.status === 'paid';
  if (!paid && ['queued', 'pending', 'needs_review'].includes(local.state)) {
    await db.query('UPDATE instant_payout_orders SET state=$3 WHERE tenant_id=$1 AND id=$2', [
      t,
      local.id,
      o.status,
    ]);
    return;
  }
  const settled = (
    await db.query('SELECT entry_id,instant_fee_minor FROM payouts WHERE tenant_id=$1 AND id=$2', [
      t,
      local.id,
    ])
  ).rows[0];
  const originalFee = paid ? fee : BigInt(settled.instant_fee_minor),
    multiplier = paid ? 1n : -1n;
  const event = paid ? 'payout.paid' : 'payout.reversed';
  const entry = await postJournal(db, {
    tenantId: t,
    key: event + '/' + g.id + '/' + f.id,
    document: 'payout/' + local.id,
    event,
    date: f.day,
    externalSettlement: true,
    currency: f.currency,
    memo: 'Instant payout ' + f.id,
    reversalOf: paid ? undefined : settled.entry_id,
    lines: [
      { account: 'settlement_bank', amount: multiplier * net },
      { account: 'processor_fees', amount: multiplier * originalFee },
      { account: 'processor_clearing', amount: -multiplier * (net + originalFee) },
    ],
  });
  if (paid) {
    await db.query(
      "INSERT INTO payouts(tenant_id,id,gateway_id,provider_ref,speed,currency,net_minor,instant_fee_minor,arrival_on,state,entry_id) VALUES($1,$2,$3,$4,'instant',$5,$6,$7,$8,'paid',$9)",
      [t, local.id, g.id, f.id, f.currency, f.net, o.fee, f.day, entry]
    );
    if (fee > 0n)
      await db.query(
        "INSERT INTO payout_components(tenant_id,payout_id,kind,amount_minor,provider_balance_ref) VALUES($1,$2,'instant_fee',$3,$4)",
        [t, local.id, String(-fee), f.id]
      );
    await db.query(
      'UPDATE instant_payout_orders SET state=$3,actual_fee_minor=$4,arrival_on=$5 WHERE tenant_id=$1 AND id=$2',
      [t, local.id, 'paid', o.fee, f.day]
    );
  } else {
    await db.query("UPDATE payouts SET state='failed' WHERE tenant_id=$1 AND id=$2", [t, local.id]);
    await db.query("UPDATE instant_payout_orders SET state='reversed' WHERE tenant_id=$1 AND id=$2", [
      t,
      local.id,
    ]);
  }
  await emitMoneyEvent(db, t, event, 'payout', local.id, paid ? 1 : 2, {
    payoutId: local.id,
    netMinor: f.net,
    currency: f.currency,
    journalId: entry,
  });
}
