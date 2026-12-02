import type { Pool } from 'pg';
import {
  memberPolicyColumns,
  policyFromMemberRow,
  type LiveRow
} from '../../../packages/domains/src/member-policy.ts';
import { readSiteRelease, siteDecision, SiteError } from '../../../packages/domains/src/websites.ts';
import { vehicleTransaction } from '../../api/src/vehicle.ts';
class ModerationFailure extends Error {
  readonly permanent: boolean;
  constructor(message: string, permanent: boolean) {
    super(message);
    this.permanent = permanent;
  }
}
async function review(r: Awaited<ReturnType<typeof readSiteRelease>>) {
  const issues: string[] = [];
  for (const page of r.pages) {
    if (!page.title || !page.description || !page.sections.length)
      issues.push('Add a title, description and at least one section to ' + page.nav + '.');
    for (const s of page.sections)
      if (s.button && !r.pages.some((p) => p.slug === s.button?.page))
        issues.push('Choose an existing page for the button on ' + page.nav + '.');
  }
  if (
    issues.length ||
    (process.env.NODE_ENV !== 'production' && process.env.FSM_SITE_MODERATION_MODE !== 'openai')
  )
    return issues;
  const key = process.env.FSM_OPENAI_API_KEY;
  if (!key)
    throw new ModerationFailure(
      'Website moderation is not configured. Contact support, then resubmit this revision.',
      true
    );
  const batches = r.pages.map((pg) =>
    [
      pg.title,
      pg.description,
      ...pg.sections.map((s) =>
        [s.heading, s.body, ...(s.items ?? []).map((i) => i.title + ' ' + i.body)].filter(Boolean).join('\n')
      )
    ]
      .join('\n')
      .slice(0, 29000)
  );
  for (let at = 0; at < batches.length; at += 8) {
    const batch = batches.slice(at, at + 8);
    const res = await fetch('https://api.openai.com/v1/moderations', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-moderation-latest', input: batch }),
      redirect: 'error',
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500 && ![408, 409, 429].includes(res.status))
        throw new ModerationFailure(
          'Website moderation could not accept the request. Contact support, then resubmit this revision.',
          true
        );
      throw new ModerationFailure('Website moderation is temporarily unavailable.', false);
    }
    const data = await res.json();
    if (
      !Array.isArray(data.results) ||
      data.results.length !== batch.length ||
      data.results.some((v: { flagged?: boolean }) => typeof v.flagged !== 'boolean')
    )
      throw new ModerationFailure('Website moderation returned an incomplete review.', false);
    if (data.results.some((v: { flagged: boolean }) => v.flagged))
      issues.push('Revise the flagged content before resubmitting the website.');
  }
  return issues;
}
export async function drainSitePublications(pool: Pool, t: string, limit = 5) {
  let count = 0;
  for (let n = 0; n < limit; n++) {
    const claimed = await vehicleTransaction(pool, t, async (db) => {
      const r = (
        await db.query(
          "SELECT id,submitted_by,review_attempts FROM site_releases WHERE tenant_id=$1 AND state='review' AND next_review_at<=now() ORDER BY submitted_at LIMIT 1 FOR UPDATE SKIP LOCKED",
          [t]
        )
      ).rows[0];
      if (!r) return null;
      await db.query(
        "UPDATE site_releases SET next_review_at=now()+interval '10 minutes',review_attempts=review_attempts+1 WHERE tenant_id=$1 AND id=$2",
        [t, r.id]
      );
      return {
        release: await readSiteRelease(db, t, r.id),
        member: r.submitted_by as string,
        attempt: Number(r.review_attempts) + 1
      };
    });
    if (!claimed) break;
    let issues: string[];
    try {
      issues = await review(claimed.release);
    } catch (err) {
      const message =
        err instanceof ModerationFailure ? err.message : 'Website moderation is temporarily unavailable.';
      if (!(err instanceof ModerationFailure && err.permanent) && claimed.attempt < 4) {
        await vehicleTransaction(pool, t, (db) =>
          db.query(
            "UPDATE site_releases SET review_reason=$4 WHERE tenant_id=$1 AND id=$2 AND review_attempts=$3 AND state='review'",
            [t, claimed.release.id, claimed.attempt, message + ' A retry is scheduled.']
          )
        );
        continue;
      }
      issues = [
        message +
          (err instanceof ModerationFailure && err.permanent
            ? ''
            : ' Retry publication after service is restored.')
      ];
    }
    await vehicleTransaction(pool, t, async (db) => {
      const locked = await db.query(
        "SELECT FROM site_releases WHERE tenant_id=$1 AND id=$2 AND state='review' AND review_attempts=$3 FOR UPDATE",
        [t, claimed.release.id, claimed.attempt]
      );
      if (!locked.rowCount) return;
      const live = (
        await db.query<LiveRow>(
          `SELECT now() AS "asOf",now()+interval '1 minute' AS "expiresAt",${memberPolicyColumns} FROM members m JOIN tenants t ON t.id=m.tenant_id WHERE t.id=$1 AND m.id=$2 AND m.state='active'`,
          [t, claimed.member]
        )
      ).rows[0];
      if (live?.subscription?.status === 'paid') {
        const p = policyFromMemberRow(live, t, claimed.member, 'authenticated_service', true);
        try {
          siteDecision(p, t, 'AP-006', true);
        } catch (e) {
          if (!(e instanceof SiteError)) throw e;
          issues.push('The submitter no longer has publication access.');
        }
      } else issues.push('A paid account and an active publisher are required.');
      if (issues.length) {
        await db.query(
          "UPDATE site_releases SET state='rejected',review_reason=$3,reviewed_at=now(),review_result=$4 WHERE tenant_id=$1 AND id=$2",
          [t, claimed.release.id, issues.join(' '), JSON.stringify({ issues })]
        );
        return;
      }
      await db.query(
        "UPDATE site_releases SET state='retired' WHERE tenant_id=$1 AND site_id=$2 AND state='live'",
        [t, claimed.release.siteId]
      );
      await db.query(
        "UPDATE site_releases SET state='live',review_reason=NULL,reviewed_at=now(),published_at=now(),review_result='{}' WHERE tenant_id=$1 AND id=$2",
        [t, claimed.release.id]
      );
    });
    count++;
  }
  return count;
}
