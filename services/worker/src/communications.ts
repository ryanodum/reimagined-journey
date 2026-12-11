import {prepareSms} from '../../../packages/domains/src/comms-provisioning.ts';
import { outboundImages } from '../../../packages/domains/src/message-images.ts';
import type { Pool, PoolClient } from 'pg';
import {
  memberPolicyColumns,
  policyFromMemberRow,
  type LiveRow
} from '../../../packages/domains/src/member-policy.ts';
import { telephony,TwilioTelephony } from '../../../packages/connectors/src/telephony.ts';
import { vehicleTransaction as tx } from '../../api/src/vehicle.ts';
import { reveal, VoiceError } from '../../../packages/domains/src/receptionist-core.ts';
import {
  consentForThread,
  smsConsent,
  permission,
  threadTarget
} from '../../../packages/domains/src/communications.ts';
async function senderStillAllowed(
  db: PoolClient,
  tenant: string,
  row: { staff: string | null; thread: string; withMedia: boolean },
  humanBoundNumber: boolean,
  communication: Awaited<ReturnType<typeof smsConsent>>
) {
  if (!row.staff) return false;
  const live = (
    await db.query<LiveRow>(
      `SELECT now() AS "asOf",now()+interval '1 minute' AS "expiresAt",${memberPolicyColumns}
    FROM members m JOIN tenants t ON t.id=m.tenant_id WHERE t.id=$1 AND m.id=$2 AND m.state='active'`,
      [tenant, row.staff]
    )
  ).rows[0];
  if (!live) return false;
  const p = policyFromMemberRow(live, tenant, row.staff, 'authenticated_service', true);
  try {
    const { target } = await threadTarget(db, p, row.thread);
    const evidence = { humanBoundNumber, communication };
    permission(p, 'AP-099', 'write', target, evidence);
    if (row.withMedia) permission(p, 'AP-102', 'write', target, evidence);
    return true;
  } catch (err) {
    if (err instanceof VoiceError && (err.code === 'FORBIDDEN' || err.code === 'NOT_FOUND')) return false;
    throw err;
  }
}
export async function drainCommunicationTexts(pool: Pool, t: string, limit = 30) {
  let sent = 0;
  for (let i = 0; i < limit; i++) {
    const item = await tx(pool, t, async (db) => {
      await db.query(
        "UPDATE comms_sms_queue SET state=CASE WHEN send_started_at IS NULL THEN 'queued' ELSE 'uncertain' END WHERE tenant_id=$1 AND state='submitting' AND submitted_at<now()-interval '2 minutes'",
        [t]
      );
      const r = (
        await db.query<{
          id: string;
          attempts: number;
          line: string;
          recovery: boolean;
          alertMember: string | null;
          sameCustomer: boolean;
          currentClient: string | null;
          staffReachable: boolean;
          staff: string | null;
          thread: string;
          withMedia: boolean;
          remote: string;
          sender: string;
          body: Buffer;
          verified: boolean;
          source: string;
          purpose: string;
          plan: string;
          addon: boolean;
          active: boolean;
        }>(
          `SELECT q.message_id id,q.attempts,q.local_number line,m.staff_id staff,m.thread_id thread,m.alert_member_id AS "alertMember",th.client_id AS "currentClient",(m.sent_for_client IS NOT DISTINCT FROM th.client_id AND NOT th.removed AND m.recorded_at>th.hidden_through) AS "sameCustomer",EXISTS(SELECT FROM notice_staff_phones np JOIN members am ON(am.tenant_id,am.id)=(np.tenant_id,np.member_id) WHERE np.tenant_id=q.tenant_id AND np.member_id=m.alert_member_id AND np.callback_e164=q.remote_address AND am.state='active') AS "staffReachable",EXISTS(SELECT FROM message_media mm WHERE mm.tenant_id=m.tenant_id AND mm.message_id=m.id) AS "withMedia",EXISTS(SELECT FROM missed_call_recoveries mc WHERE mc.tenant_id=q.tenant_id AND mc.message_id=q.message_id) recovery,q.remote_address remote,n.e164 sender,m.body_ciphertext body,n.registration_state='verified' verified,m.source,n.provisioned_for purpose,coalesce(s.custom_base_plan,s.plan) plan,EXISTS(SELECT FROM addon_subscriptions a WHERE a.tenant_id=q.tenant_id AND a.addon='receptionist' AND a.effective_during @> now()) addon,(t.access_state='open' AND s.state='paid') active FROM comms_sms_queue q JOIN communication_messages m ON(m.tenant_id,m.id)=(q.tenant_id,q.message_id) JOIN communication_threads th ON(th.tenant_id,th.id)=(m.tenant_id,m.thread_id) JOIN phone_numbers n ON(n.tenant_id,n.id)=(q.tenant_id,q.local_number) JOIN tenants t ON t.id=q.tenant_id LEFT JOIN subscriptions s ON s.tenant_id=t.id AND s.valid_during @> now() WHERE q.tenant_id=$1 AND q.state='queued' AND q.next_at<=now() ORDER BY q.next_at,q.message_id LIMIT 1 FOR UPDATE OF q SKIP LOCKED`,
          [t]
        )
      ).rows[0];
      if (!r) return null;
      const consent =
        r.source === 'manual'
          ? await consentForThread(db, t, r.remote, r.line, r.currentClient)
          : await smsConsent(db, t, r.remote, r.recovery ? undefined : r.line);
      const qualified =
        r.verified &&
        r.active &&
        (r.source !== 'manual' ||
          (r.sameCustomer &&
            (await senderStillAllowed(db, t, r, ['human', 'both'].includes(r.purpose), consent)))) &&
        (r.source !== 'receptionist' || r.plan === 'Plus' || r.addon);
      if (!qualified || !(r.alertMember ? r.staffReachable : consent.purposeAllowed) || consent.optedOut) {
        await db.query("UPDATE comms_sms_queue SET state='suppressed' WHERE tenant_id=$1 AND message_id=$2", [
          t,
          r.id
        ]);
        await db.query(
          "UPDATE missed_call_recoveries SET disposition='suppressed' WHERE tenant_id=$1 AND message_id=$2",
          [t, r.id]
        );
        return { skipped: true } as const;
      }
      await db.query(
        "UPDATE comms_sms_queue SET state='submitting',send_started_at=NULL,attempts=attempts+1,submitted_at=now() WHERE tenant_id=$1 AND message_id=$2",
        [t, r.id]
      );
      return {
        skipped: false,
        attempt: r.attempts + 1,
        id: r.id,
        body: await reveal(db, t, r.id, r.body),
        to: r.remote,
        from: r.sender
      } as const;
    });
    if (!item) break;
    if (item.skipped) continue;
    const rail = telephony();
    const dispatch = await tx(pool,t,async db=>{
      const urls = await outboundImages(db,t,item.id);
      const started = await db.query("UPDATE comms_sms_queue SET send_started_at=clock_timestamp(),submitted_at=clock_timestamp() WHERE tenant_id=$1 AND message_id=$2 AND attempts=$3 AND state='submitting' AND send_started_at IS NULL",[t,item.id,item.attempt]);
      if(!started.rowCount) return null;
      const sms=await prepareSms(db,t,item.id,item.to,item.body);
      if(sms.address===undefined){
        await db.query("UPDATE comms_sms_queue SET state='failed',error_code=$3 WHERE tenant_id=$1 AND message_id=$2",[t,item.id,sms.error]);
        await db.query("UPDATE missed_call_recoveries SET disposition='failed' WHERE tenant_id=$1 AND message_id=$2",[t,item.id]);
        return null;
      }
      const envelope={tenant:t,...item,to:sms.address,mediaUrls:urls};
      // The Twilio transport accepts the legacy client argument but performs only HTTP.
      return rail instanceof TwilioTelephony ? ()=>rail.send(db,envelope) : ()=>tx(pool,t,client=>rail.send(client,envelope));
    });
    if(!dispatch) continue;
    const result=await dispatch();
    await tx(pool, t, async (db) => {
      await db.query(
        `UPDATE comms_sms_queue SET state=CASE WHEN state IN('delivered','failed') THEN state WHEN $3='retryable' AND attempts<8 THEN 'queued' WHEN $3='retryable' THEN 'failed' ELSE $3 END,provider_sid=coalesce(provider_sid,$4),next_at=now()+least(3600,2^least(attempts,10))::int*interval '1 second' WHERE tenant_id=$1 AND message_id=$2`,
        [t, item.id, result.state, result.ref ?? null]
      );
      if (result.ref)
        await db.query(
          'UPDATE communication_messages SET provider_message_id=$3,sent_at=coalesce(sent_at,now()) WHERE tenant_id=$1 AND id=$2',
          [t, item.id, result.ref]
        );
    });
    sent++;
  }
  return sent;
}
