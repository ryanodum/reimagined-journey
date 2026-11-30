-- Keep document choices at the precision of the individual jurisdictions.
ALTER TABLE document_tax_overrides ALTER COLUMN tax_profile_id DROP NOT NULL;
ALTER TABLE document_tax_overrides ADD COLUMN explicit_choice boolean NOT NULL DEFAULT true;
ALTER TABLE quote_lines ADD COLUMN uses_document_tax boolean NOT NULL DEFAULT false;
ALTER TABLE quote_lines ALTER COLUMN uses_document_tax DROP DEFAULT;
CREATE FUNCTION fsm.infer_quote_line_tax() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.uses_document_tax:=coalesce(NEW.uses_document_tax,coalesce(NEW.tax_bps,0)=0);
  RETURN NEW;
END $$;
CREATE TRIGGER quote_line_tax_source BEFORE INSERT ON quote_lines FOR EACH ROW EXECUTE FUNCTION fsm.infer_quote_line_tax();

CREATE FUNCTION fsm.tax_rates_on(account_id uuid, profile_id uuid, as_of date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',r.id,'name',r.name,'rate',r.rate::text) ORDER BY r.id),'[]')
  FROM tax_components c JOIN tax_rates r ON(r.tenant_id,r.id)=(c.tenant_id,c.tax_rate_id)
  WHERE c.tenant_id=account_id AND c.tax_profile_id=profile_id AND r.effective_on<=as_of AND (r.retired_on IS NULL OR r.retired_on>as_of)
$$;

CREATE FUNCTION fsm.capture_initial_taxes() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
DECLARE choice uuid; rates jsonb; ordering text; local_day date;
BEGIN
  IF TG_TABLE_NAME='jobs' THEN
    SELECT tax_profile_id,effective_rates,discount_order INTO choice,rates,ordering
    FROM document_tax_overrides WHERE tenant_id=NEW.tenant_id AND quote_id=NEW.quote_id;
  END IF;
  IF rates IS NULL THEN
    SELECT id,discount_order INTO choice,ordering FROM tax_profiles
    WHERE tenant_id=NEW.tenant_id AND retired_at IS NULL AND (is_default OR id=(
      SELECT tax_profile_id FROM property_tax_settings WHERE tenant_id=NEW.tenant_id AND property_id=NEW.property_id))
    ORDER BY is_default ASC LIMIT 1;
    SELECT (NEW.created_at AT TIME ZONE timezone)::date INTO local_day FROM tenants WHERE id=NEW.tenant_id;
    rates:=fsm.tax_rates_on(NEW.tenant_id,choice,local_day);
  END IF;
  INSERT INTO document_tax_overrides(tenant_id,quote_id,job_id,tax_profile_id,effective_rates,discount_order,explicit_choice)
  VALUES(NEW.tenant_id,CASE WHEN TG_TABLE_NAME='quotes' THEN NEW.id END,
    CASE WHEN TG_TABLE_NAME='jobs' THEN NEW.id END,choice,rates,coalesce(ordering,'exempt_first'),false);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.capture_initial_taxes() FROM PUBLIC;
CREATE TRIGGER quote_tax_snapshot AFTER INSERT ON quotes FOR EACH ROW EXECUTE FUNCTION fsm.capture_initial_taxes();
CREATE TRIGGER job_tax_snapshot AFTER INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION fsm.capture_initial_taxes();

-- Existing documents retain their last known property/account choice at installation.
WITH historical AS (
 SELECT tenant_id,property_id,id AS quote_id,NULL::uuid AS job_id,created_at FROM quotes
 UNION ALL SELECT tenant_id,property_id,NULL,id,created_at FROM jobs
)
INSERT INTO document_tax_overrides(tenant_id,quote_id,job_id,tax_profile_id,effective_rates,discount_order,explicit_choice)
SELECT h.tenant_id,h.quote_id,h.job_id,p.id,fsm.tax_rates_on(h.tenant_id,p.id,(h.created_at AT TIME ZONE t.timezone)::date),
 coalesce(p.discount_order,'exempt_first'),false
FROM historical h JOIN tenants t ON t.id=h.tenant_id
LEFT JOIN property_tax_settings s ON(s.tenant_id,s.property_id)=(h.tenant_id,h.property_id)
LEFT JOIN LATERAL(SELECT id,discount_order FROM tax_profiles WHERE tenant_id=h.tenant_id
 AND retired_at IS NULL AND (id=s.tax_profile_id OR is_default) ORDER BY is_default LIMIT 1) p ON true
ON CONFLICT DO NOTHING;

GRANT SELECT, INSERT ON tax_profiles,tax_rates,tax_components TO fsm_app_runtime;
GRANT UPDATE(is_default) ON tax_profiles TO fsm_app_runtime;
GRANT SELECT, INSERT, UPDATE(tax_profile_id), DELETE ON property_tax_settings TO fsm_app_runtime;
GRANT SELECT,UPDATE(tax_profile_id,effective_rates,discount_order,explicit_choice) ON document_tax_overrides TO fsm_app_runtime;
GRANT SELECT ON document_tax_overrides,tax_profiles,tax_components,tax_rates TO fsm_worker_runtime;

-- The existing freeze_issued_detail trigger rejects all changes after posting.
GRANT UPDATE(net_minor) ON invoice_lines TO fsm_app_runtime;
GRANT UPDATE(tax_fingerprint) ON invoice_sources TO fsm_app_runtime;
GRANT DELETE ON invoice_tax_lines,invoice_discounts TO fsm_app_runtime;

-- Project draft pipeline values with the same per-jurisdiction rounding as proposals.
CREATE OR REPLACE FUNCTION pipeline_project(t uuid, origin text, source_id uuid) RETURNS void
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
            SELECT coalesce(sum(net + CASE WHEN uses_document_tax THEN
                coalesce((SELECT sum(round(net*(part->>'rate')::numeric))
                  FROM document_tax_overrides d CROSS JOIN LATERAL jsonb_array_elements(d.effective_rates) part
                  WHERE d.tenant_id=t AND d.quote_id=quote),0)
                ELSE round(net*tax_bps/10000) END),0)::bigint INTO amount
            FROM (SELECT gross-round(gross*(100000000-(10000-discount_bps)::numeric*(10000-global_discount_bps))/100000000) AS net,
                tax_bps,uses_document_tax
              FROM (SELECT round(l.quantity*l.unit_price_minor) AS gross,l.discount_bps,l.tax_bps,l.uses_document_tax,q.global_discount_bps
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

ALTER TABLE invoice_lines ADD COLUMN fixed_tax_bps integer CHECK (fixed_tax_bps BETWEEN 0 AND 10000);
UPDATE invoice_lines l SET fixed_tax_bps=round(x.rate_snapshot*10000)::int FROM invoice_tax_lines x
 JOIN invoices i ON(i.tenant_id,i.id)=(x.tenant_id,x.invoice_id)
 WHERE (l.tenant_id,l.id)=(x.tenant_id,x.invoice_line_id) AND x.rate_id IS NULL AND x.label LIKE 'Line tax %'
 AND i.state='draft' AND i.issue_entry_id IS NULL;

CREATE FUNCTION fsm.project_quote_tax_change() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM public.pipeline_project(NEW.tenant_id,'quote',NEW.quote_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.project_quote_tax_change() FROM PUBLIC;
CREATE TRIGGER project_new_quote_tax AFTER UPDATE OF effective_rates ON document_tax_overrides
FOR EACH ROW WHEN(NEW.quote_id IS NOT NULL AND NEW.effective_rates IS DISTINCT FROM OLD.effective_rates)
EXECUTE FUNCTION fsm.project_quote_tax_change();
