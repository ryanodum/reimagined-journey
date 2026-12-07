CREATE OR REPLACE FUNCTION fsm.technician_position(t uuid,m uuid)
RETURNS TABLE(latitude float8,longitude float8,motion text,observed_at timestamptz)
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT * FROM (
  SELECT l.latitude,l.longitude,CASE WHEN speed_mps>0 THEN 'moving' ELSE 'located' END,l.observed_at
    FROM member_live_locations l WHERE (tenant_id,member_id)=(t,m) AND l.source='mobile_gps'
  UNION ALL SELECT ST_Y(f.point::geometry),ST_X(f.point::geometry),f.motion_state,f.observed_at
    FROM provider_member_links l JOIN connector_connections c ON(c.tenant_id,c.id)=(l.tenant_id,l.connection_id)
    JOIN oauth_grants g ON(g.tenant_id,g.id)=(c.tenant_id,c.grant_id) AND g.revoked_at IS NULL
    JOIN fleet_positions f ON(f.tenant_id,f.connection_id,f.vehicle_key)=(l.tenant_id,l.connection_id,l.external_key)
    JOIN members author ON(author.tenant_id,author.id)=(c.tenant_id,c.member_id) AND author.state='active'
    JOIN tenants org ON org.id=c.tenant_id AND org.access_state='open'
    JOIN subscriptions sub ON sub.tenant_id=org.id AND sub.valid_during @> now()
    WHERE (l.tenant_id,l.member_id)=(t,m) AND c.status='connected' AND 'fleet:read'=ANY(c.authorization_scopes)
      AND coalesce(sub.custom_base_plan,sub.plan) IN ('Connect','Grow','Plus')
      AND (sub.state='paid' OR (sub.state='trial' AND sub.plan='Grow' AND upper(sub.valid_during)-lower(sub.valid_during)<=interval '14 days'))
      AND c.provider_key='force' AND org.country='US' AND sub.state='paid'
      AND 'arrival:share'=ANY(c.authorization_scopes)
 ) observation WHERE observed_at BETWEEN now()-interval '15 minutes' AND now()+interval '30 seconds'
 ORDER BY observed_at DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION fsm.technician_position(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.technician_position(uuid,uuid) TO fsm_app_runtime;

CREATE OR REPLACE FUNCTION fsm.arrival_status(token bytea) RETURNS TABLE(latitude float8,longitude float8,motion text,"observedAt" timestamptz,
 "expiresAt" timestamptz,"etaMinutes" integer,technician jsonb,destination jsonb,"arrivalWindowMinutes" integer,"scheduledStart" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 WITH share AS (
   SELECT a.tenant_id,a.visit_id,a.member_id,live.* FROM fsm.live_arrival(token) live
   JOIN provider_arrival_shares a ON a.token_digest=token
   UNION ALL
   SELECT a.tenant_id,a.visit_id,a.member_id,l.latitude,l.longitude,l.motion,l.observed_at,a.expires_at,a.eta_minutes
   FROM visit_arrival_shares a JOIN tenants t ON t.id=a.tenant_id AND t.access_state='open'
   JOIN visits v ON(v.tenant_id,v.id)=(a.tenant_id,a.visit_id)
   JOIN schedule_items s ON(s.tenant_id,s.id,s.version)=(a.tenant_id,v.schedule_item_id,a.schedule_revision) AND s.state='open'
   JOIN schedule_assignments sa ON(sa.tenant_id,sa.schedule_item_id,sa.member_id)=(s.tenant_id,s.id,a.member_id)
   CROSS JOIN LATERAL fsm.technician_position(a.tenant_id,a.member_id) l
   WHERE a.token_digest=token AND a.expires_at>now() AND v.completed_at IS NULL
 )
 SELECT a.latitude,a.longitude,a.motion,a."observedAt",a."expiresAt",a."etaMinutes",jsonb_build_object('displayName',m.display_name,'bio',m.technician_bio,'photoRef',asset.id,
   'avatarUrl',CASE WHEN asset.id IS NOT NULL AND m.avatar_preview IS NOT NULL THEN 'data:image/jpeg;base64,'||replace(encode(m.avatar_preview,'base64'),E'\n','') END),
   CASE WHEN p.location IS NOT NULL THEN jsonb_build_object('latitude',ST_Y(p.location::geometry),'longitude',ST_X(p.location::geometry)) END,
   coalesce(j.arrival_window_minutes,fs.arrival_window_minutes),s.starts_at
 FROM share a
 JOIN members m ON(m.tenant_id,m.id)=(a.tenant_id,a.member_id) AND m.state='active'
 JOIN visits v ON(v.tenant_id,v.id)=(a.tenant_id,a.visit_id) JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
 JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
 JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id)
 LEFT JOIN field_settings fs ON fs.tenant_id=a.tenant_id
 LEFT JOIN media_assets asset ON(asset.tenant_id,asset.id)=(m.tenant_id,m.avatar_asset_id) AND asset.scan_state='ready' AND asset.mime_type IN ('image/png','image/jpeg','image/webp')

$$;
REVOKE ALL ON FUNCTION fsm.arrival_status(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.arrival_status(bytea) TO fsm_app_runtime;

CREATE OR REPLACE FUNCTION fsm.reverse_invoice_commissions() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp SET fsm.tenant_id='' AS $$
DECLARE entry uuid;
BEGIN
 PERFORM set_config('fsm.tenant_id',NEW.tenant_id::text,true);
 FOR entry IN UPDATE commission_entries e SET status='void',pay_period_id=NULL,updated_at=now()
   WHERE e.tenant_id=NEW.tenant_id AND e.status IN ('pending','approved') AND
    (e.invoice_id=NEW.id OR (e.invoice_id IS NULL AND EXISTS (
      SELECT FROM invoice_sources s WHERE (s.tenant_id,s.invoice_id,s.job_id)=(e.tenant_id,NEW.id,e.job_id)
      UNION ALL SELECT FROM invoice_lines l WHERE (l.tenant_id,l.invoice_id,l.job_id)=(e.tenant_id,NEW.id,e.job_id))))
   RETURNING e.id LOOP
   DELETE FROM payroll_extras WHERE tenant_id=NEW.tenant_id AND source_id=entry AND kind='commission' AND paid_at IS NULL;
 END LOOP;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.reverse_invoice_commissions() FROM PUBLIC;

CREATE OR REPLACE FUNCTION fsm.commission_on_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE earned date; source_job uuid;
BEGIN
  SELECT (now() AT TIME ZONE timezone)::date INTO earned FROM tenants WHERE id=NEW.tenant_id;
  IF TG_TABLE_NAME='jobs' THEN
    PERFORM fsm.earn_commissions(NEW.tenant_id,NEW.id,NULL,earned);
  ELSE
    PERFORM fsm.earn_commissions(NEW.tenant_id,NULL,NEW.id,earned);
    FOR source_job IN
      SELECT j.id FROM jobs j WHERE j.tenant_id=NEW.tenant_id AND j.status IN ('closed','requires_invoicing')
      AND j.id IN (SELECT job_id FROM invoice_sources WHERE tenant_id=j.tenant_id AND invoice_id=NEW.id
                   UNION SELECT job_id FROM invoice_lines WHERE tenant_id=j.tenant_id AND invoice_id=NEW.id)
      AND EXISTS (SELECT FROM commission_entries e WHERE (e.tenant_id,e.job_id)=(j.tenant_id,j.id)
                  AND e.invoice_id IS NULL AND e.status='void')
    LOOP
      PERFORM fsm.earn_commissions(NEW.tenant_id,source_job,NULL,earned);
    END LOOP;
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE membership_notice_queue DROP CONSTRAINT membership_notice_queue_status_check,
  ADD CHECK(status IN ('pending','sent','skipped','failed'));
ALTER TABLE membership_benefit_reminders DROP CONSTRAINT membership_benefit_reminders_status_check,
  ADD CHECK(status IN ('pending','sent','booked','redeemed','skipped','failed'));

CREATE OR REPLACE VIEW crm_history_rows WITH (security_invoker = true) AS
SELECT tenant_id,client_id,id,'request' AS kind,summary AS label,status AS state,created_at AS occurred_at FROM requests
UNION ALL SELECT tenant_id,client_id,id,'quote',quote_number,status,issued_at FROM quotes WHERE reverted_at IS NULL
UNION ALL SELECT tenant_id,client_id,id,'job',title,status,created_at FROM jobs
UNION ALL SELECT j.tenant_id,j.client_id,v.id,'visit',s.title,s.state,s.starts_at FROM jobs j
  JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id)
  JOIN schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
UNION ALL SELECT tenant_id,client_id,id,'invoice',number,state,created_at FROM invoices
UNION ALL SELECT tenant_id,client_id,id,'payment',method,'received',received_at FROM payments
UNION ALL SELECT t.tenant_id,t.client_id,m.id,'message',m.channel,m.direction,m.sent_at FROM communication_threads t
  JOIN communication_messages m ON (m.tenant_id,m.thread_id)=(t.tenant_id,t.id) WHERE m.alert_member_id IS NULL AND NOT t.removed AND m.recorded_at>t.hidden_through
UNION ALL SELECT tenant_id,client_id,id,'call',direction||' call',state,started_at FROM voip_calls v
  WHERE NOT EXISTS (SELECT FROM receptionist_conversations r WHERE r.channel='voice' AND NOT r.is_test
    AND (r.tenant_id,r.client_id,r.provider_session_id)=(v.tenant_id,v.client_id,v.provider_call_sid))
UNION ALL SELECT tenant_id,client_id,id,'receptionist_call','Receptionist call',state,started_at FROM receptionist_conversations WHERE channel='voice' AND NOT is_test;

GRANT SELECT(tenant_id,payment_id,entry_id) ON offline_payment_reversals TO fsm_worker_runtime;
INSERT INTO principal_capabilities(principal,capability,action) VALUES ('portal_customer','memberships','manage');
