import { updateInvoicePaid } from './financial-payments.ts';
import { emitMoneyEvent } from './financial-ledger.ts';
import { storePaymentReceipt } from './financial-receipts.ts';
import { connectedStripe } from '../../connectors/src/stripe-connect.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, type TrustedPolicyContext } from '../../policy/src/index.ts';
import type { Merchant } from '../../connectors/src/wallet.ts';
import {
  terminalRail,
  type TerminalOrder,
  type TerminalCharge,
  TerminalRailError
} from '../../connectors/src/field-terminal.ts';

export class CollectionError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
function denied(): never {
  throw new CollectionError(403, 'You cannot collect a payment for this visit using this device.');
}
function missing(): never {
  throw new CollectionError(404, 'Collection unavailable.');
}
type TerminalDevice = {
  platform: string;
  mode: 'tap' | 'reader';
  model: string;
  os_version: string;
  nfc: boolean;
  approved: boolean;
  location_ref: string | null;
  reader_ref: string | null;
};
type ChargeRow = {
  id: string;
  state: string;
  clientId: string;
  amountMinor: string;
  currency: string;
  reference: string | null;
  deviceId: string;
  createdBy: string;
  visitId: string;
  invoiceId: string;
  gatewayId: string;
  jobId: string;
  mode: 'tap' | 'reader';
  readerRef: string | null;
  old: boolean;
};
export function supportedDevice(
  device: TerminalDevice,
  region: string,
  simulation: boolean,
  network?: string
): boolean {
  if (!device.approved || !['US', 'CA'].includes(region)) return false;
  if (device.mode === 'reader') return region === 'US' && !!device.reader_ref;
  if (!device.nfc) return false;
  const platform =
    device.platform === 'web' && simulation
      ? device.model.startsWith('iPhone')
        ? 'ios'
        : 'android'
      : device.platform;
  if (platform === 'android')
    return (
      Number.parseInt(device.os_version) >= 11 &&
      network !== 'discover' &&
      (region !== 'CA' || network !== 'interac')
    );
  if (
    platform !== 'ios' ||
    /^iPad/i.test(device.model) ||
    !/^iPhone\s/.test(device.model) ||
    Number.parseFloat(device.os_version) < 16.4
  )
    return false;
  const handset = device.model.slice(7).trim();
  return (
    (/^X[SR]\b/i.test(handset) ||
      /^SE\s*\((2nd|3rd) generation\)/i.test(handset) ||
      Number.parseInt(handset) >= 11) &&
    (region !== 'CA' || network !== 'interac')
  );
}
const outstanding = 'invoice_unallocated(i.tenant_id,i.id)';
async function merchant(db: PoolClient, t: string, selected?: string) {
  return (
    await db.query<Merchant>(
      `SELECT id,tenant_id AS "tenantId",provider,country,merchant_ref AS "merchantRef",credential_ref AS "credentialRef"
  FROM payment_gateways WHERE tenant_id=$1 AND provider='stripe_connect' AND ${selected ? 'id=$2' : 'enabled'}`,
      selected ? [t, selected] : [t]
    )
  ).rows[0];
}
async function context(
  db: PoolClient,
  p: TrustedPolicyContext,
  visit: string,
  deviceId: string,
  write: boolean
) {
  const t = p.account.id,
    m = p.principal.id,
    g = await merchant(db, t);
  const device = (
    await db.query<TerminalDevice>(
      `SELECT d.platform,td.mode,td.model,td.os_version,td.nfc,td.approved,td.location_ref,td.reader_ref
  FROM field_devices d JOIN field_terminal_devices td ON(td.tenant_id,td.device_id)=(d.tenant_id,d.id)
  WHERE d.tenant_id=$1 AND d.id=$2 AND d.member_id=$3 AND td.gateway_id=$4 AND d.revoked_at IS NULL`,
      [t, deviceId, m, g?.id ?? null]
    )
  ).rows[0];
  const target = (
    await db.query<{
      jobId: string;
      clientId: string;
      members: string[];
      crews: string[];
      owner: string | null;
    }>(
      `SELECT j.id AS "jobId",j.client_id AS "clientId",coalesce(j.salesperson_id,c.created_by) AS owner,
 ARRAY(SELECT member_id FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=v.schedule_item_id) AS members,
 ARRAY(SELECT crew_id FROM schedule_crews WHERE tenant_id=$1 AND schedule_item_id=v.schedule_item_id) AS crews
 FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id) WHERE v.tenant_id=$1 AND v.id=$2`,
      [t, visit]
    )
  ).rows[0];
  if (!target) missing();
  const crews = (
    await db.query<{ crew_id: string }>(
      'SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
      [t, m]
    )
  ).rows.map((r) => r.crew_id);
  if (
    !g ||
    g.country !== p.account.country ||
    !device ||
    !supportedDevice(device, p.account.country, g.credentialRef.startsWith('simulator:'))
  )
    denied();
  const policy = {
    ...p,
    transaction: db,
    principal: { ...p.principal, crewIds: crews },
    evidence: {
      ...p.evidence,
      device: {
        mobile: true,
        online: true,
        tapSupported: device.mode === 'tap',
        readerPaired: device.mode === 'reader'
      },
      processor: { active: true, capabilities: ['online' as const] },
      payment: { transitionAllowed: true, postedImmutable: true },
      transition: { expected: visit, current: visit, permitted: true }
    }
  };
  const allowed = authorize(policy, {
    featureId: device.mode === 'reader' ? 'FIN-064' : write ? 'FIN-062' : 'FIN-063',
    operation: device.mode === 'reader' || write ? 'write' : 'read',
    surface: 'api',
    target: {
      id: target.jobId,
      tenantId: t,
      customerId: target.clientId,
      memberIds: target.members,
      ownerId: target.members.includes(m) ? m : (target.owner ?? undefined),
      crewIds: target.crews
    }
  });
  if (!allowed.allowed) denied();
  return { g, device, target, scope: allowed.scope };
}
async function invoices(
  db: PoolClient,
  p: TrustedPolicyContext,
  visit: string,
  c: Awaited<ReturnType<typeof context>>,
  id?: string
) {
  return (
    await db.query<{ id: string; number: string; currency: string; balanceMinor: string; clientId: string }>(
      `SELECT i.id,i.number,i.currency,i.client_id AS "clientId",(${outstanding})::text AS "balanceMinor"
 FROM invoices i WHERE i.tenant_id=$1 AND i.client_id=$2 AND i.state='issued' AND i.allow_card AND (${outstanding})>0
 AND EXISTS(SELECT FROM invoice_sources s WHERE s.tenant_id=i.tenant_id AND s.invoice_id=i.id AND s.job_id=$3 AND (s.visit_id IS NULL OR s.visit_id=$4))
 AND ($5='all' OR NOT EXISTS(SELECT FROM invoice_sources s WHERE s.tenant_id=i.tenant_id AND s.invoice_id=i.id AND s.job_id<>$3))
 ${id ? 'AND i.id=$6' : ''} ORDER BY i.issued_on,i.id`,
      id
        ? [p.account.id, c.target.clientId, c.target.jobId, visit, c.scope, id]
        : [p.account.id, c.target.clientId, c.target.jobId, visit, c.scope]
    )
  ).rows;
}
export async function collectibleInvoices(
  db: PoolClient,
  p: TrustedPolicyContext,
  visit: string,
  device: string
) {
  try {
    const c = await context(db, p, visit, device, false);
    const available = await invoices(db, p, visit, c);
    const pending = (
      await db.query<{ invoiceId: string; commandId: string; collectionId: string }>(
        `
      SELECT c.invoice_id AS "invoiceId",c.command_id AS "commandId",c.id AS "collectionId"
      FROM field_terminal_collections c WHERE tenant_id=$1 AND member_id=$2 AND device_id=$3 AND visit_id=$4
      AND finished_at IS NULL AND invoice_id=ANY($5::uuid[])`,
        [p.account.id, p.principal.id, device, visit, available.map((i) => i.id)],
      )
    ).rows;
    return {
      eligible: true,
      invoices: available.map(({ clientId, ...i }) => ({
        ...i,
        ...pending.find((row) => row.invoiceId === i.id),
      })),
    };
  } catch (e) {
    if (e instanceof CollectionError && e.status === 403) return { eligible: false, invoices: [] };
    throw e;
  }
}
const readCharge = `SELECT a.id,a.state,a.client_id AS "clientId",a.principal_minor::text AS "amountMinor",a.currency,a.gateway_intent_ref AS reference,
 c.device_id AS "deviceId",c.member_id AS "createdBy",c.visit_id AS "visitId",c.invoice_id AS "invoiceId",c.gateway_id AS "gatewayId",a.job_id AS "jobId",
 a.channel AS mode,ts.reader_ref AS "readerRef",ts.expires_at<=now() AS old FROM field_terminal_collections c
 JOIN payment_attempts a ON(a.tenant_id,a.id)=(c.tenant_id,c.id) JOIN terminal_sessions ts ON(ts.tenant_id,ts.attempt_id)=(a.tenant_id,a.id)`;
export async function prepareCollection(
  db: PoolClient,
  p: TrustedPolicyContext,
  visit: string,
  input: { deviceId: string; invoiceId: string; commandId: string },
) {
  const c = await context(db, p, visit, input.deviceId, true),
    t = p.account.id;
  const prior = (
    await db.query<ChargeRow>(readCharge + ' WHERE c.tenant_id=$1 AND c.command_id=$2', [t, input.commandId])
  ).rows[0];
  if (prior) {
    if (
      prior.deviceId !== input.deviceId ||
      prior.createdBy !== p.principal.id ||
      prior.visitId !== visit ||
      prior.invoiceId !== input.invoiceId
    )
      throw new CollectionError(409, 'This command already identifies a different terminal collection.');
    return prior.id;
  }
  const invoice = (await invoices(db, p, visit, c, input.invoiceId))[0];
  if (!invoice) missing();
  const held = (
    await db.query<{ id: string; expired: boolean }>(
      `SELECT a.id,ts.expires_at<=now() AND EXISTS(SELECT FROM field_terminal_collections c
      WHERE (c.tenant_id,c.id)=(a.tenant_id,a.id)) AS expired FROM payment_attempts a
    LEFT JOIN terminal_sessions ts ON (ts.tenant_id,ts.attempt_id)=(a.tenant_id,a.id)
    WHERE a.tenant_id=$1 AND a.invoice_id=$2 AND (a.reservation_kind IS NOT NULL OR a.channel IN('tap','reader'))
    AND a.state IN('created','requires_action','processing') LIMIT 1`,
      [t, invoice.id],
    )
  ).rows[0];
  if (held?.expired) return { expired: held.id };
  if (held) throw new CollectionError(409, 'The invoice already has a pending terminal collection.');
  const id = randomUUID();
  await db.query(
    `INSERT INTO payment_attempts(tenant_id,id,client_id,gateway_id,invoice_id,job_id,currency,principal_minor,channel,state,idempotency_key)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'created',$10)`,
    [
      t,
      id,
      invoice.clientId,
      c.g.id,
      invoice.id,
      c.target.jobId,
      invoice.currency,
      invoice.balanceMinor,
      c.device.mode,
      'terminal/' + input.commandId,
    ],
  );
  await db.query(
    `INSERT INTO terminal_sessions(tenant_id,attempt_id,platform,device_model,os_version,reader_ref,sdk_session_ref,expires_at)
  VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '22 hours')`,
    [
      t,
      id,
      c.device.platform === 'web'
        ? c.device.model.startsWith('iPhone')
          ? 'ios'
          : 'android'
        : c.device.platform,
      c.device.model,
      c.device.os_version,
      c.device.reader_ref,
      'capture/' + id,
    ],
  );
  await db.query(
    `INSERT INTO field_terminal_collections(tenant_id,id,device_id,member_id,visit_id,invoice_id,command_id,gateway_id)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [t, id, input.deviceId, p.principal.id, visit, invoice.id, input.commandId, c.g.id],
  );
  return id;
}
async function control(db: PoolClient, t: string, role: string, code: string, name: string, kind: string) {
  await db.query(
    'INSERT INTO chart_accounts(tenant_id,code,name,kind,control_role) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,control_role) DO NOTHING',
    [t, code, name, kind, role]
  );
  const acct = (
    await db.query<{ id: string }>(
      'SELECT id FROM chart_accounts WHERE tenant_id=$1 AND control_role=$2 AND active',
      [t, role]
    )
  ).rows[0];
  if (!acct) throw new CollectionError(409, 'The ledger control account is inactive.');
  return acct.id;
}
async function postPayment(db: PoolClient, t: string, c: ChargeRow, ref: string) {
  // Other collection channels may settle between authorization and presentation.
  // Acquire the document lock before reading allocations under READ COMMITTED.
  await db.query('SELECT id FROM invoices WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, c.invoiceId]);
  const balance = (
    await db.query<{ due: string }>(
      `SELECT CASE WHEN i.state='issued' THEN greatest(0,${outstanding}) ELSE 0 END AS due FROM invoices i WHERE tenant_id=$1 AND id=$2`,
      [t, c.invoiceId]
    )
  ).rows[0];
  const collected = BigInt(c.amountMinor),
    due = BigInt(balance.due),
    applied = collected < due ? collected : due,
    excess = collected - applied;
  const clearing = await control(db, t, 'processor_clearing', 'PROCESSOR', 'Processor clearing', 'asset');
  const entry = randomUUID(),
    payment = randomUUID();
  await db.query(
    `INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by)
  SELECT id,$2,$3,'card_present_collected',$4,(now() AT TIME ZONE timezone)::date,$5,'Card-present invoice payment',$6 FROM tenants WHERE id=$1`,
    [t, entry, 'invoice/' + c.invoiceId, 'terminal/' + c.id, c.currency, c.createdBy]
  );
  const line =
    'INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,job_id,debit_minor,credit_minor) VALUES($1,$2,$3,$4,$5,$6,$7,$8)';
  await db.query(line, [t, entry, 1, clearing, c.clientId, c.jobId, c.amountMinor, 0]);
  if (applied > 0n) {
    const receivable = await control(db, t, 'accounts_receivable', 'AR', 'Accounts receivable', 'asset');
    await db.query(line, [t, entry, 2, receivable, c.clientId, c.jobId, 0, applied.toString()]);
  }
  if (excess > 0n) {
    const liability = await control(
      db,
      t,
      'client_credit_liability',
      'CLIENTCREDIT',
      'Customer credits',
      'liability'
    );
    await db.query(line, [t, entry, 3, liability, c.clientId, null, 0, excess.toString()]);
  }
  await db.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [t, entry]);
  await db.query(
    `INSERT INTO payments(tenant_id,id,client_id,attempt_id,currency,principal_minor,method,external_ref,posted_entry_id,received_at)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`,
    [t, payment, c.clientId, c.id, c.currency, c.amountMinor, c.mode, ref, entry]
  );
  if (applied > 0n)
    await db.query(
      `INSERT INTO payment_allocations(tenant_id,payment_id,invoice_id,client_id,currency,amount_minor,entry_id)
  VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [t, payment, c.invoiceId, c.clientId, c.currency, applied.toString(), entry]
    );
  if (excess > 0n)
    await db.query(
      `INSERT INTO client_credits(tenant_id,client_id,payment_id,kind,currency,original_minor,entry_id)
  VALUES($1,$2,$3,'overpayment',$4,$5,$6)`,
      [t, c.clientId, payment, c.currency, excess.toString(), entry]
    );
  await updateInvoicePaid(db,t,c.invoiceId,entry,c.createdBy);
  await storePaymentReceipt(db, t, payment);
  await emitMoneyEvent(db,t,'payment.settled','payment',payment,1,{
    paymentId:payment,journalId:entry,currency:c.currency,invoiceId:c.invoiceId,attemptId:c.id
  });
}
function response(c: ChargeRow, state: TerminalCharge['status'], secret?: string, location?: string | null) {
  return {
    id: c.id,
    status: state,
    amountMinor: c.amountMinor,
    currency: c.currency,
    ...(secret ? { clientSecret: secret, locationRef: location } : {})
  };
}
export async function reconcileCollection(
  db: PoolClient,
  t: string,
  id: string,
  source?: { visit: string; policy: TrustedPolicyContext; cancelDevice?: string },
  authenticatedRef?: string,
) {
  const c =
    (await db.query<ChargeRow>(readCharge + ' WHERE c.tenant_id=$1 AND c.id=$2 FOR UPDATE OF c', [t, id]))
      .rows[0] ?? missing();
  if (source && (c.visitId !== source.visit || c.createdBy !== source.policy.principal.id)) missing();
  if (source?.cancelDevice && source.cancelDevice !== c.deviceId) missing();
  const local = source ? await context(db, source.policy, source.visit, c.deviceId, true) : null;
  const g = await merchant(db, t, c.gatewayId);
  if (!g) missing();
  if (authenticatedRef && c.reference && authenticatedRef !== c.reference)
    throw new CollectionError(409, 'The processor reference does not match.');
  if (c.state === 'succeeded' || c.state === 'failed')
    return response(c, c.state === 'succeeded' ? 'succeeded' : 'declined');
  const o: TerminalOrder = {
    tenant: t,
    attempt: id,
    device: c.deviceId,
    merchant: g,
    amountMinor: c.amountMinor,
    currency: c.currency,
    mode: c.mode,
    readerRef: c.readerRef,
  };
  const rail = terminalRail(g);
  let ref = c.reference ?? authenticatedRef;
  if (!ref && c.old) {
    // Never re-create an old processor intent after its idempotency window.
    if (g.credentialRef.startsWith('simulator:') && process.env.NODE_ENV !== 'production') {
      const existing = await db.query(
        'SELECT provider_ref FROM terminal_sim_intents WHERE tenant_id=$1 AND attempt_id=$2',
        [t, id],
      );
      ref = existing.rows[0]?.provider_ref;
      if (!ref) {
        await db.query(
          "UPDATE payment_attempts SET state='failed',error_code='expired' WHERE tenant_id=$1 AND id=$2",
          [t, id],
        );
        await db.query(
          'UPDATE field_terminal_collections SET finished_at=now() WHERE tenant_id=$1 AND id=$2',
          [t, id],
        );
        return response(c, 'declined');
      }
    } else {
      const query = new URLSearchParams({
        query: `metadata['fsm_tenant']:'${t}' AND metadata['fsm_attempt']:'${id}'`,
      });
      const lookup = await connectedStripe()(g, 'GET', 'payment_intents/search?' + query);
      if (lookup.ok) {
        const page = (await lookup.json()) as { data?: { id: string }[]; has_more?: boolean };
        if (page.data?.length === 1 && !page.has_more) ref = page.data[0].id;
      }
      if (!ref)
        throw new CollectionError(409, 'The original terminal collection requires processor reconciliation.');
    }
  }
  let result: TerminalCharge;
  try {
    result = ref ? await rail.retrieve(db, o, ref) : await rail.create(db, o);
    if ((source?.cancelDevice || c.old) && !['succeeded', 'declined'].includes(result.status)) {
      if (g.credentialRef.startsWith('simulator:') && process.env.NODE_ENV !== 'production') {
        await db.query(
          `UPDATE terminal_sim_intents SET outcome='decline' WHERE tenant_id=$1 AND attempt_id=$2 AND settles_at>clock_timestamp()`,
          [t, id],
        );
      } else {
        // A presentation can settle concurrently with cancellation. Only a new
        // processor read may release the invoice reservation or post the money.
        const url = 'payment_intents/' + encodeURIComponent(result.reference) + '/cancel';
        const reply = await connectedStripe()(g, 'POST', url, new URLSearchParams(), id + '/cancel');
        if (!reply.ok && reply.status >= 500) throw new TerminalRailError('Payment processing.');
      }
      result = await rail.retrieve(db, o, result.reference);
    }
  } catch (error) {
    if (error instanceof TerminalRailError) throw new CollectionError(503, error.message);
    throw error;
  }
  if (result.status === 'succeeded') await postPayment(db, t, c, result.reference);
  const state = {
    succeeded: 'succeeded',
    declined: 'failed',
    processing: 'processing',
    requires_presentation: 'requires_action',
  }[result.status];
  await db.query(
    'UPDATE payment_attempts SET state=$3,gateway_intent_ref=$4,error_code=$5 WHERE tenant_id=$1 AND id=$2',
    [t, id, state, result.reference, result.status === 'declined' ? 'declined' : null],
  );
  if (['succeeded', 'declined'].includes(result.status))
    await db.query('UPDATE field_terminal_collections SET finished_at=now() WHERE tenant_id=$1 AND id=$2', [
      t,
      id,
    ]);
  return response(c, result.status, result.clientSecret, local?.device.location_ref);
}
export async function connectionToken(db: PoolClient, p: TrustedPolicyContext, visit: string, id: string) {
  const c =
    (await db.query<ChargeRow>(readCharge + ' WHERE c.tenant_id=$1 AND c.id=$2', [p.account.id, id]))
      .rows[0] ?? missing();
  if (
    c.visitId !== visit ||
    c.createdBy !== p.principal.id ||
    c.mode !== 'tap' ||
    c.state !== 'requires_action'
  )
    missing();
  const x = await context(db, p, visit, c.deviceId, true);
  if (!x.device.location_ref) denied();
  try {
    return { secret: await terminalRail(x.g).connectionToken(x.g, x.device.location_ref) };
  } catch (e) {
    if (e instanceof TerminalRailError) throw new CollectionError(503, e.message);
    throw e;
  }
}
