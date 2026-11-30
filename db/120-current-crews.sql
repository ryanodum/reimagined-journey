-- At the instant of authorization, scheduled joins have begun and scheduled
-- departures take effect at the end of their half-open membership interval.
CREATE VIEW fsm.current_crew_memberships WITH (security_invoker=true) AS
SELECT tenant_id, member_id, crew_id
FROM public.crew_memberships
WHERE joined_at <= statement_timestamp()
  AND (left_at IS NULL OR statement_timestamp() < left_at);

-- The invoker's underlying tenant RLS fence and restricted column privileges
-- also apply when the quote delivery worker revalidates a sender.
GRANT SELECT(joined_at) ON public.crew_memberships TO fsm_worker_runtime;
GRANT SELECT ON fsm.current_crew_memberships TO fsm_app_runtime,fsm_worker_runtime;
