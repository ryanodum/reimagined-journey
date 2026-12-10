ALTER TABLE access_sessions
  ADD COLUMN session_family_id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN refresh_family_id uuid,
  ADD COLUMN refresh_history_digests bytea[] NOT NULL DEFAULT '{}' CHECK (cardinality(refresh_history_digests) <= 128),
  ADD COLUMN previous_refresh_digest bytea,
  ADD COLUMN previous_refresh_until timestamptz,
  ADD COLUMN previous_refresh_grace_used boolean NOT NULL DEFAULT false,
  ADD COLUMN rotated_at timestamptz,
  ADD COLUMN refresh_expires_at timestamptz,
  ADD COLUMN refresh_lifetime_cap timestamptz;
CREATE INDEX access_session_family ON access_sessions(session_family_id,id);
CREATE UNIQUE INDEX access_session_refresh_owner ON access_sessions(session_family_id)
  WHERE refresh_digest IS NOT NULL AND refresh_expires_at IS NOT NULL;
CREATE UNIQUE INDEX access_refresh_family ON access_sessions(refresh_family_id) WHERE refresh_family_id IS NOT NULL;

-- Serialize across workspaces, including a concurrent switch inserting a new family member.
CREATE FUNCTION fsm.lock_session_family(family uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(family::text, 271));
  PERFORM FROM public.access_sessions WHERE session_family_id=family ORDER BY id FOR UPDATE;
END $$;

CREATE FUNCTION fsm.revoke_locked_family(family uuid, subject uuid) RETURNS void
LANGUAGE sql SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.access_sessions s SET revoked_at=clock_timestamp() FROM public.members m
  WHERE s.session_family_id=family AND s.revoked_at IS NULL
    AND (m.tenant_id,m.id)=(s.tenant_id,s.member_id) AND m.identity_id=subject;
$$;
REVOKE ALL ON FUNCTION fsm.lock_session_family(uuid),fsm.revoke_locked_family(uuid,uuid) FROM PUBLIC;

CREATE FUNCTION fsm.logout_session(bearer_digest bytea) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE family uuid; subject uuid;
BEGIN
  SELECT s.session_family_id INTO family FROM public.access_sessions s
    WHERE s.tenant_id=fsm.tenant_id() AND s.access_digest=bearer_digest AND s.revoked_at IS NULL;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM fsm.lock_session_family(family);
  SELECT m.identity_id INTO subject FROM public.access_sessions s JOIN public.members m ON (m.tenant_id,m.id)=(s.tenant_id,s.member_id)
    WHERE s.tenant_id=fsm.tenant_id() AND s.access_digest=bearer_digest AND s.revoked_at IS NULL;
  IF FOUND THEN PERFORM fsm.revoke_locked_family(family,subject); END IF;
END $$;

CREATE FUNCTION fsm.issue_refreshable_session(account uuid, subject uuid, verified_hash text,
  bearer_digest bytea, refresh_hash bytea, locator uuid, device text)
RETURNS TABLE(expires_at timestamptz, refresh_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF locator IS NULL OR octet_length(refresh_hash) IS DISTINCT FROM 32 OR octet_length(bearer_digest) IS DISTINCT FROM 32 THEN RETURN; END IF;
  PERFORM 1 FROM fsm.issue_password_session(account,subject,verified_hash,bearer_digest,device);
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY UPDATE public.access_sessions s SET refresh_digest=refresh_hash,refresh_family_id=locator,refresh_expires_at=now()+interval '30 days'
    WHERE s.tenant_id=account AND s.access_digest=bearer_digest RETURNING s.expires_at,s.refresh_expires_at;
END $$;

CREATE FUNCTION fsm.rotate_session_tokens(account uuid,locator uuid,presented bytea,next_bearer_digest bytea,next_refresh_digest bytea)
RETURNS TABLE(expires_at timestamptz, refresh_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE family uuid; subject uuid; live public.access_sessions; retry boolean; at_time timestamptz;
BEGIN
  IF account IS DISTINCT FROM fsm.tenant_id() OR octet_length(presented) IS DISTINCT FROM 32
    OR octet_length(next_bearer_digest) IS DISTINCT FROM 32 OR octet_length(next_refresh_digest) IS DISTINCT FROM 32 THEN RETURN; END IF;
  -- Old workspace locators remain valid for identifying a displaced token's family.
  SELECT s.session_family_id,m.identity_id INTO family,subject
    FROM public.access_sessions s JOIN public.members m ON (m.tenant_id,m.id)=(s.tenant_id,s.member_id)
    WHERE s.tenant_id=account AND s.refresh_family_id=locator;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM fsm.lock_session_family(family);
  SELECT s.* INTO live FROM public.access_sessions s JOIN public.members m ON (m.tenant_id,m.id)=(s.tenant_id,s.member_id)
    WHERE s.session_family_id=family AND m.identity_id=subject AND s.revoked_at IS NULL
      AND s.refresh_digest IS NOT NULL AND s.refresh_expires_at>clock_timestamp() FOR UPDATE OF s;
  IF NOT FOUND THEN RETURN; END IF;
  at_time := clock_timestamp();
  IF presented=live.refresh_digest AND live.refresh_family_id=locator THEN
    retry := false;
  ELSIF presented=live.previous_refresh_digest AND live.refresh_family_id=locator
      AND at_time<=live.previous_refresh_until AND NOT live.previous_refresh_grace_used THEN
    retry := true;
  ELSIF presented=ANY(live.refresh_history_digests) THEN
    PERFORM fsm.revoke_locked_family(family,subject);
    RETURN;
  ELSE
    RETURN;
  END IF;
  PERFORM FROM public.members m JOIN public.identities i ON i.id=m.identity_id JOIN public.tenants t ON t.id=m.tenant_id
    WHERE m.tenant_id=account AND m.id=live.member_id AND m.state='active' AND t.access_state='open'
      AND i.session_generation=live.generation FOR SHARE OF m,i,t;
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY UPDATE public.access_sessions s SET access_digest=next_bearer_digest,refresh_digest=next_refresh_digest,
    refresh_history_digests=array_append(live.refresh_history_digests[greatest(1,cardinality(live.refresh_history_digests)-126):128],live.refresh_digest),
    previous_refresh_digest=CASE WHEN retry THEN live.previous_refresh_digest ELSE live.refresh_digest END,
    previous_refresh_until=CASE WHEN retry THEN live.previous_refresh_until ELSE at_time+interval '120 seconds' END,
    previous_refresh_grace_used=retry,rotated_at=at_time,
    expires_at=least(at_time+interval '1 hour',live.refresh_lifetime_cap),
    refresh_expires_at=least(at_time+interval '30 days',live.refresh_lifetime_cap)
    WHERE s.tenant_id=account AND s.id=live.id RETURNING s.expires_at,s.refresh_expires_at;
END $$;

CREATE FUNCTION fsm.switch_location_session(sid uuid,destination uuid,bearer_digest bytea,refresh_hash bytea,locator uuid)
RETURNS TABLE(expires_at timestamptz, refresh_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE source public.access_sessions; family uuid; subject uuid; cap timestamptz; owner public.access_sessions; displaced bytea[];
BEGIN
  IF locator IS NULL OR octet_length(refresh_hash) IS DISTINCT FROM 32 OR octet_length(bearer_digest) IS DISTINCT FROM 32 THEN RETURN; END IF;
  SELECT s.session_family_id INTO family FROM public.access_sessions s WHERE s.tenant_id=fsm.tenant_id() AND s.id=sid;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM fsm.lock_session_family(family);
  SELECT s.* INTO source FROM public.access_sessions s WHERE s.tenant_id=fsm.tenant_id() AND s.id=sid
    AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp();
  IF NOT FOUND THEN RETURN; END IF;
  SELECT m.identity_id INTO STRICT subject FROM public.members m WHERE (m.tenant_id,m.id)=(source.tenant_id,source.member_id);
  PERFORM FROM fsm.switch_location_session(sid,destination,bearer_digest);
  IF NOT FOUND THEN RETURN; END IF;
  cap := least(now()+interval '30 days',coalesce(source.refresh_expires_at,source.expires_at));
  SELECT s.* INTO owner FROM public.access_sessions s JOIN public.members m ON (m.tenant_id,m.id)=(s.tenant_id,s.member_id)
    WHERE s.session_family_id=family AND m.identity_id=subject AND s.refresh_digest IS NOT NULL AND s.refresh_expires_at IS NOT NULL;
  IF FOUND THEN
    displaced := array_append(owner.refresh_history_digests[greatest(1,cardinality(owner.refresh_history_digests)-126):128],owner.refresh_digest);
    UPDATE public.access_sessions s SET refresh_digest=NULL,previous_refresh_digest=NULL,previous_refresh_until=NULL,
      previous_refresh_grace_used=true,refresh_history_digests='{}' WHERE (s.tenant_id,s.id)=(owner.tenant_id,owner.id);
  END IF;
  RETURN QUERY UPDATE public.access_sessions s SET session_family_id=family,refresh_family_id=locator,refresh_digest=refresh_hash,
      refresh_history_digests=coalesce(displaced,'{}'),refresh_lifetime_cap=cap,refresh_expires_at=cap,
      expires_at=least(now()+interval '12 hours',source.expires_at,cap)
    WHERE s.tenant_id=destination AND s.access_digest=bearer_digest RETURNING s.expires_at,s.refresh_expires_at;
END $$;
REVOKE EXECUTE ON FUNCTION fsm.switch_location_session(uuid,uuid,bytea) FROM fsm_identity_runtime;
REVOKE ALL ON FUNCTION fsm.switch_location_session(uuid,uuid,bytea,bytea,uuid),fsm.logout_session(bytea),
  fsm.issue_refreshable_session(uuid,uuid,text,bytea,bytea,uuid,text),fsm.rotate_session_tokens(uuid,uuid,bytea,bytea,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.switch_location_session(uuid,uuid,bytea,bytea,uuid),fsm.logout_session(bytea),
  fsm.issue_refreshable_session(uuid,uuid,text,bytea,bytea,uuid,text),fsm.rotate_session_tokens(uuid,uuid,bytea,bytea,bytea) TO fsm_identity_runtime;

-- Remember the last revision that invalidated a cached schedule, including unknown
-- pre-migration revisions. An edit to instructions or the team in this transaction
-- can advance the version without changing when the work was authorized.
ALTER TABLE schedule_items ADD COLUMN field_conflict_version bigint;
CREATE FUNCTION fsm.track_field_revision() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF (NEW.local_day,NEW.starts_at,NEW.ends_at,NEW.duration_minutes,NEW.tzid,NEW.state,NEW.property_id)
       IS DISTINCT FROM (OLD.local_day,OLD.starts_at,OLD.ends_at,OLD.duration_minutes,OLD.tzid,OLD.state,OLD.property_id)
     OR (NEW.title IS NOT DISTINCT FROM OLD.title AND NOT EXISTS (
       SELECT FROM public.visits v WHERE v.tenant_id=NEW.tenant_id AND v.schedule_item_id=NEW.id
         AND v.xmin=pg_current_xact_id()::xid
       UNION ALL SELECT FROM public.schedule_assignments a WHERE a.tenant_id=NEW.tenant_id AND a.schedule_item_id=NEW.id
         AND a.xmin=pg_current_xact_id()::xid
     )) THEN
    NEW.field_conflict_version=NEW.version;
  ELSE
    NEW.field_conflict_version=coalesce(OLD.field_conflict_version,OLD.version);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER field_revision BEFORE UPDATE OF version ON schedule_items FOR EACH ROW
  WHEN (OLD.version IS DISTINCT FROM NEW.version) EXECUTE FUNCTION fsm.track_field_revision();

-- Each dispatch event addresses one installation. Keep the mention-only foreign
-- keys and reuse the transactional outbox for the independent dispatch lifecycle.
ALTER TABLE outbox_events ADD COLUMN push_ticket text, ADD COLUMN push_mailbox_payload jsonb;
CREATE UNIQUE INDEX queued_field_dispatch_per_job ON outbox_events(tenant_id,(payload->>'memberId'),(payload->>'jobId'))
  WHERE topic='field_dispatch' AND published_at IS NULL AND dead_at IS NULL AND push_ticket IS NULL;

CREATE FUNCTION fsm.enqueue_dispatch_events(account uuid,events jsonb) RETURNS void
LANGUAGE sql SET search_path=pg_catalog,pg_temp AS $$
  INSERT INTO public.outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
    SELECT s.tenant_id,e.kind,'field_device_visit',gen_random_uuid(),e.version,
      jsonb_build_object('visitId',v.id,'jobId',v.job_id,'memberId',s.member_id,'deviceId',s.device_id,'revision',s.revision),v.id
    FROM jsonb_to_recordset(events) AS e(member uuid,kind text,visit uuid,version bigint)
    JOIN public.visits v ON v.tenant_id=account AND v.id=e.visit
    JOIN public.schedule_items i ON (i.tenant_id,i.id)=(v.tenant_id,v.schedule_item_id)
    JOIN public.field_push_subscriptions s ON s.tenant_id=account AND s.member_id=e.member AND s.enabled
    JOIN public.field_devices d ON (d.tenant_id,d.id,d.member_id)=(s.tenant_id,s.device_id,s.member_id) AND d.revoked_at IS NULL
    JOIN public.access_sessions a ON (a.tenant_id,a.id,a.member_id)=(s.tenant_id,s.session_id,s.member_id) AND a.revoked_at IS NULL
    WHERE e.kind IN ('field_dispatch','field_reschedule')
      AND (i.starts_at IS NULL OR i.starts_at <= now()+interval '3 days')
      AND (i.ends_at IS NULL OR i.ends_at >= now()-interval '1 hour')
      AND (i.starts_at IS NOT NULL OR i.local_day IS NULL OR i.local_day BETWEEN
        ((now()-interval '1 hour') AT TIME ZONE i.tzid)::date AND ((now()+interval '3 days') AT TIME ZONE i.tzid)::date)
    ORDER BY s.member_id,v.job_id,i.local_day,i.starts_at,v.id,d.last_active_at DESC NULLS LAST,d.id
    ON CONFLICT DO NOTHING;
$$;
REVOKE ALL ON FUNCTION fsm.enqueue_dispatch_events(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.enqueue_dispatch_events(uuid,jsonb) TO fsm_app_runtime;

-- Recurrence inserts assignments inside the SQL materializer, including worker lookahead.
CREATE FUNCTION fsm.notify_materialized_assignment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM fsm.enqueue_dispatch_events(NEW.tenant_id,jsonb_build_array(jsonb_build_object(
    'kind','field_dispatch','member',NEW.member_id,'visit',v.id,'version',s.version)))
    FROM public.visits v JOIN public.schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
    WHERE v.tenant_id=NEW.tenant_id AND v.schedule_item_id=NEW.schedule_item_id AND v.pattern_id IS NOT NULL;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION fsm.notify_materialized_assignment() FROM PUBLIC;
CREATE TRIGGER dispatch_materialized_assignment AFTER INSERT ON schedule_assignments FOR EACH ROW
  WHEN (current_user='fsm_job_pattern_writer') EXECUTE FUNCTION fsm.notify_materialized_assignment();
CREATE INDEX field_dispatch_due ON outbox_events(tenant_id,next_attempt_at,id)
  WHERE topic IN ('field_dispatch','field_reschedule') AND published_at IS NULL AND dead_at IS NULL;
CREATE VIEW fsm.field_dispatch_jobs WITH(security_barrier=true) AS
  SELECT * FROM public.outbox_events WHERE tenant_id=fsm.tenant_id()
    AND topic IN ('field_dispatch','field_reschedule') WITH LOCAL CHECK OPTION;
GRANT SELECT, UPDATE(attempt_count,next_attempt_at,published_at,dead_at,last_error_code,push_ticket,push_mailbox_payload)
  ON fsm.field_dispatch_jobs TO fsm_worker_runtime;
CREATE VIEW fsm.field_push_mailbox WITH(security_barrier=true) AS
  SELECT tenant_id,mention_id AS event_id,device_id,payload FROM public.field_push_mailbox WHERE tenant_id=fsm.tenant_id()
  UNION ALL SELECT tenant_id,id,(payload->>'deviceId')::uuid,push_mailbox_payload FROM fsm.field_dispatch_jobs
    WHERE push_mailbox_payload IS NOT NULL;
