-- Each activation covers new events. Preserve already queued asks when adopting this boundary.
ALTER TABLE review_request_rules ADD COLUMN activated_at timestamptz NOT NULL DEFAULT statement_timestamp();
ALTER TABLE review_asks ADD COLUMN rule_activation timestamptz, ADD COLUMN dispatch_reserved_at timestamptz;
ALTER TABLE review_asks DROP CONSTRAINT nonoverlapping_client_review_asks;
UPDATE review_asks a SET rule_activation=r.activated_at FROM review_request_rules r
WHERE (r.tenant_id,r.id)=(a.tenant_id,a.rule_id);
-- The latest accepted or ambiguous historical initial send is sufficient to protect its client.
-- Earlier history remains intact, including installations that previously sent overlapping requests.
WITH prior_dispatch AS (
  SELECT a.tenant_id,a.client_id,a.id,coalesce(m.accepted_at,
    CASE WHEN d.attempts>0 THEN greatest(d.first_attempt_at,
      d.due_at-make_interval(secs=>10*power(2,d.attempts-1)::int)) END,
    d.first_attempt_at,a.initial_at) AS sent
  FROM review_asks a JOIN retention_deliveries d ON (d.tenant_id,d.review_ask_id)=(a.tenant_id,a.id)
  LEFT JOIN retention_mailbox m ON (m.tenant_id,m.id)=(d.tenant_id,d.id)
  WHERE d.reminder_no=0 AND d.state IN ('accepted','delivered','uncertain')
), latest AS (
  SELECT DISTINCT ON(tenant_id,client_id) tenant_id,id,sent FROM prior_dispatch
  ORDER BY tenant_id,client_id,sent DESC,id
)
UPDATE review_asks a SET dispatch_reserved_at=l.sent,next_eligible_at=greatest(a.next_eligible_at,l.sent+interval '6 months')
FROM latest l WHERE (a.tenant_id,a.id)=(l.tenant_id,l.id);
-- A legacy caller inserting an ask without a rule activation still reserves its original interval.
-- The current worker reserves only at dispatch, so a cancelled, unsent ask leaves no cooldown.
ALTER TABLE review_asks ADD CONSTRAINT nonoverlapping_client_review_asks
  EXCLUDE USING gist (tenant_id WITH =,client_id WITH =,
    tstzrange(coalesce(dispatch_reserved_at,initial_at),next_eligible_at,'[)') WITH &&)
  WHERE (dispatch_reserved_at IS NOT NULL OR rule_activation IS NULL);
ALTER TABLE retention_deliveries DROP CONSTRAINT retention_deliveries_state_check,
  ADD CHECK(state IN ('queued','submitting','accepted','delivered','failed','cancelled','uncertain')),
  ADD COLUMN claim_expires_at timestamptz;
CREATE INDEX retention_submitting_lease ON retention_deliveries(tenant_id,claim_expires_at)
  WHERE state='submitting';

-- Preserve the subscription's original monthly anchor, including clipped month-end anniversaries.
CREATE FUNCTION fsm.receptionist_cycle_bounds(anchor timestamptz, at_time timestamptz)
RETURNS TABLE(starts_at timestamptz, ends_at timestamptz) LANGUAGE sql IMMUTABLE STRICT
SET TimeZone='UTC' AS $$
  WITH months AS (
    SELECT (extract(year FROM at_time)::int-extract(year FROM anchor)::int)*12
      + extract(month FROM at_time)::int-extract(month FROM anchor)::int AS n
  ), period AS (
    SELECT CASE WHEN anchor+make_interval(months=>n)>at_time THEN n-1 ELSE n END AS n FROM months
  )
  SELECT anchor+make_interval(months=>n),anchor+make_interval(months=>n+1) FROM period
$$;

-- Wake releases left in repeated provider failure. The worker rechecks the vendor and publisher.
UPDATE site_releases SET next_review_at=least(next_review_at,statement_timestamp())
WHERE state='review' AND review_attempts>=4;
