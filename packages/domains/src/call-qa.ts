import type { PoolClient } from 'pg';
import {
  access,
  bad,
  command,
  day,
  id,
  lost,
  note,
  tenantTarget,
  type WorkContext,
} from './workforce-access.ts';

type Range = { fromDay?: string; toDay?: string; callId?: string };
type Scorecard = {
  commandId: string;
  callId: string;
  agentMemberId?: string;
  disposition: string;
  unbookedReason?: string;
  score?: number;
  criteriaScores?: Record<string, number>;
  coachingNotes?: string;
  bookedJobId?: string;
};

export async function saveCallQaScorecard(db: PoolClient, c: WorkContext, i: Scorecard) {
  access(c, 'OPS001', tenantTarget(c), 'write', 'editCallQa');
  if (!['booked', 'unbooked', 'follow_up', 'existing_job', 'non_lead', 'spam'].includes(i.disposition))
    bad('Unknown call disposition.');
  if (i.disposition === 'booked' && !i.bookedJobId) bad('Choose the job booked on this call.');
  const scores = i.criteriaScores ?? {};
  if (
    typeof scores !== 'object' ||
    Array.isArray(scores) ||
    Object.entries(scores).some(
      ([key, v]) => !key.trim() || key.length > 120 || !Number.isInteger(v) || v < 0 || v > 100,
    ) ||
    (i.score != null && (!Number.isInteger(i.score) || i.score < 0 || i.score > 100))
  )
    bad('Scores must be whole numbers from 0 to 100.');
  return command(
    db,
    c,
    'callQa.save',
    i,
    async () =>
      (
        await db.query(
          `INSERT INTO call_qa_scorecards(
    tenant_id,call_id,agent_member_id,reviewer_member_id,disposition,unbooked_reason,score,criteria_scores,coaching_notes,booked_job_id)
    SELECT tenant_id,id,coalesce($3,answered_by_member_id,initiated_by_member_id),$4,$5,$6,$7,$8,$9,$10 FROM voip_calls WHERE tenant_id=$1 AND id=$2
    ON CONFLICT(tenant_id,call_id) DO UPDATE SET agent_member_id=excluded.agent_member_id,reviewer_member_id=excluded.reviewer_member_id,
      disposition=excluded.disposition,unbooked_reason=excluded.unbooked_reason,score=excluded.score,criteria_scores=excluded.criteria_scores,
      coaching_notes=excluded.coaching_notes,booked_job_id=excluded.booked_job_id,updated_at=now() RETURNING id`,
          [
            c.actor.tenantId,
            id(i.callId),
            i.agentMemberId ? id(i.agentMemberId) : null,
            c.actor.memberId,
            i.disposition,
            i.disposition === 'unbooked' ? note(i.unbookedReason, 400) || null : null,
            i.score,
            JSON.stringify(scores),
            note(i.coachingNotes, 4000) || null,
            i.disposition === 'booked' ? id(i.bookedJobId) : null,
          ],
        )
      ).rows[0] ?? lost('Call unavailable.'),
  );
}

function filter(c: WorkContext, i: Range) {
  const decision = access(c, 'OPS001', { ...tenantTarget(c), collection: true }, 'read', 'readCallQa');
  if (i.fromDay && i.toDay && i.fromDay > i.toDay) bad('The reporting end precedes the start.');
  return [
    c.actor.tenantId,
    decision.scope === 'all',
    c.actor.memberId,
    i.fromDay ? day(i.fromDay) : null,
    i.toDay ? day(i.toDay) : null,
    i.callId ? id(i.callId) : null,
  ];
}

const scored = `WITH scored AS (
  SELECT q.*,v.started_at,v.recording_ref IS NOT NULL has_recording,m.display_name agent FROM call_qa_scorecards q JOIN voip_calls v ON (v.tenant_id,v.id)=(q.tenant_id,q.call_id)
  JOIN tenants t ON t.id=q.tenant_id LEFT JOIN members m ON (m.tenant_id,m.id)=(q.tenant_id,q.agent_member_id)
  WHERE q.tenant_id=$1 AND ($2 OR q.agent_member_id=$3)
    AND ($6::uuid IS NULL OR q.call_id=$6)
    AND ($4::date IS NULL OR v.started_at>=($4::date::timestamp AT TIME ZONE t.timezone))
    AND ($5::date IS NULL OR v.started_at<(($5::date+1)::timestamp AT TIME ZONE t.timezone))
)`;

export async function listCallQaScorecards(db: PoolClient, c: WorkContext, i: Range = {}) {
  return (
    await db.query(
      `${scored} SELECT id,call_id "callId",has_recording "hasRecording",agent_member_id "agentMemberId",agent "agentName",reviewer_member_id "reviewerMemberId",
    disposition,unbooked_reason "unbookedReason",score,criteria_scores "criteriaScores",coaching_notes "coachingNotes",booked_job_id "bookedJobId"
    FROM scored ORDER BY started_at DESC,id`,
      filter(c, i ?? {}),
    )
  ).rows;
}

export async function callQaLeaderboard(db: PoolClient, c: WorkContext, i: Range) {
  return (
    await db.query(
      `${scored}, reasons AS (
    SELECT agent_member_id,coalesce(unbooked_reason,'Unspecified') reason,count(*) n FROM scored
    WHERE disposition='unbooked' GROUP BY agent_member_id,coalesce(unbooked_reason,'Unspecified')
  ), totals AS (
    SELECT agent_member_id,agent,count(*) FILTER (WHERE disposition='booked')::int booked,
      count(*) FILTER (WHERE disposition='unbooked')::int unbooked,count(*) FILTER (WHERE disposition='follow_up')::int follow_up,
      avg(score)::float8 average FROM scored GROUP BY agent_member_id,agent
  ) SELECT agent_member_id "agentMemberId",agent "agentName",booked,unbooked,follow_up "followUp",
    booked::float8/nullif(booked+unbooked+follow_up,0) "bookingRate",average "averageScore",
    coalesce((SELECT jsonb_agg(jsonb_build_object('reason',reason,'count',n) ORDER BY n DESC,reason) FROM reasons r
      WHERE r.agent_member_id IS NOT DISTINCT FROM totals.agent_member_id),'[]') "unbookedReasons"
    FROM totals ORDER BY "bookingRate" DESC NULLS LAST,average DESC NULLS LAST,agent_member_id`,
      filter(c, i),
    )
  ).rows;
}
