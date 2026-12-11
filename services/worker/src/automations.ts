import { formatMinor } from '../../../packages/domains/src/quote-pdf.ts';
import { appendSmsOptOutFooter } from '../../../packages/domains/src/sms-opt-out.ts';
import { requireHubOrigin } from '../../../packages/domains/src/hub-origin.ts';
import {prepareSms,nextSmsWindow} from '../../../packages/domains/src/comms-provisioning.ts';
import type { Pool, PoolClient } from 'pg';
import { recurringTransaction } from '../../../packages/domains/src/recurring-transaction.ts';
import {
  memberPolicyColumns,
  policyFromMemberRow,
  type LiveRow,
} from '../../../packages/domains/src/member-policy.ts';
import {
  automationAccess,
  matches,
  type Condition,
  type Action,
} from '../../../packages/domains/src/automations.ts';
import { authorize, type Grant } from '../../../packages/policy/src/index.ts';
import {
  ProductionQuoteMessenger,prepareDispatch,
  tenantSenderAvailable,
  simulatedMessagingFailure,
  type Envelope,
  type QuoteMessenger,
} from '../../../packages/connectors/src/quote-messenger.ts';
type Execution = {
  id: string;
  definition_id: string;
  quote_id: string | null;
  invoice_id: string | null;
  job_id: string | null;
  visit_id: string | null;
  payment_id: string | null;
  membership_id: string | null;
  configured_by: string;
  enabled: boolean;
  source_event_id: string;
  name: string;
};
const join =
  'FROM automation_executions e JOIN automation_definitions d ON (d.tenant_id,d.id)=(e.tenant_id,e.definition_id)';
async function eligible(db: PoolClient, t: string, e: Execution) {
  if (!e.enabled) return false;
  const row = (
    await db.query<LiveRow>(
      `SELECT statement_timestamp() AS "asOf",now()+interval '5 minutes' AS "expiresAt",${memberPolicyColumns} FROM tenants t JOIN members m ON m.tenant_id=t.id AND m.id=$2 AND m.state='active' WHERE t.id=$1`,
      [t, e.configured_by],
    )
  ).rows[0];
  if (!row) return false;
  const staff = policyFromMemberRow(row, t, e.configured_by, 'authenticated_service', true);
  try {
    automationAccess(staff, 'AP-098');
  } catch {
    return false;
  }
  const grants = (
    await db.query<Grant>(
      "SELECT capability resource,action,'all' scope,'allow' effect FROM principal_capabilities WHERE principal='worker'",
    )
  ).rows;
  const id = e.quote_id ?? e.invoice_id ?? e.job_id ?? e.visit_id ?? e.payment_id ?? e.membership_id!;
  return authorize(
    {
      ...staff,
      grants,
      principal: {
        kind: 'worker',
        id: e.id,
        tenantId: t,
        active: true,
        expiresAt: staff.principal.expiresAt,
        featureScopes: ['AP-098'],
        targetIds: [id],
      },
      evidence: {
        ...staff.evidence,
        worker: {
          eventId: e.source_event_id,
          tenantId: t,
          targetId: id,
          featureId: 'AP-098',
          initiatorActive: true,
          duplicate: false,
        },
      },
    },
    { featureId: 'AP-098', operation: 'write', surface: 'worker', target: { tenantId: t, id } },
  ).allowed;
}
interface Document {
  client: string;
  label: string;
  business: string;
  client_id: string;
  status: string;
  items: string[];
  tags: string[];
  value_minor: string;
  currency:string; date:string; tenant_id:string;
}
async function document(db: PoolClient, t: string, e: Execution) {
  const quote = !!e.quote_id;
  if (!quote && !e.invoice_id) {
    const jobValue =
      'coalesce((SELECT sum(round(l.quantity*l.unit_price_minor)) FROM job_lines l WHERE l.tenant_id=j.tenant_id AND l.job_id=j.id),0)';
    const jobItems =
      'ARRAY(SELECT description FROM job_lines l WHERE l.tenant_id=j.tenant_id AND l.job_id=j.id ORDER BY id)';
    const relation = e.job_id
      ? `SELECT j.tenant_id,j.client_id,j.title label,j.status,${jobValue} value_minor,${jobItems} items FROM jobs j WHERE j.tenant_id=$1 AND j.id=$2`
      : e.visit_id
        ? `SELECT j.tenant_id,j.client_id,j.title label,CASE WHEN v.completed_at IS NULL THEN 'scheduled' ELSE 'completed' END status,${jobValue} value_minor,${jobItems} items FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) WHERE v.tenant_id=$1 AND v.id=$2`
        : e.payment_id
          ? "SELECT tenant_id,client_id,method label,'received' status,principal_minor value_minor,'{}'::text[] items FROM payments WHERE tenant_id=$1 AND id=$2"
          : "SELECT m.tenant_id,m.client_id,o.name label,m.state status,o.fee_minor value_minor,'{}'::text[] items FROM service_memberships m JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id) WHERE m.tenant_id=$1 AND m.id=$2";
    return (
      await db.query<Document>(
        `SELECT d.*,d.value_minor::text,c.display_name client,t.display_name business,t.currency,
        (coalesce((SELECT occurred_at FROM automation_events WHERE tenant_id=t.id AND id=$3),now()) AT TIME ZONE t.timezone)::date::text date,
      ARRAY(SELECT k.label FROM client_tag_assignments a JOIN client_tags k ON(k.tenant_id,k.id)=(a.tenant_id,a.tag_id) WHERE a.tenant_id=c.tenant_id AND a.client_id=c.id) tags
      FROM (${relation}) d JOIN clients c ON(c.tenant_id,c.id)=(d.tenant_id,d.client_id) JOIN tenants t ON t.id=d.tenant_id`,
        [t, e.job_id ?? e.visit_id ?? e.payment_id ?? e.membership_id, e.source_event_id],
      )
    ).rows[0];
  }
  // Column and table identifiers below are selected solely from the two internal document types.
  return (
    await db.query<Document>(
      `SELECT c.id client_id,c.display_name client,b.display_name business,d.tenant_id,d.currency,(now() AT TIME ZONE b.timezone)::date::text date,
 ${quote ? 'coalesce((SELECT sum(round(quantity*unit_price_minor)) FROM quote_lines WHERE tenant_id=d.tenant_id AND quote_id=d.id AND is_selected),0)' : 'd.total_minor'}::text value_minor,
 d.${quote ? 'quote_number' : 'number'} label,d.${quote ? 'status' : 'state'} status,
 ARRAY(SELECT l.${quote ? 'name' : 'description'} FROM ${quote ? 'quote_lines' : 'invoice_lines'} l WHERE l.tenant_id=d.tenant_id AND l.${quote ? 'quote_id' : 'invoice_id'}=d.id ${quote ? 'AND l.is_selected' : ''}) items,
 ARRAY(SELECT k.label FROM client_tag_assignments a JOIN client_tags k ON (k.tenant_id,k.id)=(a.tenant_id,a.tag_id) WHERE a.tenant_id=c.tenant_id AND a.client_id=c.id) tags
 FROM ${quote ? 'quotes' : 'invoices'} d JOIN clients c ON (c.tenant_id,c.id)=(d.tenant_id,d.client_id) JOIN tenants b ON b.id=d.tenant_id WHERE d.tenant_id=$1 AND d.id=$2`,
      [t, e.quote_id ?? e.invoice_id],
    )
  ).rows[0];
}
interface ActionRow {
  id: string;
  action: Action['action'];
  action_payload: NonNullable<Action['payload']>;
  tag_value: string;
  subject: string;
  body: string;
}
function render(s: string, d: Document) {
  const origin = s.includes('{{link}}')
    ? requireHubOrigin({ message: 'Configure FSM_HUB_ORIGIN for customer links.' })
    : undefined;
  const vars: Record<string, string> = {
    client: d.client,
    document: d.label,
    business: d.business,
    amount: formatMinor(d.value_minor, d.currency),
    date: d.date,
    link: origin ? new URL('/?tenant=' + encodeURIComponent(d.tenant_id), origin).href : '',
  };
  return s.replace(/\{\{(client|document|business|amount|date|link)\}\}/g, (_, k: string) => vars[k]);
}
async function notice(db: PoolClient, t: string, e: Execution, d: Document, a: ActionRow) {
  const recipients = (
    await db.query<{ channel: 'sms' | 'email'; recipient: string }>(
      a.action === 'send_sms' || (!e.invoice_id && !e.quote_id)
        ? `SELECT DISTINCT CASE WHEN m.kind='phone' THEN 'sms' ELSE 'email' END channel,m.normalized_value recipient
           FROM contacts ct JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(ct.tenant_id,ct.id)
           WHERE ct.tenant_id=$1 AND ct.client_id=$2 AND m.is_primary AND
           CASE WHEN m.kind='phone' THEN coalesce((ct.communication_preferences->>'smsAllowed')::boolean,false)
           ELSE coalesce((ct.communication_preferences->>'emailAllowed')::boolean,true) AND $3<>'send_sms' END
           AND NOT EXISTS(SELECT FROM channel_suppressions s WHERE s.tenant_id=ct.tenant_id AND s.channel=CASE WHEN m.kind='phone' THEN 'sms' ELSE 'email' END
             AND s.address=m.normalized_value AND s.resumed_at IS NULL AND scope='all')`
        : e.quote_id
          ? `SELECT DISTINCT q.channel,m.recipient FROM quote_deliveries q JOIN quote_message_queue m ON m.tenant_id=q.tenant_id AND m.delivery_id=q.id AND m.reminder_id IS NULL WHERE q.tenant_id=$1 AND q.quote_id=$2 AND q.revision=(SELECT max(revision) FROM quote_deliveries WHERE tenant_id=$1 AND quote_id=$2) AND q.delivery_state IN('sent','queued')`
          : `SELECT DISTINCT channel,recipient_ref recipient FROM invoice_deliveries WHERE tenant_id=$1 AND invoice_id=$2 AND kind='delivery' AND state IN ('sent','queued') AND channel IN ('email','sms') AND document_revision=(SELECT max(document_revision) FROM invoice_deliveries WHERE tenant_id=$1 AND invoice_id=$2 AND channel IN ('sms','email'))`,
      a.action === 'send_sms' || (!e.invoice_id && !e.quote_id)
        ? [t, d.client_id, a.action]
        : [t, e.quote_id ?? e.invoice_id],
    )
  ).rows;
  for (const r of recipients) {
    const body = render(a.action_payload?.body ?? a.body, d);
    await db.query(
      'INSERT INTO automation_notices(tenant_id,execution_id,action_id,client_id,channel,recipient,subject,body) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
      [
        t,
        e.id,
        a.id,
        d.client_id,
        r.channel,
        r.recipient,
        render(a.subject ?? '', d),
        r.channel === 'sms' ? appendSmsOptOutFooter(body) : body,
      ],
    );
  }
  return recipients.length;
}
export async function drainAutomation(pool: Pool, t: string, at?: Date) {
  return recurringTransaction(pool, t, async (db) => {
    const e = (
      await db.query<Execution>(
        `SELECT e.id,e.definition_id,e.quote_id,e.invoice_id,e.job_id,e.visit_id,e.payment_id,e.membership_id,e.source_event_id,d.configured_by,d.enabled,d.name ${join} WHERE e.tenant_id=$1 AND e.due_at<=coalesce($2::timestamptz,now()) AND e.state='scheduled' ORDER BY e.due_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`,
        [t, at ?? null],
      )
    ).rows[0];
    if (!e) return false;
    const final = (state: string, outcome: string, n: number) =>
      db.query(
        'UPDATE automation_executions SET state=$3,outcome=$4,action_cursor=$5,evaluated_at=coalesce($6::timestamptz,now()) WHERE tenant_id=$1 AND id=$2',
        [t, e.id, state, outcome, n, at ?? null],
      );
    if (!(await eligible(db, t, e))) {
      await final('skipped', 'rule_disabled_or_access_changed', 0);
      return true;
    }
    const d = await document(db, t, e),
      conditions = (
        await db.query<Condition>(
          'SELECT field,comparison,operand FROM automation_conditions WHERE tenant_id=$1 AND definition_id=$2 ORDER BY position',
          [t, e.definition_id],
        )
      ).rows;
    if (
      !d ||
      !matches(conditions, {
        status: [d.status],
        client_tag: d.tags,
        line_item: d.items,
        value_minor: [d.value_minor],
      })
    ) {
      await final('skipped', 'conditions_changed', 0);
      return true;
    }
    const actions = (
      await db.query<ActionRow>(
        'SELECT a.id,a.action,a.tag_value,a.action_payload,m.subject,m.body FROM automation_actions a LEFT JOIN message_templates m ON (m.tenant_id,m.id)=(a.tenant_id,a.template_id) WHERE a.tenant_id=$1 AND a.definition_id=$2 ORDER BY a.position',
        [t, e.definition_id],
      )
    ).rows;
    let applied = 0;
    for (const a of actions) {
      if (a.action === 'send_notice' || a.action === 'send_sms') {
        if (await notice(db, t, e, d, a)) applied++;
        continue;
      }
      if (a.action === 'add_tag') {
        await db.query('INSERT INTO client_tags(tenant_id,label) VALUES($1,$2) ON CONFLICT DO NOTHING', [
          t,
          a.tag_value,
        ]);
        await db.query(
          'INSERT INTO client_tag_assignments(tenant_id,client_id,tag_id) SELECT $1,$2,id FROM client_tags WHERE tenant_id=$1 AND label=$3 ON CONFLICT DO NOTHING',
          [t, d.client_id, a.tag_value],
        );
        applied++;
        continue;
      }
      if (a.action === 'remove_tag') {
        const removed = await db.query(
          'DELETE FROM client_tag_assignments a USING client_tags k WHERE (a.tenant_id,a.tag_id)=(k.tenant_id,k.id) AND a.tenant_id=$1 AND a.client_id=$2 AND k.label=$3',
          [t, d.client_id, a.tag_value],
        );
        if (removed.rowCount) applied++;
        continue;
      }
      if (a.action === 'create_task' || a.action === 'update_stage') {
        const opp = (
          await db.query(
            `SELECT id,stage_id FROM pipeline_opportunities WHERE tenant_id=$1 AND client_id=$2 AND outcome IS NULL AND NOT hidden AND ($3::uuid IS NULL OR quote_id=$3)
          ORDER BY last_activity_at DESC,id LIMIT 1 FOR UPDATE`,
            [t, d.client_id, e.quote_id],
          )
        ).rows[0];
        if (a.action === 'create_task') {
          const task =
            opp &&
            (await db.query(
              `INSERT INTO opportunity_tasks(tenant_id,opportunity_id,title,owner_id,due_at,slot)
            SELECT $1,$2,$3,$4,now()+make_interval(days=>$5),n FROM generate_series(1,5) n WHERE NOT EXISTS(SELECT FROM opportunity_tasks
            WHERE tenant_id=$1 AND opportunity_id=$2 AND NOT completed AND slot=n) ORDER BY n LIMIT 1`,
              [
                t,
                opp.id,
                render(a.action_payload.title!, d),
                e.configured_by,
                a.action_payload.dueOffsetDays ?? 0,
              ],
            ));
          if (!task?.rowCount)
            await db.query(
              `INSERT INTO schedule_items(tenant_id,kind,title,property_id,local_day,duration_minutes,tzid,state)
            SELECT t.id,'task',$3,(SELECT id FROM properties WHERE tenant_id=t.id AND client_id=$2 AND merged_into IS NULL ORDER BY id LIMIT 1),
            (now() AT TIME ZONE t.timezone)::date+$4::int,15,t.timezone,'open' FROM tenants t WHERE t.id=$1`,
              [t, d.client_id, render(a.action_payload.title!, d), a.action_payload.dueOffsetDays ?? 0],
            );
          applied++;
        } else if (opp) {
          const changed = await db.query(
            `UPDATE pipeline_opportunities o SET stage_id=s.id,last_activity_at=now(),revision=revision+1
            FROM pipeline_stages s WHERE o.tenant_id=$1 AND o.id=$2 AND s.tenant_id=o.tenant_id AND (s.id=$3 OR s.system_key=$4) AND o.stage_id<>s.id RETURNING o.stage_id`,
            [t, opp.id, a.action_payload.stageId, a.action_payload.systemKey],
          );
          if (changed.rowCount) {
            await db.query(
              "INSERT INTO pipeline_stage_events(tenant_id,opportunity_id,from_stage_id,to_stage_id,source,event_key) VALUES($1,$2,$3,$4,'workflow',$5) ON CONFLICT DO NOTHING",
              [t, opp.id, opp.stage_id, changed.rows[0].stage_id, 'automation/' + e.id + '/' + a.id],
            );
            applied++;
          }
        }
        continue;
      }
      if (a.action === 'archive_stale' && !e.quote_id) {
        const archived = await db.query(
          `UPDATE clients SET archived_at=now(),revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND lifecycle='lead' AND archived_at IS NULL
          AND NOT EXISTS(SELECT FROM pipeline_opportunities o WHERE o.tenant_id=$1 AND o.client_id=$2 AND o.outcome IS NULL AND o.last_activity_at>now()-interval '30 days')
          AND created_at<=now()-interval '30 days'`,
          [t, d.client_id],
        );
        if (archived.rowCount) applied++;
        continue;
      }
      const archived = await db.query(
        "UPDATE quotes SET status='archived',loss_reason=$3 WHERE tenant_id=$1 AND id=$2 AND status IN('draft','changes_requested','awaiting_response') AND (NOT $4 OR coalesce(issued_at,created_at)<=now()-interval '30 days')",
        [t, e.quote_id, 'Automation: ' + e.name, a.action === 'archive_stale'],
      );
      if (archived.rowCount) applied++;
    }
    await final(
      'completed',
      applied === actions.length ? 'applied' : 'one_or_more_actions_inapplicable',
      applied,
    );
    return true;
  });
}
const localMessenger: QuoteMessenger = {
  async send(db, m) {
    const failure = await simulatedMessagingFailure(db, m);
    if (failure) return failure;
    await db.query(
      'INSERT INTO automation_sim_mailbox(tenant_id,id,channel,recipient,subject,body) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
      [m.tenantId, m.id, m.channel, m.recipient, m.subject, m.body],
    );
    return { state: 'sent', providerRef: 'sim-automation-' + m.id };
  },
};
type Notice = Execution & {
  notice_id: string;
  recipient: string;
  channel: 'email' | 'sms';
  subject: string;
  body: string;
  client_id: string;
  attempts: number;
  state: string;
};
export async function drainAutomationNotice(pool: Pool, t: string) {
  const claim = await recurringTransaction(pool, t, async (db) => {
    const row = (
      await db.query<{ id: string; state: string; attempts:number }>(
        "SELECT id,state,attempts FROM automation_notices WHERE tenant_id=$1 AND state IN('queued','sending') AND retry_at<=now() ORDER BY retry_at,id LIMIT 1 FOR UPDATE SKIP LOCKED",
        [t],
      )
    ).rows[0];
    if (!row) return null;
    if (row.state === 'sending') {
      await db.query(
        "UPDATE automation_notices SET state=CASE WHEN send_started_at IS NULL THEN 'queued' ELSE 'uncertain' END,error_code='worker_interrupted' WHERE tenant_id=$1 AND id=$2",
        [t, row.id],
      );
      return null;
    }
    await db.query(
      "UPDATE automation_notices SET state='sending',send_started_at=NULL,attempts=attempts+1,retry_at=now()+interval '2 minutes' WHERE tenant_id=$1 AND id=$2",
      [t, row.id],
    );
    return {id:row.id, attempt:row.attempts+1};
  });
  if (!claim) return false;
  const {id,attempt} = claim;
  const dispatch=await recurringTransaction(pool,t,async db=>{
    const n = (
      await db.query<Notice>(
        `SELECT e.id,e.source_event_id,e.quote_id,e.invoice_id,e.job_id,e.visit_id,e.payment_id,e.membership_id,d.enabled,d.configured_by,n.id notice_id,n.recipient,n.channel,n.subject,n.body,n.client_id,n.attempts,n.state ${join} JOIN automation_notices n ON (n.tenant_id,n.execution_id)=(e.tenant_id,e.id) WHERE n.tenant_id=$1 AND n.id=$2 AND n.state='sending' AND n.attempts=$3 AND n.send_started_at IS NULL FOR UPDATE OF n`,
        [t, id,attempt],
      )
    ).rows[0];
    if (!n) return null;
    const consent = (
      await db.query(
        `SELECT FROM contact_methods m JOIN contacts c ON (c.tenant_id,c.id)=(m.tenant_id,m.contact_id) WHERE c.tenant_id=$1 AND c.client_id=$2 AND m.kind=$3 AND (m.normalized_value=$4 OR ($5='sms' AND fsm.contact_phone(m.normalized_value,(SELECT country FROM tenants WHERE id=$1))=fsm.contact_phone($4,(SELECT country FROM tenants WHERE id=$1)))) AND CASE WHEN $5='email' THEN coalesce((c.communication_preferences->>'emailAllowed')::boolean,true) ELSE coalesce((c.communication_preferences->>'smsAllowed')::boolean,false) END AND NOT EXISTS(SELECT FROM channel_suppressions WHERE tenant_id=$1 AND channel=$5 AND (address=$4 OR ($5='sms' AND fsm.contact_phone(address,(SELECT country FROM tenants WHERE id=$1))=fsm.contact_phone($4,(SELECT country FROM tenants WHERE id=$1)))) AND scope='all' AND resumed_at IS NULL) AND NOT EXISTS(SELECT FROM contact_notice_preferences p WHERE p.tenant_id=c.tenant_id AND p.contact_id=c.id AND p.purpose=$6 AND NOT p.allowed)`,
        [
          t,
          n.client_id,
          n.channel === 'email' ? 'email' : 'phone',
          n.recipient,
          n.channel,
          n.quote_id ? 'quote_followup' : 'invoice_followup',
        ],
      )
    ).rowCount;
    if (consent && (await eligible(db, t, n)) && await tenantSenderAvailable(db, t, n.channel)) {
      const sim =
        (process.env.FSM_QUOTE_MESSAGES_MODE ?? 'simulator') === 'simulator' &&
        process.env.NODE_ENV !== 'production';
      const m: Envelope = {
        tenantId: t,
        id,
        channel: n.channel,
        callbackKind: 'automations',
        recipient: n.recipient,
        subject: n.subject,
        body: n.body,
        files: [],
      };
      if(m.channel==='sms'){
        const due=await nextSmsWindow(db,t);
        if(due){await db.query("UPDATE automation_notices SET state='queued',retry_at=$3,attempts=attempts-1 WHERE tenant_id=$1 AND id=$2",[t,id,due]);return null;}
        const sms=await prepareSms(db,t,id,m.recipient,m.body);
        if(sms.address===undefined){await db.query("UPDATE automation_notices SET state='failed',error_code=$3 WHERE tenant_id=$1 AND id=$2",[t,id,sms.error]);return null;}
        m.recipient=sms.address;
      }
      await db.query("UPDATE automation_notices SET send_started_at=clock_timestamp(),retry_at=clock_timestamp()+interval '2 minutes' WHERE tenant_id=$1 AND id=$2",[t,id]);
      return prepareDispatch(db,m,sim ? localMessenger : new ProductionQuoteMessenger());
    }
    await db.query("UPDATE automation_notices SET state='suppressed',error_code='access_or_consent_changed' WHERE tenant_id=$1 AND id=$2",[t,id]);
    return null;
  });
  if(!dispatch) return true;
  const res=await dispatch(fn=>recurringTransaction(pool,t,fn));
  await recurringTransaction(pool,t,async db=>{
      let state: string, error: string | null, provider: string | null = null;
      if (res.state === 'sent') {
        state = 'sent';
        provider = res.providerRef;
        error = null;
      } else {
        error = res.code;
        state =
          res.state === 'retryable' && attempt < 8
            ? 'queued'
            : res.state === 'uncertain'
              ? 'uncertain'
              : 'failed';
      }
    await db.query(
      "UPDATE automation_notices SET state=$3,error_code=$4,provider_ref=$5,callback_due_at=CASE WHEN $5 LIKE 'sim-automation-%' THEN now() END,retry_at=now()+make_interval(secs=>least(3600,15*2^attempts)::int) WHERE tenant_id=$1 AND id=$2 AND attempts=$6 AND state='sending'",
      [t, id, state, error, provider,attempt],
    );
  });
  return true;
}

export async function drainAutomationCallback(
  pool: Pool,
  t: string,
  origin = process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000),
) {
  if (
    process.env.NODE_ENV === 'production' ||
    (process.env.FSM_QUOTE_MESSAGES_MODE ?? 'simulator') !== 'simulator'
  )
    return false;
  const url = new URL(origin);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !['https:', 'http:'].includes(url.protocol)
  )
    throw new Error('Local automation callbacks require a loopback receiver.');
  const row = await recurringTransaction(
    pool,
    t,
    async (db) =>
      (
        await db.query<{ id: string; callback_token: string }>(
          `UPDATE automation_notices SET callback_due_at=now()+interval '15 seconds' WHERE tenant_id=$1 AND id=(SELECT id FROM automation_notices WHERE tenant_id=$1 AND state='sent' AND callback_due_at<=now() ORDER BY callback_due_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,callback_token`,
          [t],
        )
      ).rows[0],
  );
  if (!row) return false;
  const res = await fetch(new URL('/webhooks/automations/simulator/' + t + '/' + row.id, url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: row.callback_token }),
    signal: AbortSignal.timeout(6000),
    redirect: 'error',
  });
  if (!res.ok) throw new Error('Local notice callback failed.');
  return true;
}
