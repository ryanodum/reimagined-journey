import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  activeAgreement,
  moneyPermit,
  tenantTarget,
  treasuryAvailable,
  validateCapitalAge,
} from './money-services-access.ts';
import {
  moneyRail,
  type Agreement,
  type Product,
  type CapitalQuote,
} from '../../connectors/src/money-services.ts';
import { jobTarget } from './jobs-access.ts';
import { financialCommand, financeTenant, id, day, money, bad, lost, conflict } from './financial-ledger.ts';
import { deny, type WorkContext } from './workforce-access.ts';
import { projectLines } from './financial-progress.ts';
import { priceInvoice, readInvoiceMoney, type IssueInput } from './financial-invoices.ts';
/** Monthly amortization, rounded once to the nearest minor unit. */
export function estimateFinancingOptions(amountMinor: string, currency: string, tenantEnabled: boolean) {
  const principal = BigInt(amountMinor);
  const eligible = tenantEnabled && currency === 'USD' && principal >= 50000n && principal <= 6500000n;
  const plans = eligible ? [[6, 0], [12, 799], [36, 999]].map(([months, aprBps]) => {
    const n = BigInt(months), rate = BigInt(aprBps), base = 120000n;
    const growth = (base + rate) ** n;
    const numerator = rate ? principal * rate * growth : principal;
    const denominator = rate ? base * (growth - base ** n) : n;
    return { months, aprBps, monthlyMinor: ((numerator + denominator / 2n) / denominator).toString() };
  }) : [];
  return { eligible, minMinor: '50000', maxMinor: '6500000', plans };
}
export async function financingEnabled(db: PoolClient, tenant: string, client: string) {
  return (await db.query<{ enabled: boolean }>(`SELECT EXISTS(SELECT FROM financial_service_agreements a
    JOIN clients c ON c.tenant_id=a.tenant_id AND c.id=$2 AND c.kind='person'
    WHERE a.tenant_id=$1 AND a.product='wisetack' AND a.effective_at<=now()
    AND (a.expires_at IS NULL OR a.expires_at>now())) enabled`,[tenant,client])).rows[0].enabled;
}
export async function financeJob(db: PoolClient, t: string, jobId: string, when: string) {
  const row = (
    await db.query(
      `SELECT j.id,j.title,j.status,j.kind,j.client_id,j.property_id,c.kind AS client_kind
 FROM jobs j JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id) WHERE j.tenant_id=$1 AND j.id=$2`,
      [t, id(jobId)]
    )
  ).rows[0];
  if (!row) return lost('Job unavailable.');
  if (row.kind !== 'one_off' || row.client_kind !== 'person' || row.status === 'archived')
    return conflict('Consumer financing requires residential one-off work.');
  const input: IssueInput = {
    tenantId: t,
    clientId: row.client_id,
    jobId: row.id,
    propertyId: row.property_id,
    sourceKey: 'financing/' + row.id,
    issuedOn: when,
    dueOn: when,
    currency: 'USD',
    allowPartial: false,
    allowCard: false,
    allowAch: false,
    lines: await projectLines(db, t, row.id),
  };
  return { row, input, amount: (await priceInvoice(db, input)).total };
}
export async function requestConsumerFinancing(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; jobId: string; completionOn: string; residential: boolean }
) {
  const t = c.actor.tenantId,
    a = await activeAgreement(db, t, 'wisetack'),
    target = await jobTarget(db, t, id(i.jobId));
  await moneyPermit(db, c, a, 'FIN-075', target, true);
  return financialCommand(db, c, 'money.consumer.request', i, async () => {
    const region = await financeTenant(db, t);
    if (region.currency !== 'USD' || i.residential !== true)
      return bad('Confirm that the work is residential.');
    const due = day(i.completionOn);
    if (
      due < region.today ||
      !(await db.query('SELECT $1::date<=$2::date+90 AS ok', [due, region.today])).rows[0].ok
    )
      return bad('Financed work must be completed within 90 days.');
    const { row, amount } = await financeJob(db, t, i.jobId, region.today);
    if (amount < 50000n || amount > 6500000n)
      return bad('Consumer financing supports residential jobs from $500 through $65,000.');
    if (
      (
        await db.query(
          "SELECT FROM consumer_financing WHERE tenant_id=$1 AND job_id=$2 AND state NOT IN('expired','declined')",
          [t, row.id]
        )
      ).rowCount
    )
      return conflict('An active financing application already exists.');
    if (
      (
        await db.query(
          "SELECT FROM invoice_sources s JOIN invoices i ON(i.tenant_id,i.id)=(s.tenant_id,s.invoice_id) WHERE s.tenant_id=$1 AND s.job_id=$2 AND i.state<>'void'",
          [t, row.id]
        )
      ).rowCount
    )
      return conflict('This job already has an invoice. Review its balance before offering financing.');
    const loan = randomUUID(),
      res = await moneyRail(a).execute(db, a, i.commandId, {
        type: 'application',
        product: 'wisetack',
        localId: loan,
        amountMinor: amount.toString(),
        customerId: row.client_id,
        dueOn: due,
      });
    await db.query(
      "INSERT INTO consumer_financing(tenant_id,id,job_id,client_id,provider_ref,offer_minor,offered_on,planned_completion,state,application_href,requested_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'offered',$9,$10)",
      [
        t,
        loan,
        row.id,
        row.client_id,
        res.ref,
        amount.toString(),
        region.today,
        due,
        res.href ?? null,
        c.actor.memberId,
      ]
    );
    return { id: loan, ref: res.ref, href: res.href ?? null, amountMinor: amount.toString(), state: 'offered' };
  });
}
export async function saveCapitalOffer(db: PoolClient, t: string, q: CapitalQuote) {
  const principal = money(q.principalMinor, true),
    fee = money(q.feeMinor);
  if (
    fee < 0n ||
    !q.ref ||
    q.ref.length > 255 ||
    !['sales_linked', 'biweekly', 'provider_terms'].includes(q.repaymentMode)
  )
    return bad('Malformed lender offer.');
  return (
    (
      await db.query(
        `INSERT INTO funding_offers(tenant_id,provider,provider_ref,currency,principal_minor,fee_minor,repayment_mode,fixed_minor,sales_basis_points,expires_at,offer_href,terms_snapshot) VALUES($1,'capital',$2,'USD',$3,$4,$5,$6,$7,$8,$9,$10)
 ON CONFLICT(tenant_id,provider,provider_ref) DO UPDATE SET expires_at=EXCLUDED.expires_at,offer_href=EXCLUDED.offer_href WHERE funding_offers.principal_minor=EXCLUDED.principal_minor AND funding_offers.fee_minor=EXCLUDED.fee_minor AND funding_offers.repayment_mode=EXCLUDED.repayment_mode RETURNING id`,
        [
          t,
          q.ref,
          principal.toString(),
          fee.toString(),
          q.repaymentMode,
          q.fixedMinor ?? null,
          q.rateBps ?? null,
          q.expiresAt ?? null,
          q.href ?? null,
          JSON.stringify(q),
        ]
      )
    ).rows[0] ?? conflict('Changed financing terms require a new offer.')
  );
}
export async function refreshCapitalOffers(db: PoolClient, c: WorkContext, i: { commandId: string }) {
  const t = c.actor.tenantId,
    a = await activeAgreement(db, t, 'capital');
  await moneyPermit(db, c, a, 'FIN-077', tenantTarget(t), false);
  await validateCapitalAge(db, t);
  return financialCommand(db, c, 'money.capital.offers', i, async () => {
    const res = await moneyRail(a).execute(db, a, i.commandId, { type: 'capitalOffers' }),
      saved: string[] = [];
    for (const q of res.offers ?? []) saved.push((await saveCapitalOffer(db, t, q)).id);
    return { ids: saved };
  });
}
export async function acceptCapitalOffer(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; offerId: string; principalMinor: string; feeMinor: string; consent: boolean },
  stepped: boolean
) {
  const t = c.actor.tenantId,
    a = await activeAgreement(db, t, 'capital');
  if (!stepped || !i.consent) return deny();
  await moneyPermit(db, c, a, 'FIN-077', tenantTarget(t), false);
  await validateCapitalAge(db, t);
  return financialCommand(db, c, 'money.capital.accept', i, async () => {
    const offer = (
      await db.query(
        "SELECT * FROM funding_offers WHERE tenant_id=$1 AND id=$2 AND status='offered' AND (expires_at IS NULL OR expires_at>now()) FOR UPDATE",
        [t, id(i.offerId)]
      )
    ).rows[0];
    if (
      !offer ||
      BigInt(offer.principal_minor) !== money(i.principalMinor, true) ||
      BigInt(offer.fee_minor) !== money(i.feeMinor)
    )
      return conflict('Review the current lender offer and fee before accepting.');
    return moneyRail(a).execute(db, a, i.commandId, {
      type: 'capitalAccept',
      offerRef: offer.provider_ref,
      principalMinor: i.principalMinor,
    });
  });
}
export async function requestCapitalRepayment(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; offerId: string; amountMinor: string },
  stepped: boolean
) {
  const t = c.actor.tenantId,
    a = await activeAgreement(db, t, 'capital');
  return financialCommand(db, c, 'money.capital.repayment', i, async () => {
    const offer = (
      await db.query(
        "SELECT o.provider_ref,o.principal_minor+o.fee_minor-coalesce((SELECT sum(r.principal_minor+r.fee_minor) FROM funding_repayments r WHERE r.tenant_id=o.tenant_id AND r.offer_id=o.id),0) AS remaining FROM funding_offers o WHERE o.tenant_id=$1 AND o.id=$2 AND o.status='funded' FOR UPDATE OF o",
        [t, id(i.offerId)]
      )
    ).rows[0];
    if (!offer) return lost('An active, funded capital agreement is required.');
    await moneyPermit(db, c, a, 'FIN-078', tenantTarget(t), true, stepped);
    if (money(i.amountMinor, true) > BigInt(offer.remaining))
      return conflict('Repayment exceeds the open obligation.');
    return moneyRail(a).execute(db, a, i.commandId, {
      type: 'capitalRepay',
      offerRef: offer.provider_ref,
      amountMinor: i.amountMinor,
      kind: 'voluntary',
    });
  });
}
export async function requestTreasuryTransfer(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; accountId: string; destinationId: string; amountMinor: string },
  stepped: boolean
) {
  const t = c.actor.tenantId,
    a = await activeAgreement(db, t, 'treasury');
  await moneyPermit(db, c, a, 'FIN-079', tenantTarget(t), true, stepped);
  return financialCommand(db, c, 'money.treasury.transfer', i, async () => {
    const treasury = await treasuryAvailable(db, t, i.accountId);
    if (treasury.status !== 'active' || money(i.amountMinor, true) > BigInt(treasury.available))
      return conflict('The enrolled account has insufficient available funds.');
    const dest = (
      await db.query(
        'SELECT provider_ref FROM treasury_destinations WHERE tenant_id=$1 AND treasury_id=$2 AND id=$3 AND disabled_at IS NULL',
        [t, treasury.id, id(i.destinationId)]
      )
    ).rows[0];
    if (!dest) return lost('Select a verified destination belonging to this treasury account.');
    const out = await moneyRail(a).execute(db, a, i.commandId, {
      type: 'transfer',
      accountRef: treasury.provider_ref,
      destinationRef: dest.provider_ref,
      amountMinor: i.amountMinor,
    });
    return (
      await db.query(
        "INSERT INTO treasury_transfers(tenant_id,treasury_id,provider_ref,amount_minor,destination_id,state) VALUES($1,$2,$3,$4,$5,'pending') RETURNING id,state,provider_ref AS ref",
        [t, treasury.id, out.ref, i.amountMinor, i.destinationId]
      )
    ).rows[0];
  });
}
export async function issueSpendCard(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; cardholderId: string },
  stepped: boolean
) {
  const t = c.actor.tenantId,
    a = await activeAgreement(db, t, 'treasury');
  await moneyPermit(db, c, a, 'FIN-080', tenantTarget(t), true, stepped);
  return financialCommand(db, c, 'money.card.issue', i, async () => {
    const holder = (
      await db.query(
        `SELECT h.*,t.provider_ref AS account_ref,m.state FROM treasury_cardholders h JOIN treasury_accounts t ON(t.tenant_id,t.id)=(h.tenant_id,h.treasury_id) JOIN members m ON(m.tenant_id,m.id)=(h.tenant_id,h.member_id) WHERE h.tenant_id=$1 AND h.id=$2 AND t.status='active' AND m.state='active'`,
        [t, id(i.cardholderId)]
      )
    ).rows[0];
    if (!holder) return lost('An active, verified cardholder is required.');
    const result = await moneyRail(a).execute(db, a, i.commandId, {
      type: 'issueCard',
      accountRef: holder.account_ref,
      holderRef: holder.provider_ref,
      shippingName: holder.shipping_name,
      shippingAddress: holder.shipping_address,
    });
    if (!result.lastFour || !/^\d{4}$/.test(result.lastFour))
      return conflict('The issuer returned an incomplete card.');
    return (
      await db.query(
        'INSERT INTO spend_cards(tenant_id,treasury_id,holder_id,provider_ref,last_four,daily_limit_minor,monthly_limit_minor,atm_limit_minor,frozen) VALUES($1,$2,$3,$4,$5,1000000,5000000,0,true) RETURNING id,last_four AS "lastFour",frozen',
        [t, holder.treasury_id, holder.member_id, result.ref, result.lastFour]
      )
    ).rows[0];
  });
}
export async function setSpendCardControls(
  db: PoolClient,
  c: WorkContext,
  i: {
    commandId: string;
    cardId: string;
    dailyMinor: string;
    monthlyMinor: string;
    atmMinor: string;
    allowedCategories: string[];
    frozen: boolean;
  },
  stepped: boolean
) {
  const t = c.actor.tenantId,
    a = await activeAgreement(db, t, 'treasury');
  await moneyPermit(db, c, a, 'FIN-080', tenantTarget(t), true, stepped);
  return financialCommand(db, c, 'money.card.controls', i, async () => {
    const limits = [money(i.dailyMinor), money(i.monthlyMinor), money(i.atmMinor)];
    if (
      limits.some((x) => x < 0n) ||
      limits[0] > 1000000n ||
      limits[1] > 5000000n ||
      limits[2] > 30000n ||
      limits[0] > limits[1]
    )
      return bad('Card limits must fit the daily, monthly and ATM program limits.');
    const cats = [...new Set(i.allowedCategories)];
    if (cats.length > 80 || cats.some((x) => !/^([a-z][a-z_]{1,64}|[0-9]{4})$/.test(x)))
      return bad('Unknown spend category.');
    const card = (
      await db.query(
        "SELECT c.provider_ref FROM spend_cards c JOIN treasury_accounts t ON(t.tenant_id,t.id)=(c.tenant_id,c.treasury_id) WHERE c.tenant_id=$1 AND c.id=$2 AND t.status='active' FOR UPDATE OF c",
        [t, id(i.cardId)]
      )
    ).rows[0];
    if (!card) return lost('Active spend card unavailable.');
    await moneyRail(a).execute(db, a, i.commandId, {
      type: 'card',
      cardRef: card.provider_ref,
      dailyMinor: i.dailyMinor,
      monthlyMinor: i.monthlyMinor,
      frozen: i.frozen,
      allowedCategories: cats,
    });
    await db.query(
      'UPDATE spend_cards SET daily_limit_minor=$3,monthly_limit_minor=$4,atm_limit_minor=$5,allowed_mcc=$6,frozen=$7 WHERE tenant_id=$1 AND id=$2',
      [t, i.cardId, i.dailyMinor, i.monthlyMinor, i.atmMinor, cats, i.frozen]
    );
    return { id: i.cardId, frozen: i.frozen };
  });
}
export async function submitFundboxApplication(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; invoiceIds: string[]; consent: boolean }
) {
  const t = c.actor.tenantId,
    a = await activeAgreement(db, t, 'fundbox');
  await moneyPermit(db, c, a, 'FIN-090', tenantTarget(t), true);
  return financialCommand(db, c, 'money.fundbox.apply', i, async () => {
    const ids = [...new Set(i.invoiceIds.map(id))];
    if (!i.consent || ids.length === 0 || ids.length > 250)
      return bad('Consent and one to 250 current invoices are required.');
    const docs = [];
    for (const k of ids) {
      const doc = await readInvoiceMoney(db, t, k);
      if (doc.state !== 'issued' || BigInt(doc.outstandingMinor) <= 0n)
        return conflict('Fundbox requires eligible open invoices.');
      docs.push({
        id: k,
        number: doc.number,
        openMinor: doc.outstandingMinor,
        currency: doc.currency,
        revision: doc.revision,
      });
    }
    const app = randomUUID(),
      response = await moneyRail(a).execute(db, a, i.commandId, {
        type: 'application',
        product: 'fundbox',
        localId: app,
        invoices: docs,
        amountMinor: docs.reduce((s, d) => s + BigInt(d.openMinor), 0n).toString(),
      });
    await db.query(
      "INSERT INTO fundbox_applications(tenant_id,id,agreement_id,requested_by,consent_at,consent_text,provider_ref,application_href,invoice_evidence,state) VALUES($1,$2,$3,$4,now(),'Share the selected invoice balances and dates with Fundbox for underwriting.',$5,$6,$7,'submitted')",
      [t, app, a.id, c.actor.memberId, response.ref, response.href ?? null, JSON.stringify(docs)]
    );
    for (const d of docs)
      await db.query(
        "INSERT INTO lender_disclosures(tenant_id,invoice_id,provider,application_ref,consented_by,consented_at,invoice_revision) VALUES($1,$2,'fundbox',$3,$4,now(),$5)",
        [t, d.id, response.ref, c.actor.memberId, d.revision]
      );
    return { id: app, state: 'submitted', href: response.href ?? null };
  });
}
export async function activatePaymentGateway(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; gatewayId: string; supportReference: string }
) {
  const t = c.actor.tenantId,
    a = await activeAgreement(db, t, 'alternative');
  await moneyPermit(db, c, a, 'FIN-074', tenantTarget(t), true);
  return financialCommand(db, c, 'money.gateway.activate', i, async () => {
    const row = (
      await db.query(
        `SELECT g.id FROM payment_gateways g JOIN tenants t ON t.id=g.tenant_id JOIN financial_service_agreements a ON a.tenant_id=t.id AND a.id=$3
 WHERE t.id=$1 AND g.id=$2 AND a.agreement_ref=$4 AND a.external_account=g.merchant_ref AND g.country=t.country AND (t.country,t.currency) IN(('US','USD'),('CA','CAD'),('AU','AUD')) FOR UPDATE OF g`,
        [t, id(i.gatewayId), a.id, i.supportReference]
      )
    ).rows[0];
    if (!row) return lost('The requested gateway does not match the signed support-assisted activation.');
    const busy = (
      await db.query(
        "SELECT FROM payment_attempts WHERE tenant_id=$1 AND state IN('created','requires_action','processing') AND gateway_id<>$2 LIMIT 1",
        [t, row.id]
      )
    ).rowCount;
    if (busy) return conflict('Finish pending gateway collections before switching.');
    const prior = (
      await db.query(
        'UPDATE payment_gateways SET enabled=false WHERE tenant_id=$1 AND enabled AND id<>$2 RETURNING id',
        [t, row.id]
      )
    ).rows[0];
    await db.query('UPDATE payment_gateways SET enabled=true WHERE tenant_id=$1 AND id=$2', [t, row.id]);
    await db.query(
      'INSERT INTO financial_gateway_activations(tenant_id,gate_id,previous_id,support_reference,authorized_by) VALUES($1,$2,$3,$4,$5)',
      [t, row.id, prior?.id ?? null, i.supportReference, c.actor.memberId]
    );
    return { id: row.id, enabled: true };
  });
}
export async function moneyServicesWorkspace(db: PoolClient, c: WorkContext) {
  const t = c.actor.tenantId,
    owner = c.policy.principal.role === 'owner',
    roles = await db.query<Agreement>(
      `SELECT id,tenant_id AS tenant,product,mode,partner,external_account AS external,credential_ref AS credential
 FROM financial_service_agreements WHERE tenant_id=$1 AND effective_at<=now() AND (expires_at IS NULL OR expires_at>now()) ORDER BY product`,
      [t]
    );
  const loans = [];
  for (const row of (
    await db.query(
      `SELECT f.id,f.job_id AS "jobId",j.title,j.status AS "jobState",f.offer_minor::text AS "amountMinor",f.state,f.application_href AS href,to_char(f.completion_due_on,'YYYY-MM-DD') AS "completeBy",f.invoice_id AS "invoiceId" FROM consumer_financing f JOIN jobs j ON(j.tenant_id,j.id)=(f.tenant_id,f.job_id) WHERE f.tenant_id=$1 ORDER BY f.offered_on DESC LIMIT 250`,
      [t]
    )
  ).rows) {
    const a = roles.rows.find((x) => x.product === 'wisetack');
    if (!a) continue;
    try {
      await moneyPermit(db, c, a, 'FIN-075', await jobTarget(db, t, row.jobId), false);
      loans.push(row);
    } catch (e) {
      if (!(e instanceof Error) || !('code' in e) || e.code !== 'FORBIDDEN') throw e;
    }
  }
  const has = (p: Product) => owner && roles.rows.some((x) => x.product === p);
  const wisetack = roles.rows.find((x) => x.product === 'wisetack'),
    eligibleJobs = [];
  if (wisetack) {
    const candidates = (
      await db.query(
        `SELECT j.id,j.title,c.display_name AS "clientName" FROM jobs j JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id)
 WHERE j.tenant_id=$1 AND j.kind='one_off' AND j.status<>'archived' AND c.kind='person' AND EXISTS(SELECT FROM job_lines l WHERE l.tenant_id=j.tenant_id AND l.job_id=j.id)
 AND NOT EXISTS(SELECT FROM consumer_financing f WHERE f.tenant_id=j.tenant_id AND f.job_id=j.id AND f.state NOT IN('expired','declined'))
 AND NOT EXISTS(SELECT FROM invoice_sources s JOIN invoices i ON(i.tenant_id,i.id)=(s.tenant_id,s.invoice_id) WHERE s.tenant_id=j.tenant_id AND s.job_id=j.id AND i.state<>'void')
 ORDER BY j.job_number DESC LIMIT 250`,
        [t]
      )
    ).rows;
    for (const job of candidates) {
      try {
        await moneyPermit(db, c, wisetack, 'FIN-075', await jobTarget(db, t, job.id), true);
        eligibleJobs.push(job);
      } catch (e) {
        if (!(e instanceof Error) || !('code' in e) || e.code !== 'FORBIDDEN') throw e;
      }
    }
  }
  const openInvoices = has('fundbox')
    ? (
        await db.query(
          `SELECT i.id,i.number,c.display_name AS "clientName",invoice_unallocated(i.tenant_id,i.id)::text AS "openMinor" FROM invoices i JOIN clients c ON(c.tenant_id,c.id)=(i.tenant_id,i.client_id) WHERE i.tenant_id=$1 AND i.state='issued' AND invoice_unallocated(i.tenant_id,i.id)>0 ORDER BY i.issued_on DESC,i.id LIMIT 250`,
          [t]
        )
      ).rows
    : [];
  const capital = has('capital')
    ? (
        await db.query(
          `SELECT o.id,o.provider_ref AS ref,o.principal_minor::text AS "principalMinor",o.fee_minor::text AS "feeMinor",o.repayment_mode AS "repaymentMode",o.status,o.offer_href AS href,o.expires_at AS "expiresAt",
 (o.principal_minor+o.fee_minor-coalesce((SELECT sum(r.principal_minor+r.fee_minor) FROM funding_repayments r WHERE r.tenant_id=o.tenant_id AND r.offer_id=o.id),0))::text AS "remainingMinor"
 FROM funding_offers o WHERE o.tenant_id=$1 AND provider='capital' ORDER BY o.id`,
          [t]
        )
      ).rows
    : [];
  const repayments = has('capital')
    ? (
        await db.query(
          'SELECT offer_id AS "offerId",kind,to_char(paid_on,\'YYYY-MM-DD\') date,principal_minor::text AS "principalMinor",fee_minor::text AS "feeMinor" FROM funding_repayments WHERE tenant_id=$1 ORDER BY paid_on DESC,id',
          [t]
        )
      ).rows
    : [];
  const treasury = has('treasury')
    ? (
        await db.query(
          'SELECT id,currency,status,statement_balance_minor::text AS "balanceMinor" FROM treasury_accounts WHERE tenant_id=$1 ORDER BY id',
          [t]
        )
      ).rows
    : [];
  for (const x of treasury) x.availableMinor = (await treasuryAvailable(db, t, x.id)).available;
  const cardholders = has('treasury')
    ? (
        await db.query(
          "SELECT h.id,m.display_name AS name FROM treasury_cardholders h JOIN members m ON(m.tenant_id,m.id)=(h.tenant_id,h.member_id) WHERE h.tenant_id=$1 AND m.state='active' ORDER BY m.display_name",
          [t]
        )
      ).rows
    : [];
  const cards = has('treasury')
    ? (
        await db.query(
          'SELECT id,treasury_id AS "accountId",last_four AS "lastFour",frozen,daily_limit_minor::text AS "dailyMinor",monthly_limit_minor::text AS "monthlyMinor",atm_limit_minor::text AS "atmMinor",allowed_mcc AS "allowedCategories" FROM spend_cards WHERE tenant_id=$1 ORDER BY id',
          [t]
        )
      ).rows
    : [];
  const destinations = has('treasury')
    ? (
        await db.query(
          'SELECT id,treasury_id AS "accountId",display_name AS name FROM treasury_destinations WHERE tenant_id=$1 AND disabled_at IS NULL ORDER BY display_name',
          [t]
        )
      ).rows
    : [];
  const transfers = has('treasury')
    ? (
        await db.query(
          'SELECT id,treasury_id AS "accountId",amount_minor::text AS "amountMinor",state,requested_at AS "requestedAt" FROM treasury_transfers WHERE tenant_id=$1 ORDER BY requested_at DESC LIMIT 250',
          [t]
        )
      ).rows
    : [];
  const applications = has('fundbox')
    ? (
        await db.query(
          'SELECT id,state,application_href AS href,consent_at AS "submittedAt" FROM fundbox_applications WHERE tenant_id=$1 ORDER BY consent_at DESC',
          [t]
        )
      ).rows
    : [];
  const gateways =
    owner && has('alternative')
      ? (
          await db.query(
            'SELECT id,provider,country,enabled FROM payment_gateways WHERE tenant_id=$1 ORDER BY provider',
            [t]
          )
        ).rows
      : [];
  return {
    products: roles.rows
      .filter((x) => owner || x.product === 'wisetack')
      .map((x) => ({ product: x.product, mode: x.mode, partner: x.partner })),
    eligibleJobs,
    openInvoices,
    loans,
    capital,
    repayments,
    treasury,
    cardholders,
    cards,
    destinations,
    transfers,
    applications,
    gateways,
  };
}
