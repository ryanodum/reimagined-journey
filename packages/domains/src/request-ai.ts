import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  fieldParent,
  fieldCommand,
  uuid,
  fail,
  type FieldRecordContext,
  type FieldScopeContext
} from './field-records-access.ts';
import { retentionGuard, serviceMember, retentionClock, retentionNow } from './retention-core.ts';
import { grantedScope } from '../../policy/src/facts.ts';
import { minor } from './quote-pricing.ts';
import { makeRequestDraft, prepareRequestDraft } from './request-ai-draft.ts';
type Config = {
  id: string;
  revision: number;
  autoDraft: boolean;
  thresholdMinor: string | null;
  currency: string;
  requestDays: number | null;
  quoteDays: number | null;
  notifyMembers: string[];
  sentOneOff: number;
  suggestActivation: boolean;
};
const configSelect =
  'id,revision,auto_draft AS "autoDraft", high_value_minor::text AS "thresholdMinor",currency,request_archive_days AS "requestDays",quote_archive_days AS "quoteDays",notify_members AS "notifyMembers"';
type DraftOrigin = { kind: string; id: string; version?: number };
async function visibleDraftOrigins(db: PoolClient, c: FieldScopeContext, sources: DraftOrigin[]) {
  const out: DraftOrigin[] = [];
  for (const src of sources) {
    if (src.kind === 'quote') {
      try {
        await fieldParent(db, c, { kind: 'quote', id: src.id });
      } catch (e) {
        if (['NOT_FOUND', 'FORBIDDEN'].includes((e as { code: string }).code)) continue;
        throw e;
      }
    } else if (src.kind === 'template' && !grantedScope(c.policy.grants, 'quotes', 'apply_template'))
      continue;
    out.push(src);
  }
  return out;
}
type DraftInput = { commandId: string; requestId: string; templateId?: string | null };
export async function prepareOneOff(db: PoolClient, c: FieldRecordContext, input: DraftInput) {
  const receipt = await db.query('SELECT FROM field_record_commands WHERE tenant_id=$1 AND id=$2',
    [c.actor.tenantId, uuid(input.commandId)]);
  if (receipt.rowCount) {
    const result = await draftOneOff(db, c, input, async () => fail('CONFLICT', 'Draft receipt unavailable.'));
    return { result } as const;
  }
  const data = await prepareRequestDraft(db, c, input.requestId, 'one_off', input.commandId, input.templateId);
  if (!data.facts) {
    const result = await draftOneOff(db, c, input, async () => data.existing);
    return { result } as const;
  }
  return { facts: data.facts } as const;
}

export async function draftOneOff(
  db: PoolClient, c: FieldRecordContext, i: DraftInput,
  build = () => makeRequestDraft(db, c, i.requestId, 'one_off', i.commandId, i.templateId)
) {
  const request = await fieldParent(db, c, { kind: 'request', id: uuid(i.requestId) });
  retentionGuard({ ...c, policy: request.policy }, 'AP-091', 'write', request.target);
  if (!grantedScope(c.policy.grants, 'pricing', 'read'))
    fail('FORBIDDEN', 'Quote drafting requires pricing access.');
  const result = await fieldCommand(db, c, i.commandId, 'ai.request_quote', i, build);
  await fieldParent(db, c, { kind: 'quote', id: result.quoteId });
  return { ...result, sources: await visibleDraftOrigins(db, c, result.sources) };
}
export async function requestAiSetup(db: PoolClient, c: FieldRecordContext): Promise<Config> {
  const t = c.actor.tenantId;
  retentionGuard(c, 'AP-094', 'read');
  const tenant = (await db.query('SELECT currency FROM tenants WHERE id=$1', [t])).rows[0],
    r = (await db.query('SELECT ' + configSelect + ' FROM ai_quote_settings WHERE tenant_id=$1', [t]))
      .rows[0];
  const sent = (
    await db.query(
      "SELECT count(*)::int n FROM ai_draft_proposals p WHERE p.tenant_id=$1 AND p.trigger_kind='one_off' AND EXISTS(SELECT FROM quote_deliveries d WHERE(d.tenant_id,d.quote_id)=(p.tenant_id,p.quote_id) AND d.sent_at IS NOT NULL)",
      [t]
    )
  ).rows[0].n;
  return {
    ...(r ?? {
      id: t,
      revision: 0,
      autoDraft: false,
      thresholdMinor: null,
      currency: tenant.currency,
      requestDays: null,
      quoteDays: null,
      notifyMembers: []
    }),
    sentOneOff: sent,
    suggestActivation: sent >= 3 && !r?.autoDraft
  };
}
export interface RequestAiSettings {
  commandId: string;
  expectedRevision: number;
  autoDraft: boolean;
  thresholdMinor?: string | null;
  notifyMembers: string[];
  requestDays?: number | null;
  quoteDays?: number | null;
  approveChanges: boolean;
}
export async function setRequestAi(db: PoolClient, c: FieldRecordContext, i: RequestAiSettings) {
  const t = c.actor.tenantId;
  retentionGuard(c, 'AP-094', 'write');
  const proposed = {
    settings: [
      ...(i.autoDraft ? ['auto_draft' as const] : []),
      ...(i.thresholdMinor != null ? ['high_value_alerts' as const] : [])
    ]
  };
  if (i.autoDraft) retentionGuard(c, 'AP-092', 'write', undefined, proposed);
  if (i.thresholdMinor != null) retentionGuard(c, 'AP-093', 'write', undefined, proposed);
  if (!i.approveChanges || !Number.isSafeInteger(i.expectedRevision) || i.expectedRevision < 0)
    fail('INVALID_INPUT', 'Confirm the settings and current revision.');
  if (i.thresholdMinor != null && (!i.autoDraft || !/^\d{1,18}$/.test(i.thresholdMinor)))
    fail('INVALID_INPUT', 'Alerts require automatic drafting and a nonnegative minor-unit threshold.');
  if ([i.requestDays, i.quoteDays].some((n) => n != null && (!Number.isInteger(n) || n < 1 || n > 730)))
    fail('INVALID_INPUT', 'Choose an archive age from 1 to 730 days.');
  if (
    !Array.isArray(i.notifyMembers) ||
    i.notifyMembers.length > 100 ||
    new Set(i.notifyMembers).size !== i.notifyMembers.length
  )
    fail('INVALID_INPUT', 'Choose distinct notification recipients.');
  const chosen = i.notifyMembers.map(uuid);
  if (i.thresholdMinor != null && !chosen.length)
    fail('INVALID_INPUT', 'Choose at least one recipient for high-value alerts.');
  return fieldCommand(db, c, i.commandId, 'ai.request_settings', i, async () => {
    await db.query('SELECT fsm.lock_ai_business($1)', [t]);
    const r = (await db.query('SELECT id,revision FROM ai_quote_settings WHERE tenant_id=$1 FOR UPDATE', [t]))
      .rows[0];
    if ((r?.revision ?? 0) !== i.expectedRevision)
      fail('CONFLICT', 'Reload the configuration before saving.');
    if (
      (
        await db.query("SELECT 1 FROM members WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND state='active'", [
          t,
          chosen
        ])
      ).rowCount !== chosen.length
    )
      fail('NOT_FOUND', 'Choose active recipients in this business.');
    const id = r?.id ?? randomUUID(),
      revision = i.expectedRevision + 1;
    await db.query(
      `INSERT INTO ai_quote_settings(tenant_id,id,auto_draft,high_value_minor,currency,request_archive_days,quote_archive_days,approved_by,revision,notify_members,configured_at) SELECT id,$2,$3,$4,currency,$5,$6,$7,$8,$9,${retentionClock} FROM tenants WHERE id=$1 ON CONFLICT(tenant_id) DO UPDATE SET auto_draft=excluded.auto_draft,high_value_minor=excluded.high_value_minor,request_archive_days=excluded.request_archive_days,quote_archive_days=excluded.quote_archive_days,approved_by=excluded.approved_by,revision=excluded.revision,notify_members=excluded.notify_members,configured_at=excluded.configured_at`,
      [
        t,
        id,
        i.autoDraft,
        i.thresholdMinor ?? null,
        i.requestDays ?? null,
        i.quoteDays ?? null,
        c.actor.memberId,
        revision,
        chosen
      ]
    );
    await db.query(
      "INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,$2,'member','request_ai.configured','ai_quote_settings',$3,$4,$5)",
      [
        t,
        c.actor.memberId,
        id,
        {
          revision,
          autoDraft: i.autoDraft,
          requestDays: i.requestDays ?? null,
          quoteDays: i.quoteDays ?? null,
          thresholdMinor: i.thresholdMinor ?? null,
          recipients: chosen.length
        },
        i.commandId
      ]
    );
    if (!i.autoDraft)
      await db.query(
        "UPDATE request_ai_queue SET state='skipped',reason='configuration_disabled' WHERE tenant_id=$1 AND state='queued'",
        [t]
      );
    return { id, revision };
  });
}
export async function draftRequestStatus(db: PoolClient, c: FieldRecordContext, requestId: string) {
  const t = c.actor.tenantId,
    r = await fieldParent(db, c, { kind: 'request', id: uuid(requestId) });
  retentionGuard(c, 'AP-091', 'read', r.target);
  const p = (
    await db.query(
      'SELECT p.id,p.quote_id AS "quoteId",q.status,p.model,p.source_refs AS sources FROM ai_draft_proposals p JOIN quotes q ON(q.tenant_id,q.id)=(p.tenant_id,p.quote_id) WHERE p.tenant_id=$1 AND p.request_id=$2 AND q.reverted_at IS NULL ORDER BY p.created_at DESC LIMIT 1',
      [t, requestId]
    )
  ).rows[0];
  if (!p) return null;
  await fieldParent(db, c, { kind: 'quote', id: p.quoteId });
  return { ...p, sources: await visibleDraftOrigins(db, c, p.sources) };
}
export async function quoteAiMembers(db: PoolClient, c: FieldRecordContext) {
  retentionGuard(c, 'AP-094', 'read');
  return (
    await db.query(
      "SELECT id,display_name name FROM members WHERE tenant_id=$1 AND state='active' ORDER BY display_name,id",
      [c.actor.tenantId]
    )
  ).rows;
}
export async function notifyQuoteValue(
  db: PoolClient,
  c: FieldScopeContext,
  settings: { threshold: string | null; recipients: string[] },
  draft: { id: string; quoteId: string; totalMinor: string | null }
) {
  if (
    settings.threshold == null ||
    draft.totalMinor == null ||
    BigInt(draft.totalMinor) <= minor(settings.threshold)
  )
    return 0;
  const t = c.actor.tenantId,
    id = randomUUID(),
    now = await retentionNow(db);
  const ins = await db.query(
    'INSERT INTO quote_value_alerts(tenant_id,id,proposal_id,threshold_minor,actual_minor,notified_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
    [t, id, draft.id, settings.threshold, draft.totalMinor, now]
  );
  if (!ins.rowCount) return 0;
  let added = 0;
  for (const recipient of settings.recipients) {
    const member = await serviceMember(db, t, recipient);
    if (!member || !grantedScope(member.policy.grants, 'pricing', 'read')) continue;
    try {
      await fieldParent(db, member, { kind: 'quote', id: draft.quoteId });
    } catch (e) {
      if (['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) continue;
      throw e;
    }
    await db.query(
      'INSERT INTO request_ai_notifications(tenant_id,alert_id,recipient_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
      [t, id, recipient]
    );
    added++;
  }
  return added;
}
export async function readQuoteValueAlerts(db: PoolClient, c: FieldRecordContext) {
  const t = c.actor.tenantId,
    rows = (
      await db.query(
        `SELECT n.id,n.read_at IS NOT NULL AS read,q.id AS "quoteId",q.quote_number AS number,a.threshold_minor::text AS threshold,a.actual_minor::text AS amount,q.currency,p.submitted_by,p.request_id AS "requestId" FROM request_ai_notifications n JOIN quote_value_alerts a ON(a.tenant_id,a.id)=(n.tenant_id,n.alert_id) JOIN ai_draft_proposals p ON(p.tenant_id,p.id)=(a.tenant_id,a.proposal_id) JOIN quotes q ON(q.tenant_id,q.id)=(p.tenant_id,p.quote_id) WHERE n.tenant_id=$1 AND n.recipient_id=$2 AND q.reverted_at IS NULL ORDER BY a.notified_at DESC,n.id LIMIT 100`,
        [t, c.actor.memberId]
      )
    ).rows;
  const out: typeof rows = [];
  if (!grantedScope(c.policy.grants, 'pricing', 'read')) return out;
  for (const r of rows) {
    const origin = await serviceMember(db, t, r.submitted_by);
    if (!origin) continue;
    try {
      const live = (
        await db.query(
          'SELECT auto_draft AND high_value_minor IS NOT NULL active FROM ai_quote_settings WHERE tenant_id=$1',
          [t]
        )
      ).rows[0];
      if (!live?.active) continue;
      retentionGuard(origin, 'AP-093', 'read', undefined, { settings: ['auto_draft', 'high_value_alerts'] });
      await fieldParent(db, c, { kind: 'quote', id: r.quoteId });
      out.push(r);
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  return out;
}
export async function acknowledgeQuoteValueAlert(db: PoolClient, c: FieldRecordContext, id: string) {
  const n = uuid(id);
  if (!(await readQuoteValueAlerts(db, c)).some((r) => r.id === n))
    fail('NOT_FOUND', 'Quote alert unavailable.');
  await db.query(
    'UPDATE request_ai_notifications SET read_at=coalesce(read_at,now()) WHERE tenant_id=$1 AND recipient_id=$2 AND id=$3',
    [c.actor.tenantId, c.actor.memberId, n]
  );
  return { id: n };
}
export async function recentRequestAiWork(db: PoolClient, c: FieldRecordContext) {
  retentionGuard(c, 'AP-094', 'read');
  const t = c.actor.tenantId;
  const found = (
      await db.query(
        `SELECT * FROM (SELECT 'Automatic draft' operation,'request' kind,request_id id,state outcome,reason detail,due_at at FROM request_ai_queue WHERE tenant_id=$1 UNION ALL SELECT 'Stale work',CASE WHEN request_id IS NULL THEN 'quote' ELSE 'request' END,coalesce(request_id,quote_id),outcome,NULL,decided_at FROM request_ai_cleanup_log WHERE tenant_id=$1) actions ORDER BY at DESC,id LIMIT 80`,
        [t]
      )
    ).rows,
    out = [];
  for (const r of found) {
    try {
      await fieldParent(db, c, { kind: r.kind, id: r.id });
      out.push({ ...r, at: r.at.toISOString() });
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  return out;
}
export function requestAiAvailable(c: FieldRecordContext) {
  try {
    retentionGuard(c, 'AP-091', 'read', {
      id: c.actor.memberId,
      tenantId: c.actor.tenantId,
      ownerId: c.actor.memberId,
      memberIds: [c.actor.memberId],
      collection: true
    });
    return Boolean(grantedScope(c.policy.grants, 'pricing', 'read'));
  } catch (e) {
    if ((e as { code: string }).code === 'FORBIDDEN') return false;
    throw e;
  }
}
