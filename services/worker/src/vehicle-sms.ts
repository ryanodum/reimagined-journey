import type { Pool } from 'pg';
import {
  TwilioArrivalSms,
  SimulatedArrivalSms,
  smsMode
} from '../../../packages/connectors/src/vehicle-sms.ts';
import { reserveSmsBody } from '../../../packages/domains/src/comms-provisioning.ts';
import { reauthorizeArrival, verifiedVehicle, VehicleError } from '../../../packages/domains/src/vehicle.ts';
import { vehicleTransaction } from '../../api/src/vehicle.ts';
import { currentPolicy } from '../../api/src/staff-context.ts';

export async function drainVehicleArrivals(pool: Pool, tenant: string) {
  const claim = await vehicleTransaction(pool, tenant, async (db) => {
    // A provider may already have accepted a request interrupted by a crash. Its signed callback can resolve uncertainty.
    await db.query(
      "UPDATE vehicle_arrival_messages SET state='uncertain' WHERE tenant_id=$1 AND state='submitting' AND claimed_at < clock_timestamp()-interval '2 minutes'",
      [tenant]
    );
    const row = (
      await db.query(
        "SELECT * FROM vehicle_arrival_messages WHERE tenant_id=$1 AND state='queued' AND due_at<=clock_timestamp() ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED",
        [tenant]
      )
    ).rows[0];
    if (!row) return null;
    let allowed = false;
    try {
      const b = await verifiedVehicle(db, tenant, row.enrollment_id),
        p = await currentPolicy(db, { appPool: pool, actor: b, transport: 'authenticated_service' }, false);
      allowed = await reauthorizeArrival(db, b, p, row.visit_id, row.recipient_method_id, row.recipient);
    } catch (e) {
      if (!(e instanceof VehicleError)) throw e;
    }
    if (!allowed || Date.now() - Number(row.created_at) > row.eta_minutes * 60000) {
      await db.query("UPDATE vehicle_arrival_messages SET state='suppressed' WHERE tenant_id=$1 AND id=$2", [
        tenant,
        row.id
      ]);
      return null;
    }
    if (!await reserveSmsBody(db, tenant, row.id, row.body)) {
      await db.query("UPDATE vehicle_arrival_messages SET state='failed' WHERE tenant_id=$1 AND id=$2", [tenant, row.id]);
      return null;
    }
    await db.query(
      "UPDATE vehicle_arrival_messages SET state='submitting',claimed_at=clock_timestamp(),attempts=attempts+1 WHERE tenant_id=$1 AND id=$2",
      [tenant, row.id]
    );
    return row;
  });
  if (!claim) return;
  const port = smsMode() === 'simulator' ? new SimulatedArrivalSms() : new TwilioArrivalSms();
  await vehicleTransaction(pool, tenant, async (db) => {
    const output = await port.send(db, {
      tenant,
      id: claim.id,
      to: claim.recipient,
      body: claim.body,
      nonce: claim.callback_nonce
    });
    const state = output.state === 'retryable' ? (claim.attempts >= 4 ? 'failed' : 'queued') : output.state;
    await db.query(
      `UPDATE vehicle_arrival_messages SET state=$3,provider_ref=coalesce(provider_ref,$4),
   due_at=clock_timestamp()+make_interval(secs=>least(60,2^attempts)::int) WHERE tenant_id=$1 AND id=$2 AND state='submitting'`,
      [tenant, claim.id, state, output.ref ?? null]
    );
  });
}
