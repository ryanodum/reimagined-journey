ALTER TABLE public.communication_settings
  ADD COLUMN email_sender_name text,
  ADD COLUMN twilio_subaccount_sid text,
  ADD COLUMN twilio_auth_token_enc bytea,
  ADD COLUMN sms_from_e164 text CHECK (sms_from_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  ADD COLUMN sms_registration_type text NOT NULL DEFAULT 'none' CHECK (sms_registration_type IN ('none','a2p_10dlc','toll_free')),
  ADD COLUMN sms_registration_state text NOT NULL DEFAULT 'not_started' CHECK (sms_registration_state IN ('not_started','draft','submitted','verified','rejected')),
  ADD COLUMN sms_registration_details jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN sms_quiet_hours_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN sms_quiet_start_hour smallint NOT NULL DEFAULT 21 CHECK (sms_quiet_start_hour BETWEEN 0 AND 23),
  ADD COLUMN sms_quiet_end_hour smallint NOT NULL DEFAULT 8 CHECK (sms_quiet_end_hour BETWEEN 0 AND 23),
  ADD COLUMN sms_cycle_month date NOT NULL DEFAULT date_trunc('month',now())::date,
  ADD COLUMN sms_segments_used integer NOT NULL DEFAULT 0 CHECK (sms_segments_used >= 0),
  ADD COLUMN sms_overage_segments_used integer NOT NULL DEFAULT 0 CHECK (sms_overage_segments_used >= 0),
  ADD COLUMN sms_overage_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN sms_overage_cap_segments integer NOT NULL DEFAULT 2000 CHECK (sms_overage_cap_segments BETWEEN 0 AND 2000),
  ADD COLUMN sms_overage_price_id text,
  ADD COLUMN sms_extra_pack_segments integer NOT NULL DEFAULT 0 CHECK (sms_extra_pack_segments >= 0),
  ADD COLUMN sms_monthly_override integer CHECK (sms_monthly_override >= 0);

REVOKE SELECT,INSERT,UPDATE ON public.communication_settings FROM fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT(tenant_id,id,suppress_appointment_link,company_reply_email,last_eta_minutes,business_timezone,configured_by,
 confirm_approved_assessments,automatic_followup,include_survey,office_phone,email_sender_name,twilio_subaccount_sid,sms_from_e164,
 sms_registration_type,sms_registration_state,sms_registration_details,sms_quiet_hours_enabled,sms_quiet_start_hour,sms_quiet_end_hour,
 sms_cycle_month,sms_segments_used,sms_overage_segments_used,sms_overage_enabled,sms_overage_cap_segments,sms_overage_price_id,sms_extra_pack_segments,sms_monthly_override)
 ON public.communication_settings TO fsm_app_runtime,fsm_worker_runtime;
GRANT INSERT(tenant_id,id,suppress_appointment_link,company_reply_email,last_eta_minutes,business_timezone,configured_by,confirm_approved_assessments,
 automatic_followup,include_survey,office_phone), UPDATE(suppress_appointment_link,company_reply_email,last_eta_minutes,business_timezone,configured_by,
 confirm_approved_assessments,automatic_followup,include_survey,office_phone,email_sender_name,sms_quiet_hours_enabled,sms_quiet_start_hour,
 sms_quiet_end_hour,sms_overage_enabled,sms_overage_price_id,twilio_subaccount_sid,twilio_auth_token_enc,sms_from_e164,sms_registration_type,sms_registration_details)
 ON public.communication_settings TO fsm_app_runtime;

CREATE FUNCTION fsm.set_sms_registration_state(t uuid, operation text, target text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 UPDATE public.communication_settings s SET sms_registration_state=target
 WHERE t=fsm.tenant_id() AND s.tenant_id=t AND s.sms_registration_details->>'operation'=operation
 AND s.twilio_subaccount_sid IS NOT NULL AND (
   target=s.sms_registration_state OR
   (target='draft' AND s.sms_registration_state IN ('not_started','rejected')) OR
   (target='submitted' AND s.sms_from_e164 IS NOT NULL AND
     (s.sms_registration_state IN ('draft','rejected') OR
      (s.sms_registration_state='verified' AND s.sms_registration_details->>'simulator'='true'))) OR
   (target='rejected' AND s.sms_registration_state='submitted') OR
   (target='verified' AND s.sms_from_e164 IS NOT NULL AND
     ((s.sms_registration_state='submitted' AND
        (s.sms_registration_details ? 'campaignSid' OR s.sms_registration_details ? 'verificationSid')) OR
      (s.sms_registration_state='draft' AND s.sms_registration_details->>'simulator'='true'))));
 IF NOT FOUND THEN RAISE EXCEPTION 'Invalid SMS registration transition' USING ERRCODE='42501'; END IF;
END $$;
REVOKE ALL ON FUNCTION fsm.set_sms_registration_state(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.set_sms_registration_state(uuid,text,text) TO fsm_app_runtime;

CREATE FUNCTION fsm.comms_ciphertext(t uuid) RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT twilio_auth_token_enc FROM public.communication_settings WHERE tenant_id=t AND t=fsm.tenant_id()
$$;
REVOKE ALL ON FUNCTION fsm.comms_ciphertext(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.comms_ciphertext(uuid) TO fsm_app_runtime,fsm_worker_runtime;

CREATE FUNCTION fsm.sms_allowance(plan text, custom_limit integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE plan WHEN 'Solo' THEN 250 WHEN 'Core' THEN 250 WHEN 'Connect' THEN 500 WHEN 'Crew' THEN 1000
 WHEN 'Grow' THEN 1000 WHEN 'Plus' THEN 2500 WHEN 'Custom' THEN coalesce(custom_limit,1000) ELSE 0 END
$$;
-- Delivery IDs survive retries and month boundaries. Only the reservation function may write the ledger.
CREATE TABLE fsm.sms_reservations(tenant_id uuid NOT NULL, delivery_id uuid NOT NULL,PRIMARY KEY(tenant_id,delivery_id));
REVOKE ALL ON fsm.sms_reservations FROM PUBLIC,fsm_app_runtime,fsm_worker_runtime;
CREATE FUNCTION fsm.reserve_sms_segments(t uuid, segments integer, delivery uuid DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s public.communication_settings; cycle date := date_trunc('month',now())::date; cap bigint; active_plan text;
 overage bigint; event_delivery uuid := coalesce(delivery,gen_random_uuid());
BEGIN
 IF t IS DISTINCT FROM fsm.tenant_id() OR t IS NULL OR segments IS NULL OR segments < 1 THEN RAISE EXCEPTION 'Invalid SMS reservation'; END IF;
 INSERT INTO public.communication_settings(tenant_id,company_reply_email,business_timezone)
 SELECT id,'',timezone FROM public.tenants WHERE id=t ON CONFLICT(tenant_id) DO NOTHING;
 SELECT * INTO STRICT s FROM public.communication_settings WHERE tenant_id=t FOR UPDATE;
 SELECT plan INTO active_plan FROM public.subscriptions WHERE tenant_id=t AND state IN('paid','trial') AND valid_during @> now();
 IF active_plan IS NULL THEN RETURN false; END IF;
 IF s.sms_cycle_month<>cycle THEN
   s.sms_segments_used:=0; s.sms_overage_segments_used:=0;
   UPDATE public.communication_settings SET sms_cycle_month=cycle,sms_segments_used=0,sms_overage_segments_used=0 WHERE tenant_id=t;
 END IF;
 IF EXISTS(SELECT FROM fsm.sms_reservations WHERE tenant_id=t AND delivery_id=delivery) THEN RETURN true; END IF;
 cap:=fsm.sms_allowance(active_plan,s.sms_monthly_override)::bigint+s.sms_extra_pack_segments;
 overage:=greatest(0,segments-greatest(0,cap-s.sms_segments_used));
 IF overage>0 AND (NOT s.sms_overage_enabled OR nullif(s.sms_overage_price_id,'') IS NULL
     OR s.sms_overage_segments_used::bigint+overage>s.sms_overage_cap_segments) THEN RETURN false; END IF;
 UPDATE public.communication_settings SET sms_segments_used=sms_segments_used+segments,
 sms_overage_segments_used=sms_overage_segments_used+overage WHERE tenant_id=t;
 IF overage>0 THEN
   INSERT INTO public.outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,correlation_id,payload)
   VALUES(t,'sms.overage.recorded','sms_delivery',event_delivery,1,event_delivery,
     jsonb_build_object('cycleMonth',cycle,'segments',overage,'deliveryId',event_delivery,
                        'overageSegmentsUsed',s.sms_overage_segments_used+overage,'priceId',s.sms_overage_price_id));
 END IF;
 IF delivery IS NOT NULL THEN INSERT INTO fsm.sms_reservations VALUES(t,delivery); END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION fsm.reserve_sms_segments(uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.reserve_sms_segments(uuid,integer,uuid) TO fsm_app_runtime,fsm_worker_runtime;
ALTER TABLE public.comms_sms_queue ADD COLUMN error_code text;
ALTER TABLE public.service_notice_deliveries ADD COLUMN error_code text;
GRANT fsm_hub_mail_delivery TO fsm_worker_runtime WITH INHERIT FALSE, SET TRUE;
GRANT EXECUTE ON FUNCTION fsm.list_active_worker_tenants() TO fsm_hub_mail_delivery;


-- Compare historical national-format contacts and opt-outs with new E.164 addresses.
CREATE FUNCTION fsm.contact_phone(value text,country text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
 WITH clean AS (SELECT regexp_replace(regexp_replace(value,'[[:space:]().-]','','g'),'^00','+') n)
 SELECT CASE
 WHEN n ~ '^\+[1-9][0-9]{6,14}$' THEN n
 WHEN country IN ('US','CA') AND n ~ '^[2-9][0-9]{9}$' THEN '+1'||n
 WHEN country IN ('US','CA') AND n ~ '^1[2-9][0-9]{9}$' THEN '+'||n
 WHEN country='GB' AND n ~ '^(0[1-9][0-9]{8,9}|[1-9][0-9]{9})$' THEN '+44'||regexp_replace(n,'^0','') END FROM clean
$$;

