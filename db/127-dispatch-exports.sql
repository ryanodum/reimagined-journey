ALTER TABLE calendar_preferences ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0);
ALTER TABLE calendar_feeds ADD COLUMN provider text NOT NULL DEFAULT 'generic' CHECK(provider IN ('generic','google','apple','outlook')),
 ADD COLUMN audience text NOT NULL DEFAULT 'mine' CHECK(audience IN('mine','permitted')),
 ADD COLUMN scope_ceiling text NOT NULL DEFAULT 'assigned' CHECK(scope_ceiling IN('own','assigned','crew','all')),
 ADD COLUMN created_at timestamptz NOT NULL DEFAULT statement_timestamp(), ADD COLUMN creation_command uuid;
CREATE UNIQUE INDEX calendar_feed_creation ON calendar_feeds(tenant_id,member_id,creation_command);
CREATE TABLE calendar_signing_keys(
 tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
 signing_key bytea NOT NULL DEFAULT gen_random_bytes(32) CHECK(octet_length(signing_key)=32)
);
ALTER TABLE calendar_signing_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE calendar_signing_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON calendar_signing_keys AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON calendar_signing_keys USING(true) WITH CHECK(true);
-- Stable per-command credentials allow a staff member to recover an interrupted create response.
-- Revocation is checked independently, even when the same deterministic secret is presented again.
CREATE FUNCTION fsm.calendar_signing_token(t uuid,member uuid,access_session uuid,command uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
DECLARE k bytea;
BEGIN
 IF t IS DISTINCT FROM fsm.tenant_id() OR NOT EXISTS(SELECT FROM access_sessions s JOIN members m
  ON(m.tenant_id,m.id)=(s.tenant_id,s.member_id) WHERE s.tenant_id=t AND s.id=access_session AND s.member_id=member
  AND s.revoked_at IS NULL AND s.expires_at>statement_timestamp() AND m.state='active') THEN
  RAISE EXCEPTION 'Calendar issuance requires a verified staff session' USING ERRCODE='42501';
 END IF;
 INSERT INTO calendar_signing_keys(tenant_id) VALUES(t) ON CONFLICT DO NOTHING;
 SELECT signing_key INTO STRICT k FROM calendar_signing_keys WHERE tenant_id=t;
 RETURN encode(hmac(convert_to('calendar-v1/'||t||'/'||member||'/'||command,'UTF8'),k,'sha256'),'hex');
END $$;
REVOKE ALL ON FUNCTION fsm.calendar_signing_token(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.calendar_signing_token(uuid,uuid,uuid,uuid) TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE(layout,work_kinds,visible_members,color_rules,revision) ON calendar_preferences TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE(revoked_at) ON calendar_feeds TO fsm_app_runtime;
GRANT SELECT(tenant_id,id,job_id,instruction_override,schedule_item_id) ON visits TO fsm_app_runtime;
GRANT SELECT(tenant_id,id,client_id,property_id,title,instructions,job_number,currency,arrival_window_minutes) ON jobs TO fsm_app_runtime;
GRANT SELECT(tenant_id,job_id,quantity,unit_price_minor) ON job_lines TO fsm_app_runtime;
GRANT SELECT ON dispatch_routes,dispatch_stops TO fsm_app_runtime;
