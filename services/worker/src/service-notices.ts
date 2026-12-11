import {prepareSms,nextSmsWindow} from '../../../packages/domains/src/comms-provisioning.ts';
import {receiptSenderStillAllowed} from '../../../packages/domains/src/receipt-deliveries.ts';
import type { Pool, PoolClient } from 'pg';
import { vehicleTransaction as tx } from '../../api/src/vehicle.ts';
import * as N from '../../../packages/domains/src/service-notices.ts';
import { reveal, seal } from '../../../packages/domains/src/receptionist-core.ts';
import {
  prepareDispatch,
  type Envelope,
} from '../../../packages/connectors/src/quote-messenger.ts';
import { authorize, type Grant, type TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
type Event = { id: string; kind: string; target_id: string; record_version: string };
export async function workerGrant(
  db: PoolClient,
  p: TrustedPolicyContext,
  feature: string,
  target: { tenantId: string; id: string },
  lineage: string,
  consent: { purposeAllowed: boolean; optedOut: boolean; verifiedSender: boolean }
) {
  const t = p.account.id,
    grants = (
      await db.query<Grant>(
        "SELECT capability resource,action,'all' scope,'allow' effect FROM principal_capabilities WHERE principal='worker'"
      )
    ).rows;
  const c: TrustedPolicyContext = {
    ...p,
    grants,
    principal: {
      id: lineage,
      tenantId: t,
      kind: 'worker',
      active: true,
      featureScopes: [feature],
      targetIds: [target.id],
      expiresAt: p.principal.expiresAt,
    },
    evidence: {
      ...p.evidence,
      communication: consent,
      worker: {
        eventId: lineage,
        tenantId: t,
        featureId: feature,
        targetId: target.id,
        initiatorActive: true,
        duplicate: false,
      },
    },
  };
  return authorize(c, { featureId: feature, surface: 'worker', operation: 'write', target }).allowed;
}
async function contacts(db: PoolClient, t: string, client: string) {
  return (
    await db.query<{ id: string }>(
      'SELECT id FROM contacts WHERE tenant_id=$1 AND client_id=$2 ORDER BY billing_contact DESC,id',
      [t, client]
    )
  ).rows;
}
async function currentCloseClient(db: PoolClient, tenant: string, job: string, version: string) {
  const result = await db.query<{ client_id: string }>(
    `SELECT j.client_id FROM jobs j WHERE j.tenant_id=$1 AND j.id=$2 AND j.status='closed'
       AND $3::bigint=(SELECT max(e.record_version) FROM service_notice_events e
         WHERE e.tenant_id=j.tenant_id AND e.target_id=j.id AND e.kind='job_closed')`,
    [tenant, job, version]
  );
  return result.rows[0]?.client_id;
}
async function refresh(db: PoolClient, t: string, e: Event) {
  const cfg = await N.noticeSettings(db, t);
  if (e.kind === 'job_closed') {
    if (!cfg.followup || !cfg.author) return;
    const client = await currentCloseClient(db, t, e.target_id, e.record_version);
    if (
      !client ||
      (
        await db.query(
          "SELECT FROM service_notice_deliveries WHERE tenant_id=$1 AND job_id=$2 AND extra->>'closeVersion'=$3 LIMIT 1",
          [t, e.target_id, e.record_version]
        )
      ).rowCount
    )
      return;
    const p = await N.liveNoticePolicy(db, t, cfg.author);
    if (!p) return;
    for (const c of await contacts(db, t, client)) {
      const rec = await N.eligibleRecipient(db, t, client, c.id, 'email', 'followup');
      if (
        !rec?.consent.purposeAllowed ||
        rec.consent.optedOut ||
        !(await workerGrant(
          db,
          p,
          'CC-013',
          { tenantId: t, id: client },
          'close-' + e.id,
          rec.consent
        ))
      )
        continue;
      try {
        await N.createServiceDelivery(db, p, {
          purpose: 'followup',
          client,
          contact: c.id,
          channel: 'email',
          job: e.target_id,
          survey: cfg.survey,
          extra: { automatic: true, closeVersion: e.record_version },
        });
      } catch (err) {
        if (!(err instanceof N.NoticeError)) throw err;
      }
    }
    return;
  }
  let s;
  try {
    s = await N.appointment(db, t, e.target_id);
  } catch (err) {
    if (err instanceof N.NoticeError && err.code === 'NOT_FOUND') return;
    throw err;
  }
  await db.query(
    "UPDATE appointment_notices SET status='cancelled',cancel_reason='appointment_changed' WHERE tenant_id=$1 AND schedule_item_id=$2 AND status='scheduled' AND (revision<>$3 OR NOT $4 OR rule_id IS NOT NULL AND EXISTS(SELECT FROM reminder_rules r WHERE r.tenant_id=$1 AND r.id=appointment_notices.rule_id AND NOT r.enabled))",
    [t, s.item, s.revision, s.state === 'open' && !!s.day]
  );
  if (!s.day || s.state !== 'open' || Number(e.record_version) !== s.revision) return;
  const all = await contacts(db, t, s.client);
  if (e.kind === 'assessment_approved' && cfg.booking && cfg.author) {
    for (const c of all)
      await db.query(
        `INSERT INTO appointment_notices(tenant_id,request_id,kind,revision,due_at,status,schedule_item_id,contact_id,channel,sender_id)VALUES($1,$2,'booking',$3,now(),'scheduled',$4,$5,'email',$6) ON CONFLICT DO NOTHING`,
        [t, s.request, s.revision, s.item, c.id, cfg.author]
      );
  }
  const schedules = (
    await db.query(
      'SELECT id,channel,offset_minutes,local_send_time::text fixed,configured_by author FROM reminder_rules WHERE tenant_id=$1 AND subject_kind=$2 AND enabled AND configured_by IS NOT NULL',
      [t, s.kind]
    )
  ).rows;
  for (const rule of schedules) {
    if (!s.starts && rule.channel === 'sms' && !rule.fixed) continue;
    const due = (
      await db.query(
        `SELECT CASE
             WHEN $1::time IS NOT NULL THEN (($2::date-floor($3::numeric/1440)::int+$1::time) AT TIME ZONE $4)
             WHEN $5::timestamptz IS NOT NULL THEN $5::timestamptz-$3::int*interval '1 minute'
             ELSE (($2::date+time '08:00') AT TIME ZONE $4)-$3::int*interval '1 minute' END AS due`,
        [rule.fixed, s.day, rule.offset_minutes, s.zone, s.starts]
      )
    ).rows[0].due;
    if (
      (due < new Date() && s.starts && s.starts < new Date()) ||
      new Date(s.day + 'T00:00:00Z').valueOf() + 2 * 86400000 < Date.now()
    )
      continue;
    for (const c of all) {
      const rec = await N.eligibleRecipient(db, t, s.client, c.id, rule.channel, 'reminder');
      if (!rec?.consent.purposeAllowed || rec.consent.optedOut) continue;
      await db.query(
        `INSERT INTO appointment_notices(tenant_id,visit_id,request_id,rule_id,kind,revision,due_at,status,schedule_item_id,contact_id,channel,sender_id)VALUES($1,$2,$3,$4,'reminder',$5,$6,'scheduled',$7,$8,$9,$10) ON CONFLICT(tenant_id,rule_id,schedule_item_id,revision,contact_id) WHERE rule_id IS NOT NULL DO UPDATE SET due_at=excluded.due_at,channel=excluded.channel,sender_id=excluded.sender_id,status='scheduled',cancel_reason=NULL WHERE appointment_notices.message_id IS NULL AND appointment_notices.status IN('scheduled','cancelled')`,
        [
          t,
          s.visit,
          s.kind === 'assessment' ? s.request : null,
          rule.id,
          s.revision,
          due,
          s.item,
          c.id,
          rule.channel,
          rule.author,
        ]
      );
    }
  }
}
async function materialize(db: PoolClient, t: string) {
  const row = (
    await db.query(
      "SELECT n.* FROM appointment_notices n WHERE n.tenant_id=$1 AND n.status='scheduled' AND n.message_id IS NULL AND n.sender_id IS NOT NULL AND n.due_at<=now() ORDER BY n.due_at,n.id LIMIT 1 FOR UPDATE SKIP LOCKED",
      [t]
    )
  ).rows[0];
  if (!row) return false;
  let permitted = false;
  try {
    const s = await N.appointment(db, t, row.schedule_item_id),
      p = await N.liveNoticePolicy(db, t, row.sender_id),
      feature = N.features[row.kind as N.Purpose],
      c = await N.eligibleRecipient(db, t, s.client, row.contact_id, row.channel, row.kind);
    if (
      p &&
      s.state === 'open' &&
      s.day &&
      s.revision === Number(row.revision) &&
      c?.allowed &&
      !c.optout &&
      (row.manual || (await workerGrant(db, p, feature, { tenantId: t, id: s.item }, row.id, c.consent)))
    ) {
      await N.createServiceDelivery(db, p, {
        purpose: row.kind,
        client: s.client,
        contact: row.contact_id,
        channel: row.channel,
        slot: s,
        notice: row.id,
        body: row.body_override ?? undefined,
        subject: row.subject_override ?? undefined,
        eta: row.eta_minutes ?? undefined,
        extra: { automatic: !row.manual, replyMemberId: row.reply_member_id ?? undefined },
      });
      permitted = true;
    }
  } catch (err) {
    if (!(err instanceof N.NoticeError)) throw err;
  }
  if (!permitted)
    await db.query(
      "UPDATE appointment_notices SET status='skipped',cancel_reason='permission_or_schedule_changed' WHERE tenant_id=$1 AND id=$2",
      [t, row.id]
    );
  return true;
}
async function prepare(db: PoolClient, t: string) {
  await db.query(
    "UPDATE service_notice_deliveries SET state=CASE WHEN send_started_at IS NULL THEN 'queued' ELSE 'uncertain' END WHERE tenant_id=$1 AND state='submitting' AND submitted_at<now()-interval '2 minutes'",
    [t]
  );
  const d = (
    await db.query(
      `SELECT d.*,m.body_ciphertext,m.subject,m.reply_to,n.schedule_item_id,n.revision::int AS notice_revision,n.status AS notice_status FROM service_notice_deliveries d JOIN communication_messages m ON(m.tenant_id,m.id)=(d.tenant_id,d.id) LEFT JOIN appointment_notices n ON(n.tenant_id,n.id)=(d.tenant_id,d.notice_id) WHERE d.tenant_id=$1 AND d.state='queued' AND d.next_at<=now() ORDER BY d.next_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`,
      [t]
    )
  ).rows[0];
  if (!d) return null;
  const p = await N.liveNoticePolicy(db, t, d.member_id),
    c = await N.eligibleRecipient(db, t, d.client_id, d.contact_id, d.channel, d.purpose);
  let allowed = !!p && !!c && c.address === d.recipient && c.allowed && !c.optout;
  if (allowed && d.purpose === 'followup' && d.extra.automatic) {
    const config = await N.noticeSettings(db, t);
    allowed = config.followup && await currentCloseClient(db, t, d.job_id, d.extra.closeVersion) === d.client_id;
  }
  try {
    if (allowed && p && c) {
      const s = d.schedule_item_id ? await N.appointment(db, t, d.schedule_item_id) : null;
      const target = s
        ? await N.appointmentTarget(db, t, s)
        : {
            tenantId: t,
            id: d.client_id,
            ...(await (
              await import('../../../packages/domains/src/crm.ts')
            ).clientPolicyTarget(db, { tenantId: t }, d.client_id)),
          };
      if (
        s &&
        (s.state !== 'open' ||
          !s.day ||
          s.revision !== d.notice_revision ||
          d.notice_status !== 'scheduled')
      )
        allowed = false;
      N.decide(p, d.feature_id, target, c.consent);
      if (d.channel === 'email' && allowed) {
        const cfg = await N.noticeSettings(db, t);
        const recordTarget = s
          ? target
          : d.job_id
            ? await (
                await import('../../../packages/domains/src/jobs-access.ts')
              ).jobTarget(db, t, d.job_id)
            : undefined;
        const next = await N.replyDelegate(
          db,
          t,
          d.extra.workType ?? 'general',
          d.member_id,
          cfg.email || d.reply_to,
          d.client_id,
          d.extra.replyMemberId,
          recordTarget
        );
        if (next.address !== d.reply_to) {
          await db.query('UPDATE communication_messages SET reply_to=$3 WHERE tenant_id=$1 AND id=$2', [
            t,
            d.id,
            next.address,
          ]);
          d.reply_to = next.address;
        }
      }
      if (d.extra.automatic)
        allowed = allowed && (await workerGrant(db, p, d.feature_id, target, d.id, c.consent));
    }
  } catch (e) {
    if (e instanceof N.NoticeError) allowed = false;
    else throw e;
  }
  const cc = (d.extra.cc ?? []) as string[],
    bcc = (d.extra.bcc ?? []) as string[];
  if (
    [...cc, ...bcc].length &&
    (
      await db.query(
        "SELECT FROM channel_suppressions WHERE tenant_id=$1 AND channel='email' AND address=ANY($2::text[]) AND resumed_at IS NULL LIMIT 1",
        [t, [...cc, ...bcc]]
      )
    ).rowCount
  )
    allowed = false;
  if (!allowed) {
    await db.query(
      "UPDATE service_notice_deliveries SET state='suppressed' WHERE tenant_id=$1 AND id=$2",
      [t, d.id]
    );
    if (d.notice_id)
      await db.query(
        "UPDATE appointment_notices SET status='skipped' WHERE tenant_id=$1 AND id=$2 AND status='scheduled'",
        [t, d.notice_id]
      );
    return { skip: true } as const;
  }
  if(d.channel==='sms' && d.extra.automatic && ['reminder','followup'].includes(d.purpose)){
    const due=await nextSmsWindow(db,t);
    if(due){await db.query('UPDATE service_notice_deliveries SET next_at=$3 WHERE tenant_id=$1 AND id=$2',[t,d.id,due]);return {skip:true} as const;}
  }
  let body = await reveal(db, t, d.id, d.body_ciphertext);
  const cfg = await N.noticeSettings(db, t);
  if (d.schedule_item_id && cfg.suppress) {
    const text = body
      .split('\n')
      .filter((l) => !l.startsWith('View or confirm your appointment: '))
      .join('\n');
    if (text !== body) {
      body = text;
      await db.query(
        'UPDATE communication_messages SET body_ciphertext=$3 WHERE tenant_id=$1 AND id=$2',
        [t, d.id, await seal(db, t, d.id, body)]
      );
    }
  }
  const files = (
    await db.query<{ name: string; mime: string; bytes: Buffer }>(
      'SELECT file_name name,mime_type mime,bytes FROM service_notice_files WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND member_id=$3 AND client_id=$4',
      [t, d.extra.fileIds ?? [], d.member_id, d.client_id]
    )
  ).rows;
  await db.query(
    "UPDATE service_notice_deliveries SET state='submitting',send_started_at=NULL,attempts=attempts+1,submitted_at=now() WHERE tenant_id=$1 AND id=$2",
    [t, d.id]
  );
  const escape = (text: string) =>
    text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const html =
    d.channel === 'email'
      ? '<main><h2>' +
        escape(cfg.business) +
        '</h2><p>' +
        escape(body).replaceAll('\n', '<br>') +
        '</p></main>'
      : undefined;
  const envelope: Envelope = {
    html,
    id: d.id,
    tenantId: t,
    channel: d.channel,
    recipient: d.recipient,
    subject: d.subject ?? '',
    body,
    files,
    cc,
    bcc,
    replyTo: d.reply_to ?? undefined,
    callbackKind: 'service-notices',
  };
  return { skip: false, id: d.id, notice: d.notice_id, attempt: d.attempts + 1, envelope } as const;
}
export async function drainServiceNotices(pool: Pool, t: string, limit = 30) {
  for (let n = 0; n < limit; n++) {
    const processed = await tx(pool, t, async (db) => {
      const e = (
        await db.query<Event>(
          'SELECT * FROM service_notice_events WHERE tenant_id=$1 AND processed_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED',
          [t]
        )
      ).rows[0];
      if (!e) return false;
      await refresh(db, t, e);
      await db.query(
        'UPDATE service_notice_events SET processed_at=now() WHERE tenant_id=$1 AND id=$2',
        [t, e.id]
      );
      return true;
    });
    if (!processed) break;
  }
  for (let n = 0; n < limit; n++) {
    if (!(await tx(pool, t, (db) => materialize(db, t)))) break;
  }
  let delivered = 0;
  for (let n = 0; n < limit; n++) {
    const work = await tx(pool, t, (db) => prepare(db, t));
    if (!work) break;
    if (work.skip) continue;
    const dispatch = await tx(pool,t,async db=>{
      const started = await db.query("UPDATE service_notice_deliveries SET send_started_at=clock_timestamp(),submitted_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND attempts=$3 AND state='submitting' AND send_started_at IS NULL",[t,work.id,work.attempt]);
      if(!started.rowCount) return null;
      const m=work.envelope;
      if(m.channel==='sms'){
        const sms=await prepareSms(db,t,work.id,m.recipient,m.body);
        if(sms.address===undefined){
          await db.query("UPDATE service_notice_deliveries SET state='failed',error_code=$3 WHERE tenant_id=$1 AND id=$2",[t,work.id,sms.error]);
          if(work.notice) await db.query("UPDATE appointment_notices SET status='skipped' WHERE tenant_id=$1 AND id=$2",[t,work.notice]);
          return null;
        }
        m.recipient=sms.address;
      }
      return prepareDispatch(db,m);
    });
    if (!dispatch) continue;
    const result=await dispatch(fn=>tx(pool,t,fn));
    await tx(pool, t, async (db) => {
      if (result.state === 'sent') {
        await db.query(
          "UPDATE service_notice_deliveries SET state='sent',provider_ref=$3 WHERE tenant_id=$1 AND id=$2",
          [t, work.id, result.providerRef]
        );
        await db.query(
          'UPDATE communication_messages SET sent_at=coalesce(sent_at,now()),provider_message_id=$3 WHERE tenant_id=$1 AND id=$2',
          [t, work.id, result.providerRef]
        );
        await db.query(
          "INSERT INTO message_delivery_events(tenant_id,message_id,event_type,provider_event_key,occurred_at)VALUES($1,$2,'sent',$3,now()) ON CONFLICT DO NOTHING",
          [t, work.id, 'service:' + result.providerRef]
        );
        if (work.notice)
          await db.query("UPDATE appointment_notices SET status='sent' WHERE tenant_id=$1 AND id=$2", [
            t,
            work.notice,
          ]);
        delivered++;
      } else
        await db.query(
          "UPDATE service_notice_deliveries SET state=CASE WHEN $3='retryable' AND attempts<8 THEN 'queued' WHEN $3='uncertain' THEN 'uncertain' ELSE 'failed' END,next_at=now()+least(3600,2^attempts)::int*interval '1 second' WHERE tenant_id=$1 AND id=$2",
          [t, work.id, result.state]
        );
    });
  }
  for (let i = 0; i < limit; i++) {
    if (!(await deliverLocalReceipts(pool, t))) break;
  }
  for (let i = 0; i < limit; i++) if (!(await enqueueBillingReceipt(pool, t))) break;
  return delivered;
}

async function deliverLocalReceipts(pool: Pool, t: string) {
  if (process.env.NODE_ENV === 'production' || process.env.FSM_QUOTE_MESSAGES_MODE === 'production')
    return;
  const { localKey, simCallback } = await import('../../../packages/connectors/src/telephony.ts');
  if (process.env.FSM_TELEPHONY_MODE === 'production') return;
  const r = await tx(pool, t, async (db) => {
    const row = (
      await db.query(
        "UPDATE service_notice_sim_mailbox m SET callback_attempts=callback_attempts+1,callback_due_at=now()+least(900,5*2^callback_attempts)::int*interval '1 second' FROM (SELECT b.id FROM service_notice_sim_mailbox b JOIN service_notice_deliveries d ON(d.tenant_id,d.id)=(b.tenant_id,b.id) WHERE b.tenant_id=$1 AND b.acknowledged_at IS NULL AND b.callback_due_at<=now() AND d.state='sent' AND b.callback_attempts<8 ORDER BY b.callback_due_at LIMIT 1 FOR UPDATE OF b SKIP LOCKED) c WHERE m.tenant_id=$1 AND m.id=c.id RETURNING m.id",
        [t]
      )
    ).rows[0];
    return row ? { id: row.id, key: await localKey(db, t) } : null;
  });
  if (!r) return false;
  let ok = false;
  try {
    const remote = await simCallback(r.key, '/webhooks/service-notices/simulator/' + t + '/' + r.id, {
      MessageSid: 'sim-' + r.id,
      Status: 'delivered',
    });
    ok = remote.ok;
  } catch {}
  if (ok)
    await tx(pool, t, (db) =>
      db.query(
        'UPDATE service_notice_sim_mailbox SET acknowledged_at=now() WHERE tenant_id=$1 AND id=$2',
        [t, r.id]
      )
    );
  return true;
}

async function enqueueBillingReceipt(pool: Pool, t: string) {
  return tx(pool, t, async (db) => {
    const item = (
      await db.query(
        "SELECT id,receipt_id,contact_id,requested_by FROM service_receipt_mail WHERE tenant_id=$1 AND state='pending' ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED",
        [t]
      )
    ).rows[0];
    if (!item) return false;
    const allowed=!item.requested_by||await receiptSenderStillAllowed(db,t,item.requested_by,item.receipt_id);
    const recipient = allowed && (
      await db.query(
        `SELECT c.id,m.normalized_value AS email,r.customer_copy info,r.pdf FROM contacts c
   LEFT JOIN contact_notice_preferences pref ON(pref.tenant_id,pref.contact_id)=(c.tenant_id,c.id) AND pref.purpose='receipt'
   JOIN financial_receipt_files r ON r.tenant_id=c.tenant_id AND r.receipt_id=$3
   JOIN LATERAL(SELECT normalized_value FROM contact_methods WHERE tenant_id=c.tenant_id AND contact_id=c.id AND kind='email' ORDER BY is_primary DESC,id LIMIT 1)m ON true
   WHERE c.tenant_id=$1 AND c.id=$2 AND coalesce((c.communication_preferences->>'emailAllowed')::boolean,true)
   AND (c.billing_contact OR EXISTS(SELECT FROM property_contacts pc WHERE pc.tenant_id=c.tenant_id AND pc.contact_id=c.id AND pc.billing_contact))
   AND coalesce(pref.allowed,$4::boolean) AND ($4::boolean OR r.refund_id IS NULL) AND fsm.receipt_contact_scope($1,r.payment_id,c.id) AND NOT EXISTS(SELECT FROM channel_suppressions s WHERE s.tenant_id=c.tenant_id AND s.channel='email' AND s.address=m.normalized_value AND s.resumed_at IS NULL)
   AND EXISTS(SELECT FROM subscriptions s JOIN tenants a ON a.id=s.tenant_id WHERE a.id=$1 AND a.access_state='open' AND s.state='paid' AND s.valid_during @> now())`,
        [t, item.contact_id, item.receipt_id, !!item.requested_by]
      )
    ).rows[0];
    if (recipient) {
      const { sendHubNotification } = await import('../../../packages/domains/src/client-hub-mail.ts');
      const info = recipient.info;
      await sendHubNotification(
        db,
        t,
        item.contact_id,
        {
          recipient: recipient.email,
          subject: info.business + ' · ' + info.kind,
          body: info.kind + ' ' + info.receiptNumber + ' is attached.',
          attachments: [
            { filename: info.receiptNumber + '.pdf', content: recipient.pdf.toString('base64') },
          ],
        },
        item.id
      );
    }
    await db.query('UPDATE service_receipt_mail SET state=$3 WHERE tenant_id=$1 AND id=$2', [
      t,
      item.id,
      recipient ? 'queued' : 'suppressed',
    ]);
    return true;
  });
}
