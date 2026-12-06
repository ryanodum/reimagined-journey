import type { Pool, PoolClient } from 'pg';
import { recurringTransaction } from '../../../packages/domains/src/recurring-transaction.ts';
import {
  retentionNow,
  serviceMember,
  workerPermission,
} from '../../../packages/domains/src/retention-core.ts';
import { currentAddress } from '../../../packages/domains/src/retention-reviews.ts';
import { fieldParent } from '../../../packages/domains/src/field-records-access.ts';
import { addressPermission } from '../../../packages/domains/src/retention-campaigns.ts';
import {
  postcardStatus,
  PostcardRejected,
  submitPostcard,
  type PostalOrder,
} from '../../../packages/connectors/src/postcards.ts';
import { quoteSenderAvailable } from '../../../packages/connectors/src/quote-messenger.ts';

async function finish(db: PoolClient, t: string, e: { id: string; campaign_id: string }, state: string) {
  await db.query(
    'UPDATE campaign_drip_enrollments SET state=$3,next_run_at=NULL,updated_at=now() WHERE tenant_id=$1 AND id=$2',
    [t, e.id, state],
  );
  await db.query(
    `UPDATE campaign_drafts d SET state='complete' WHERE tenant_id=$1 AND id=$2 AND kind NOT IN ('automated','referral')
    AND NOT EXISTS(SELECT FROM campaign_drip_enrollments WHERE tenant_id=$1 AND campaign_id=$2 AND state='active')`,
    [t, e.campaign_id],
  );
}
export async function drainCampaignSteps(pool: Pool, t: string) {
  return recurringTransaction(pool, t, async (db) => {
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    const now = await retentionNow(db);
    const e = (
      await db.query(
        `SELECT e.*,d.approved_by,d.subject campaign_subject,c.display_name,ten.display_name business FROM campaign_drip_enrollments e
      JOIN campaign_drafts d ON(d.tenant_id,d.id)=(e.tenant_id,e.campaign_id) JOIN clients c ON(c.tenant_id,c.id)=(e.tenant_id,e.client_id)
      JOIN tenants ten ON ten.id=e.tenant_id WHERE e.tenant_id=$1 AND e.state='active' AND d.state IN ('scheduled','running') AND e.next_run_at<=$2
      ORDER BY e.next_run_at,e.id LIMIT 1 FOR UPDATE OF e,d SKIP LOCKED`,
        [t, now],
      )
    ).rows[0];
    if (!e) return false;
    const step = (
      await db.query(
        'SELECT * FROM campaign_drip_steps WHERE tenant_id=$1 AND campaign_id=$2 AND step_position=$3',
        [t, e.campaign_id, e.current_step + 1],
      )
    ).rows[0];
    const sponsor = await serviceMember(db, t, e.approved_by);
    const eligible = (
      await db.query(
        `SELECT FROM clients cl JOIN contacts ct ON ct.tenant_id=cl.tenant_id AND ct.client_id=cl.id
      LEFT JOIN retention_primary_contacts pc ON(pc.tenant_id,pc.client_id)=(ct.tenant_id,ct.client_id)
      WHERE cl.tenant_id=$1 AND cl.id=$2 AND cl.archived_at IS NULL AND cl.merged_into IS NULL AND (pc.contact_id=ct.id OR
      (pc.contact_id IS NULL AND NOT EXISTS(SELECT FROM contacts other WHERE other.tenant_id=cl.tenant_id AND other.client_id=cl.id AND other.id<>ct.id)))
      AND coalesce((ct.communication_preferences->>'marketingAllowed')::boolean,false)
      AND NOT EXISTS(SELECT FROM contact_methods m JOIN channel_suppressions s ON s.tenant_id=m.tenant_id AND lower(s.address)=lower(m.normalized_value)
        AND s.channel=CASE WHEN m.kind='phone' THEN 'sms' ELSE 'email' END WHERE m.tenant_id=ct.tenant_id AND m.contact_id=ct.id AND s.resumed_at IS NULL)`,
        [t, e.client_id],
      )
    ).rowCount;
    if (!step || !sponsor || !eligible) {
      await db.query(
        "UPDATE postcard_orders o SET status='canceled',updated_at=now() FROM campaign_step_deliveries d WHERE d.tenant_id=$1 AND d.enrollment_id=$2 AND (o.tenant_id,o.id)=(d.tenant_id,d.postcard_id) AND o.status='queued'",
        [t, e.id],
      );
      await finish(db, t, e, eligible ? 'stopped' : 'unsubscribed');
      return true;
    }
    try {
      const b = await fieldParent(db, sponsor, { kind: 'client', id: e.client_id });
      await workerPermission(
        db,
        sponsor,
        'AP-011',
        'write',
        b.target,
        e.id,
        addressPermission(true, step.channel === 'postcard' || quoteSenderAvailable(t, step.channel)),
      );
    } catch (err) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes(String((err as { code?: string }).code))) throw err;
      await finish(db, t, e, 'stopped');
      return true;
    }
    const render = (s: string) =>
      s
        .replaceAll('{{client_name}}', e.display_name)
        .replaceAll('{{first_name}}', e.display_name.split(' ')[0])
        .replaceAll('{{business_name}}', e.business);
    let delivery = (
      await db.query(
        'SELECT * FROM campaign_step_deliveries WHERE tenant_id=$1 AND enrollment_id=$2 AND step_id=$3 FOR UPDATE',
        [t, e.id, step.id],
      )
    ).rows[0];
    if (!delivery) {
      const address =
        step.channel === 'postcard'
          ? undefined
          : await currentAddress(db, t, e.client_id, step.channel, true);
      const property =
        step.channel === 'postcard'
          ? (
              await db.query(
                'SELECT * FROM properties WHERE tenant_id=$1 AND client_id=$2 AND merged_into IS NULL AND postal_code IS NOT NULL ORDER BY id LIMIT 1',
                [t, e.client_id],
              )
            ).rows[0]
          : undefined;
      if (!property && !address) {
        await finish(db, t, e, step.channel === 'postcard' ? 'stopped' : 'unsubscribed');
        return true;
      }
      let run = e.run_id;
      if (step.step_position > 1) {
        run = (
          await db.query(
            `INSERT INTO campaign_runs(tenant_id,campaign_id,command_key,snapshot_at,approved_recipient_count,content_snapshot,automated)
          SELECT tenant_id,campaign_id,$3,$4,approved_recipient_count,$5,automated FROM campaign_runs WHERE tenant_id=$1 AND id=$2
          ON CONFLICT(tenant_id,command_key) DO UPDATE SET command_key=excluded.command_key RETURNING id`,
            [t, e.run_id, e.run_id + '/' + step.id, now, step],
          )
        ).rows[0].id;
      }
      const dest = address?.address ?? property.address_line;
      const r = (
        await db.query(
          'INSERT INTO campaign_recipients(tenant_id,run_id,client_id,email,position) VALUES($1,$2,$3,$4,$5) RETURNING id',
          [t, run, e.client_id, step.channel === 'email' ? dest : '', e.position],
        )
      ).rows[0];
      let order: string | undefined;
      if (property)
        order = (
          await db.query(
            `INSERT INTO postcard_orders(tenant_id,campaign_id,client_id,property_id,recipient_name,address_line,city,region,postal_code,country_code,front_headline,back_message)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
            [
              t,
              e.campaign_id,
              e.client_id,
              property.id,
              e.display_name,
              property.address_line,
              property.city,
              property.region,
              property.postal_code,
              property.country_code,
              render(step.postcard_template?.frontHeadline ?? step.subject ?? e.campaign_subject),
              render(step.postcard_template?.backMessage ?? step.body),
            ],
          )
        ).rows[0].id;
      delivery = (
        await db.query(
          `INSERT INTO campaign_step_deliveries(tenant_id,enrollment_id,step_id,recipient_id,channel,state,recipient,postcard_id)
        VALUES($1,$2,$3,$4,$5,'queued',$6,$7) RETURNING *`,
          [t, e.id, step.id, r.id, step.channel, dest, order],
        )
      ).rows[0];
      if (address)
        await db.query(
          `INSERT INTO retention_deliveries(tenant_id,id,requested_by,client_id,contact_id,campaign_recipient_id,channel,address,subject,body,due_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            t,
            delivery.id,
            e.approved_by,
            e.client_id,
            address.id,
            r.id,
            step.channel,
            address.address,
            render(step.subject ?? e.campaign_subject),
            render(step.body),
            now,
          ],
        );
      await db.query(
        "UPDATE campaign_drafts SET state='running' WHERE tenant_id=$1 AND id=$2 AND state='scheduled'",
        [t, e.campaign_id],
      );
      return true;
    }
    let state: string, ref: string | undefined;
    if (delivery.postcard_id) {
      const order = (
        await db.query('SELECT * FROM postcard_orders WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
          t,
          delivery.postcard_id,
        ])
      ).rows[0];
      try {
        if (order.status === 'queued') {
          const ack = await submitPostcard(t, order as PostalOrder);
          await db.query(
            "UPDATE postcard_orders SET status='submitted',provider=$3,external_order_id=$4,updated_at=now() WHERE tenant_id=$1 AND id=$2",
            [t, order.id, ack.provider, ack.ref],
          );
          return true;
        }
        ref = order.external_order_id;
        state = await postcardStatus(t, ref!, order.status);
      } catch (error) {
        if (!(error instanceof PostcardRejected)) {
          await db.query(
            "UPDATE campaign_drip_enrollments SET next_run_at=$3::timestamptz+interval '10 minutes' WHERE tenant_id=$1 AND id=$2",
            [t, e.id, now],
          );
          return true;
        }
        state = 'failed';
      }
      await db.query('UPDATE postcard_orders SET status=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2', [
        t,
        order.id,
        state,
      ]);
      if (state === 'delivered') {
        await db.query(
          'UPDATE campaign_recipients SET received_at=$3,provider_message_id=$4 WHERE tenant_id=$1 AND id=$2',
          [t, delivery.recipient_id, now, ref],
        );
        await db.query(
          "INSERT INTO campaign_receipts(tenant_id,recipient_id,event_type,provider_event_id,occurred_at) VALUES($1,$2,'delivered',$3,$4) ON CONFLICT DO NOTHING",
          [t, delivery.recipient_id, ref + '/delivered', now],
        );
      }
    } else {
      const receipt = (
        await db.query('SELECT state,provider_ref FROM retention_deliveries WHERE tenant_id=$1 AND id=$2', [
          t,
          delivery.id,
        ])
      ).rows[0];
      state = receipt.state;
      ref = receipt.provider_ref;
    }
    if (state === 'delivered') {
      await db.query(
        "UPDATE campaign_step_deliveries SET state='delivered',provider_ref=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2",
        [t, delivery.id, ref],
      );
      const next = (
        await db.query(
          'SELECT delay_days FROM campaign_drip_steps WHERE tenant_id=$1 AND campaign_id=$2 AND step_position=$3',
          [t, e.campaign_id, step.step_position + 1],
        )
      ).rows[0];
      await db.query(
        'UPDATE campaign_drip_enrollments SET current_step=$3,next_run_at=$4::timestamptz+make_interval(days=>$5),updated_at=now() WHERE tenant_id=$1 AND id=$2',
        [t, e.id, step.step_position, now, next?.delay_days ?? 0],
      );
      if (!next) await finish(db, t, e, 'completed');
    } else if (['failed', 'cancelled', 'canceled', 'uncertain'].includes(state)) {
      await db.query(
        'UPDATE campaign_step_deliveries SET state=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2',
        [t, delivery.id, state === 'uncertain' ? 'uncertain' : 'failed'],
      );
      await finish(db, t, e, 'stopped');
    } else {
      await db.query(
        'UPDATE campaign_drip_enrollments SET next_run_at=$3::timestamptz+make_interval(secs=>$4) WHERE tenant_id=$1 AND id=$2',
        [t, e.id, now, delivery.postcard_id ? (ref?.startsWith('sim-postcard-') ? 0 : 3600) : 10],
      );
    }
    return true;
  });
}
