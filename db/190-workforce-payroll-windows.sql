-- A change to a workspace timezone cannot move a previously closed payroll cutoff.
CREATE TABLE payroll_period_windows (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    period_id uuid NOT NULL,
    timezone text NOT NULL,
    locked_interval tstzrange NOT NULL CHECK (NOT isempty(locked_interval) AND
        NOT lower_inf(locked_interval) AND NOT upper_inf(locked_interval)),
    PRIMARY KEY (tenant_id,period_id),
    FOREIGN KEY (tenant_id,period_id) REFERENCES pay_periods(tenant_id,id)
);

-- Earlier versions stored the approved buckets and member entries, but not their workspace timezone.
-- Anchor those periods to their existing effective lock at upgrade.
INSERT INTO payroll_period_windows(tenant_id,period_id,timezone,locked_interval)
SELECT p.tenant_id,p.id,t.timezone,tstzrange(p.starts_on::timestamp AT TIME ZONE t.timezone,
       (p.ends_on+1)::timestamp AT TIME ZONE t.timezone,'[)')
FROM pay_periods p JOIN tenants t ON t.id=p.tenant_id WHERE p.status IN ('approved','paid');

ALTER TABLE payroll_period_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll_period_windows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON payroll_period_windows AS RESTRICTIVE
    USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON payroll_period_windows USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON payroll_period_windows TO fsm_app_runtime;

CREATE FUNCTION fsm.freeze_payroll_window() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.status='open' AND NEW.status='approved' THEN
        INSERT INTO payroll_period_windows(tenant_id,period_id,timezone,locked_interval)
        SELECT NEW.tenant_id,NEW.id,t.timezone,tstzrange(NEW.starts_on::timestamp AT TIME ZONE t.timezone,
               (NEW.ends_on+1)::timestamp AT TIME ZONE t.timezone,'[)')
        FROM tenants t WHERE t.id=NEW.tenant_id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER freeze_approved_window AFTER UPDATE OF status ON pay_periods
    FOR EACH ROW EXECUTE FUNCTION fsm.freeze_payroll_window();

-- Check frozen instants as well as dates which still belong to a closed period in the current calendar.
CREATE FUNCTION fsm.payroll_time_locked(workspace uuid, started timestamptz, ended timestamptz)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS(
        SELECT FROM pay_periods p JOIN tenants t ON t.id=p.tenant_id
        LEFT JOIN payroll_period_windows w ON (w.tenant_id,w.period_id)=(p.tenant_id,p.id)
        CROSS JOIN LATERAL (SELECT tstzrange(started,coalesce(ended,started+interval '1 microsecond'),'[)') AS span) attempt
        WHERE p.tenant_id=workspace AND p.status IN ('approved','paid')
          AND (w.locked_interval && attempt.span OR
               tstzrange(p.starts_on::timestamp AT TIME ZONE t.timezone,
                    (p.ends_on+1)::timestamp AT TIME ZONE t.timezone,'[)') && attempt.span)
    )
$$;
REVOKE ALL ON FUNCTION fsm.payroll_time_locked(uuid,timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.payroll_time_locked(uuid,timestamptz,timestamptz) TO fsm_app_runtime;
