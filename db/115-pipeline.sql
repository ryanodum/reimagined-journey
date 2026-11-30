-- Maintain source lineage even if Pipeline is enabled after the original business transaction.
ALTER TABLE pipeline_opportunities ADD COLUMN workflow_stage text NOT NULL DEFAULT 'request'
    CHECK (workflow_stage IN ('request','draft','sent','won','lost'));
ALTER TABLE pipeline_opportunities ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision > 0);
ALTER TABLE pipeline_opportunities ADD COLUMN hidden boolean NOT NULL DEFAULT false;
ALTER TABLE pipeline_opportunities ADD COLUMN owner_overridden boolean NOT NULL DEFAULT false;
ALTER TABLE pipeline_opportunities ALTER CONSTRAINT pipeline_opportunities_tenant_id_client_id_request_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE pipeline_opportunities ALTER CONSTRAINT pipeline_opportunities_tenant_id_client_id_quote_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE pipeline_stages ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK(version>0);
CREATE FUNCTION pipeline_protect_fixed_stage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.kind='system' AND (NEW.label,NEW.position,NEW.kind,NEW.system_key) IS DISTINCT FROM
                              (OLD.label,OLD.position,OLD.kind,OLD.system_key) THEN
        RAISE EXCEPTION 'System pipeline stages are fixed' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER protect_fixed_pipeline_stage BEFORE UPDATE ON pipeline_stages FOR EACH ROW EXECUTE FUNCTION pipeline_protect_fixed_stage();
CREATE TABLE pipeline_configuration (
    tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
    revision integer NOT NULL DEFAULT 1 CHECK (revision>0)
);
CREATE TABLE pipeline_commands (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL,
    actor_id uuid NOT NULL,
    operation text NOT NULL,
    input_digest text NOT NULL,
    result jsonb NOT NULL,
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,actor_id) REFERENCES members(tenant_id,id)
);
CREATE INDEX pipeline_command_aggregate ON pipeline_commands(tenant_id,(result->>'id'));
ALTER TABLE pipeline_configuration ENABLE ROW LEVEL SECURITY;
ALTER TABLE pipeline_configuration FORCE ROW LEVEL SECURITY;
CREATE POLICY pipeline_configuration_access ON pipeline_configuration USING(true) WITH CHECK(true);
CREATE POLICY pipeline_configuration_tenant ON pipeline_configuration AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
ALTER TABLE pipeline_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE pipeline_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY pipeline_command_access ON pipeline_commands USING(true) WITH CHECK(true);
CREATE POLICY pipeline_commands_tenant ON pipeline_commands AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE INDEX pipeline_seller_date ON pipeline_opportunities(tenant_id,salesperson_id,last_activity_at DESC,id) WHERE NOT hidden;
GRANT SELECT,INSERT ON pipeline_commands TO fsm_app_runtime;
GRANT SELECT,UPDATE(revision) ON pipeline_configuration TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE(label,position,version) ON pipeline_stages TO fsm_app_runtime;
GRANT SELECT,UPDATE(stage_id,salesperson_id,owner_overridden,last_activity_at,revision,loss_reason) ON pipeline_opportunities TO fsm_app_runtime;
GRANT SELECT,INSERT ON pipeline_stage_events TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON opportunity_tasks TO fsm_app_runtime;

CREATE FUNCTION pipeline_seed(t uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
    INSERT INTO pipeline_configuration(tenant_id) VALUES(t) ON CONFLICT DO NOTHING;
    INSERT INTO pipeline_stages(tenant_id,label,kind,system_key,position)
    SELECT t,x.label,'system',x.key,x.pos FROM (VALUES('New request','request',1),('Draft quote','draft',2),
        ('Awaiting response','sent',3),('Won','won',4),('Lost','lost',5)) x(label,key,pos)
    ON CONFLICT(tenant_id,system_key) DO NOTHING;
END
$$;
CREATE FUNCTION pipeline_new_account() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN PERFORM pipeline_seed(NEW.id); RETURN NEW; END
$$;
CREATE TRIGGER seed_pipeline AFTER INSERT ON tenants FOR EACH ROW EXECUTE FUNCTION pipeline_new_account();

-- The actor must pass through the normal request, quote or job command before this read model advances.
-- Custom stages survive edits that do not advance the underlying workflow.
CREATE FUNCTION pipeline_project(t uuid, origin text, source_id uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE
    customer uuid; req uuid; quote uuid; seller uuid; caption text; phase text; amount bigint; iso_currency char(3);
    loss text; retired boolean:=false; target uuid; old pipeline_opportunities%ROWTYPE; new_id uuid; version integer;
    current_stage uuid; effective_stage uuid; when_created timestamptz; state text; new_outcome text; stage_event uuid;
BEGIN
    IF origin='request' THEN
        SELECT r.id,r.client_id,r.summary,r.status,r.created_at,a.currency INTO req,customer,caption,state,when_created,iso_currency
        FROM requests r JOIN tenants a ON a.id=r.tenant_id WHERE r.tenant_id=t AND r.id=source_id;
        SELECT * INTO old FROM pipeline_opportunities WHERE tenant_id=t AND request_id=req FOR UPDATE;
        IF old.quote_id IS NOT NULL THEN RETURN; END IF;
        phase:=CASE WHEN state IN ('declined','archived') THEN 'lost' ELSE 'request' END;
        IF EXISTS(SELECT FROM jobs j WHERE j.tenant_id=t AND j.request_id=req) THEN phase:='won'; END IF;
        IF phase='lost' THEN loss:=CASE WHEN old.workflow_stage='lost' THEN COALESCE(old.loss_reason,state) ELSE state END; END IF;
    ELSIF origin='quote' THEN
        SELECT q.id,q.request_id,q.client_id,q.salesperson_id,q.quote_number,q.status,q.loss_reason,q.currency,
          COALESCE(r.created_at,q.created_at,q.issued_at,statement_timestamp()),q.reverted_at IS NOT NULL INTO quote,req,customer,seller,caption,state,loss,iso_currency,when_created,retired
        FROM quotes q LEFT JOIN requests r ON(r.tenant_id,r.id)=(q.tenant_id,q.request_id)
        WHERE q.tenant_id=t AND q.id=source_id;
        SELECT * INTO old FROM pipeline_opportunities WHERE tenant_id=t AND quote_id=quote FOR UPDATE;
        IF old.id IS NULL AND req IS NOT NULL THEN
            SELECT * INTO old FROM pipeline_opportunities WHERE tenant_id=t AND request_id=req FOR UPDATE;
            IF old.quote_id IS NOT NULL THEN old:=NULL;req:=NULL;END IF;
        ELSIF old.id IS NOT NULL THEN req:=old.request_id;
        END IF;
        phase:=CASE WHEN state='archived' THEN 'lost' WHEN state IN ('approved','converted') THEN 'won'
            WHEN state IN ('awaiting_response','changes_requested') THEN 'sent' ELSE 'draft' END;
        SELECT COALESCE(CASE WHEN phase='won' THEN a.total_minor END, r.grand_total_minor)
        INTO amount FROM quote_revisions r LEFT JOIN quote_acceptances a
        ON(a.tenant_id,a.quote_id,a.revision)=(r.tenant_id,r.quote_id,r.revision)
        WHERE r.tenant_id=t AND r.quote_id=quote ORDER BY r.revision DESC LIMIT 1;
        IF state='draft' OR amount IS NULL THEN
            SELECT COALESCE(sum(net+round(net*tax_bps/10000)),0)::bigint INTO amount
            FROM (SELECT gross-round(gross*(100000000-(10000-discount_bps)::numeric*(10000-global_discount_bps))/100000000) AS net,tax_bps
              FROM (SELECT round(l.quantity*l.unit_price_minor) AS gross,l.discount_bps,l.tax_bps,q.global_discount_bps
                FROM quote_lines l JOIN quotes q ON(q.tenant_id,q.id)=(l.tenant_id,l.quote_id)
                WHERE l.tenant_id=t AND l.quote_id=quote AND (NOT l.is_optional OR l.is_selected)) line) selected;
        END IF;
    ELSE RAISE EXCEPTION 'Unknown pipeline source'; END IF;
    IF customer IS NULL THEN RETURN; END IF;
    new_outcome:=CASE WHEN phase IN ('won','lost') THEN phase END;
    SELECT id INTO STRICT target FROM pipeline_stages WHERE tenant_id=t AND system_key=phase;
    IF old.id IS NULL THEN
      INSERT INTO pipeline_opportunities(tenant_id,client_id,request_id,quote_id,stage_id,salesperson_id,title,
          value_minor,currency,outcome,loss_reason,closed_at,workflow_stage,hidden,created_at)
      VALUES(t,customer,req,quote,target,seller,caption,amount,iso_currency,new_outcome,loss,
          CASE WHEN new_outcome IS NOT NULL THEN COALESCE(when_created,statement_timestamp()) END,phase,retired,COALESCE(when_created,statement_timestamp()))
      RETURNING id,revision INTO new_id,version;
      effective_stage:=target;
    ELSE
      effective_stage:=CASE WHEN old.workflow_stage=phase THEN old.stage_id ELSE target END;
      IF (old.client_id,old.request_id,old.quote_id,old.title,old.value_minor,old.currency,old.workflow_stage,old.hidden,
          old.salesperson_id,old.loss_reason) IS NOT DISTINCT FROM (customer,req,quote,caption,amount,iso_currency,phase,retired,
          CASE WHEN origin='quote' AND NOT old.owner_overridden THEN seller ELSE old.salesperson_id END,loss) THEN RETURN;END IF;
      UPDATE pipeline_opportunities SET client_id=customer,request_id=req,quote_id=quote,stage_id=effective_stage,
          salesperson_id=CASE WHEN origin='quote' AND NOT old.owner_overridden THEN seller ELSE old.salesperson_id END,title=caption,
          value_minor=amount,currency=iso_currency,outcome=new_outcome,loss_reason=loss,hidden=retired,
          closed_at=CASE WHEN new_outcome IS NULL THEN NULL WHEN old.outcome=new_outcome THEN old.closed_at ELSE statement_timestamp() END,
          last_activity_at=statement_timestamp(),workflow_stage=phase,revision=revision+1
      WHERE tenant_id=t AND id=old.id RETURNING id,revision INTO new_id,version;
    END IF;
    IF old.stage_id IS DISTINCT FROM effective_stage THEN
      INSERT INTO pipeline_stage_events(tenant_id,opportunity_id,from_stage_id,to_stage_id,source,event_key)
      VALUES(t,new_id,old.stage_id,effective_stage,'workflow',new_id::text||':'||version) RETURNING id INTO stage_event;
      INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
      VALUES(t,'pipeline.stage.changed','opportunity',new_id,version,jsonb_build_object('opportunityId',new_id,
        'stageId',effective_stage,'systemKey',phase,'eventId',stage_event),stage_event);
    END IF;
END
$$;
CREATE FUNCTION pipeline_project_source() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
    IF TG_TABLE_NAME='requests' THEN PERFORM pipeline_project(NEW.tenant_id,'request',NEW.id);
    ELSIF TG_TABLE_NAME='quotes' THEN PERFORM pipeline_project(NEW.tenant_id,'quote',NEW.id);
    ELSIF TG_TABLE_NAME='jobs' THEN
      IF NEW.request_id IS NOT NULL THEN PERFORM pipeline_project(NEW.tenant_id,'request',NEW.request_id); END IF;
    ELSIF TG_TABLE_NAME IN('quote_lines','quote_revisions') THEN
      IF TG_OP='DELETE' THEN PERFORM pipeline_project(OLD.tenant_id,'quote',OLD.quote_id);
      ELSE PERFORM pipeline_project(NEW.tenant_id,'quote',NEW.quote_id);END IF;
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER project_pipeline_request AFTER INSERT OR UPDATE OF client_id,summary,status ON requests FOR EACH ROW EXECUTE FUNCTION pipeline_project_source();
CREATE TRIGGER project_pipeline_quote AFTER INSERT OR UPDATE OF status,request_id,client_id,salesperson_id,quote_number,reverted_at,loss_reason,global_discount_bps ON quotes FOR EACH ROW EXECUTE FUNCTION pipeline_project_source();
CREATE TRIGGER project_pipeline_quote_amount AFTER INSERT OR UPDATE OR DELETE ON quote_lines FOR EACH ROW EXECUTE FUNCTION pipeline_project_source();
CREATE TRIGGER project_pipeline_issued_total AFTER INSERT ON quote_revisions FOR EACH ROW EXECUTE FUNCTION pipeline_project_source();
CREATE TRIGGER project_pipeline_direct_job AFTER INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION pipeline_project_source();
REVOKE ALL ON FUNCTION pipeline_seed(uuid),pipeline_new_account(),pipeline_project(uuid,text,uuid),pipeline_project_source() FROM PUBLIC;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT id FROM tenants ORDER BY id LOOP PERFORM pipeline_seed(r.id);END LOOP;
  FOR r IN SELECT tenant_id,id FROM requests ORDER BY tenant_id,created_at,id LOOP PERFORM pipeline_project(r.tenant_id,'request',r.id);END LOOP;
  FOR r IN SELECT tenant_id,id FROM quotes ORDER BY tenant_id,issued_at NULLS FIRST,id LOOP PERFORM pipeline_project(r.tenant_id,'quote',r.id);END LOOP;
END
$$;
