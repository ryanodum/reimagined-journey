-- Keep disabled subscriptions and their delivery history, but reserve an endpoint
-- only for the current registration. A new registration has a new signing key.
ALTER TABLE webhook_subscriptions
  DROP CONSTRAINT webhook_subscriptions_tenant_id_grant_id_topic_endpoint_uri_key;
CREATE UNIQUE INDEX webhook_subscriptions_enabled_endpoint
  ON webhook_subscriptions(tenant_id,grant_id,topic,endpoint_uri) WHERE enabled;

-- A customer may request further changes after a resend of the same document
-- revision. Each change request has its own durable identity.
CREATE FUNCTION fsm.emit_quote_change_request() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public AS $$
BEGIN
  INSERT INTO public.outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
  VALUES(NEW.tenant_id,'quote.change_requested','quote_change_request',NEW.id,NEW.revision,
         jsonb_build_object('quoteId',NEW.quote_id,'revision',NEW.revision,'changeId',NEW.id),NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER emit_quote_change_request AFTER INSERT ON quote_change_requests FOR EACH ROW
EXECUTE FUNCTION fsm.emit_quote_change_request();

CREATE FUNCTION fsm.emit_quote_archived() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public AS $$
BEGIN
  INSERT INTO public.outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
  VALUES(NEW.tenant_id,'quote.archived','quote',NEW.id,NEW.revision,
         jsonb_build_object('quoteId',NEW.id,'revision',NEW.revision,'reasonCode',NEW.loss_reason),gen_random_uuid());
  RETURN NEW;
END $$;
CREATE TRIGGER emit_quote_archived AFTER UPDATE OF status ON quotes FOR EACH ROW
WHEN(NEW.status IS DISTINCT FROM OLD.status AND NEW.status='archived') EXECUTE FUNCTION fsm.emit_quote_archived();

CREATE OR REPLACE FUNCTION fsm.enqueue_app_events() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 INSERT INTO public.webhook_deliveries(tenant_id,subscription_id,event_id,status,payload,available_at)
 SELECT NEW.tenant_id,s.id,NEW.id,'queued',jsonb_build_object('id',NEW.id,'topic',NEW.topic,'recordId',CASE WHEN NEW.topic='quote.change_requested' AND NEW.aggregate_type='quote_change_request' THEN (NEW.payload->>'quoteId')::uuid ELSE NEW.aggregate_id END,
 'revision',NEW.aggregate_version::text,'occurredAt',NEW.recorded_at,'apiVersion',s.schema_date),NEW.recorded_at
 FROM public.webhook_subscriptions s JOIN public.oauth_grants g ON(g.tenant_id,g.id)=(s.tenant_id,s.grant_id)
 JOIN public.oauth_apps a ON a.id=g.app_id JOIN public.members m ON(m.tenant_id,m.id)=(g.tenant_id,g.member_id)
 WHERE s.tenant_id=NEW.tenant_id AND s.enabled AND s.topic=NEW.topic AND g.revoked_at IS NULL AND 'hooks:manage'=ANY(g.scopes)
 AND m.state='active' AND a.visibility<>'suspended' AND g.scopes<@a.allowed_scopes ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
