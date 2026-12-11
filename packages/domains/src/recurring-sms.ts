import type { Pool, PoolClient } from 'pg';
import { timingSafeEqual } from 'node:crypto';
import {
  ProductionQuoteMessenger, prepareDispatch, type DeliveryResult,
  quoteSenderAvailable,
  simulatedMessagingFailure,
  type QuoteMessenger,
} from '../../connectors/src/quote-messenger.ts';
import { authorizeJobWorker } from './jobs-worker.ts';
import { mandateEvidence, mandateRecipient } from './recurring-billing.ts';
import { financeTenant } from './financial-ledger.ts';

import { nextSmsWindow, reserveSmsBody } from './comms-provisioning.ts';
import { recurringTransaction } from './recurring-transaction.ts';

const simulated = () =>
  (process.env.FSM_QUOTE_MESSAGES_MODE ?? 'simulator') === 'simulator' &&
  process.env.NODE_ENV !== 'production';
const simulator: QuoteMessenger = {
  async send(db, m) {
    const fault = await simulatedMessagingFailure(db, m);
    return fault ?? { state: 'sent', providerRef: 'sim-mandate-' + m.id };
  },
};
type SmsRow = {
  id: string;
  job_id: string;
  contact_id: string;
  requested_by: string;
  recipient: string;
  body: string;
  eligible: boolean;
};
async function canDeliver(db: PoolClient, t: string, row: SmsRow) {
  const receiver = await mandateRecipient(db, t, row.job_id, row.contact_id, 'sms');
  if (
    !row.eligible ||
    !receiver ||
    receiver.address !== row.recipient ||
    receiver.opted_out ||
    !(await quoteSenderAvailable(t, 'sms', db))
  )
    return false;
  const merchant = (
    await db.query(
      "SELECT FROM payment_gateways g JOIN tenants t ON t.id=g.tenant_id AND g.country=t.country WHERE t.id=$1 AND g.enabled AND g.provider='stripe_connect'",
      [t],
    )
  ).rowCount;
  if (!merchant) return false;
  return authorizeJobWorker(
    db,
    t,
    { id: row.id, job_id: row.job_id, revision: 1, authorized_by: row.requested_by },
    'FIN-055',
    {
      ...mandateEvidence(false),
      processor: { active: true, capabilities: ['online'] },
      communication: { purposeAllowed: true, optedOut: false, verifiedSender: true },
    },
  );
}
const source = `FROM recurring_mandate_messages m JOIN recurring_mandate_requests r ON(r.tenant_id,r.id)=(m.tenant_id,m.id)
 JOIN jobs j ON(j.tenant_id,j.id)=(r.tenant_id,r.job_id)`;
export async function drainMandateSms(pool: Pool, t: string) {
  // A committed "sending" marker prevents two sends if Twilio accepted the first call before a crash.
  const id = await recurringTransaction(pool, t, async (db) => {
    const found = (
      await db.query<{ id: string; state: string }>(
        `SELECT m.id,m.state FROM recurring_mandate_messages m WHERE tenant_id=$1
      AND state IN('queued','sending') AND retry_at<=now() ORDER BY retry_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [t],
      )
    ).rows[0];
    if (!found) return null;
    if (found.state === 'queued') {
      const due = await nextSmsWindow(db, t);
      if (due) {
        await db.query('UPDATE recurring_mandate_messages SET retry_at=$3 WHERE tenant_id=$1 AND id=$2', [t, found.id, due]);
        return null;
      }
    }
    const claim = (
      await db.query(
        `UPDATE recurring_mandate_messages SET
      state=CASE WHEN state='sending' THEN 'uncertain' ELSE 'sending' END,
      last_error=CASE WHEN state='sending' THEN 'worker_interrupted' END,
      attempts=CASE WHEN state='sending' THEN attempts ELSE attempts+1 END,retry_at=now()+interval '5 minutes'
      WHERE tenant_id=$1 AND id=$2 RETURNING state`,
        [t, found.id],
      )
    ).rows[0];
    return claim.state === 'sending' ? found.id : null;
  });
  if (!id) return false;
  const dispatch = await recurringTransaction(pool, t, async (db) => {
    await financeTenant(db, t, true);
    const row = (
      await db.query<SmsRow>(
        `SELECT m.id,m.recipient,m.body,r.job_id,r.contact_id,r.requested_by,
      (r.revoked_at IS NULL AND r.accepted_at IS NULL AND j.status NOT IN ('closed','archived')) eligible ${source}
      WHERE m.tenant_id=$1 AND m.id=$2 AND m.state='sending' FOR UPDATE OF m`,
        [t, id],
      )
    ).rows[0];
    if (!row) return;
    const allowed = await canDeliver(db, t, row);
    if (!allowed) return async (): Promise<DeliveryResult> => ({ state: 'rejected', code: 'authorization_changed' });
    if (!await reserveSmsBody(db, t, row.id, row.body))
      return async (): Promise<DeliveryResult> => ({ state: 'rejected', code: 'sms_quota_exceeded' });
    return prepareDispatch(db, {
      tenantId: t, id: row.id, channel: 'sms', callbackKind: 'recurring',
      recipient: row.recipient, body: row.body, subject: 'Automatic payment authorization requested', files: [],
    }, simulated() ? simulator : new ProductionQuoteMessenger());
  });
  if (!dispatch) return false;
  const result = await dispatch(work => recurringTransaction(pool, t, work));
  await recurringTransaction(pool, t, async (db) => {
    if (result.state === 'sent') {
      await db.query(
        `UPDATE recurring_mandate_messages SET state='accepted',provider_ref=$3,last_error=NULL,
        callback_due_at=CASE WHEN $4 THEN now() END WHERE tenant_id=$1 AND id=$2 AND state='sending'`,
        [t, id, result.providerRef, simulated()],
      );
    } else {
      await db.query(
        `UPDATE recurring_mandate_messages SET state=CASE WHEN $3='retryable' AND attempts<8 THEN 'queued'
        WHEN $3='uncertain' THEN 'uncertain' ELSE 'failed' END,last_error=$4,retry_at=now()+make_interval(secs=>15*2^least(attempts,7)::int)
        WHERE tenant_id=$1 AND id=$2 AND state='sending'`,
        [t, id, result.state, result.code],
      );
    }
  });
  return true;
}

type Receipt = { reference: string; state: 'delivered' | 'failed' };
function payload(t: string, id: string, r: Receipt, stamp: string) {
  return ['mandate', t, id, r.reference, r.state, stamp].join('/');
}
export async function recordMandateSms(
  pool: Pool,
  t: string,
  id: string,
  r: Receipt,
  proof?: { stamp: string; mac: string },
) {
  return recurringTransaction(pool, t, async (db) => {
    if (proof) {
      if (
        !simulated() ||
        !/^[0-9]{10}$/.test(proof.stamp) ||
        Math.abs(Date.now() / 1000 - Number(proof.stamp)) > 300 ||
        !/^[a-f0-9]{64}$/.test(proof.mac)
      )
        return false;
      const expected = (
        await db.query<{ mac: string }>('SELECT fsm.terminal_sim_mac($1) mac', [
          payload(t, id, r, proof.stamp),
        ])
      ).rows[0].mac;
      if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(proof.mac, 'hex'))) return false;
    }
    const found = (
      await db.query(
        `UPDATE recurring_mandate_messages SET
      state=CASE WHEN state IN('delivered','failed') THEN state ELSE $4 END,provider_ref=coalesce(provider_ref,$3),callback_due_at=NULL,
      last_error=CASE WHEN state IN('delivered','failed') THEN last_error WHEN $4='failed' THEN 'undelivered' END
      WHERE tenant_id=$1 AND id=$2 AND state IN('sending','uncertain','accepted','delivered','failed')
      AND (provider_ref=$3 OR (provider_ref IS NULL AND state IN('sending','uncertain'))) RETURNING id`,
        [t, id, r.reference, r.state],
      )
    ).rowCount;
    return found === 1;
  });
}
export async function drainMandateSmsCallback(
  pool: Pool,
  t: string,
  origin = process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000),
) {
  if (!simulated()) return false;
  const callback = await recurringTransaction(pool, t, async (db) => {
    const row = (
      await db.query<{ id: string; provider_ref: string }>(
        `UPDATE recurring_mandate_messages m SET callback_due_at=now()+interval '30 seconds'
      WHERE tenant_id=$1 AND id=(SELECT id FROM recurring_mandate_messages WHERE tenant_id=$1 AND state='accepted' AND callback_due_at<=now()
      ORDER BY callback_due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,provider_ref`,
        [t],
      )
    ).rows[0];
    if (!row) return null;
    const stamp = String(Math.floor(Date.now() / 1000)),
      r: Receipt = { reference: row.provider_ref, state: 'delivered' };
    const mac = (
      await db.query<{ mac: string }>('SELECT fsm.terminal_sim_mac($1) mac', [payload(t, row.id, r, stamp)])
    ).rows[0].mac;
    return { id: row.id, stamp, mac, r };
  });
  if (!callback) return false;
  const url = new URL(origin);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password)
    throw new Error('Use the local SMS callback receiver.');
  const reply = await fetch(new URL('/webhooks/recurring/simulator/' + t + '/' + callback.id, url), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-fsm-mandate-timestamp': callback.stamp,
      'x-fsm-mandate-signature': callback.mac,
    },
    body: JSON.stringify(callback.r),
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
  });
  if (!reply.ok) throw new Error('Mandate SMS status was not acknowledged.');
  return true;
}
