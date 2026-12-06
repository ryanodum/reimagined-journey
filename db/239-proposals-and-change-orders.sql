CREATE TABLE quote_options (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL, position smallint NOT NULL CHECK(position BETWEEN 1 AND 10),
    name text NOT NULL, summary text, is_recommended boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,quote_id,id),
    UNIQUE(tenant_id,quote_id,position) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(tenant_id,quote_id) REFERENCES quotes(tenant_id,id)
);
ALTER TABLE quote_options ENABLE ROW LEVEL SECURITY;
ALTER TABLE quote_options FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON quote_options AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON quote_options USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON quote_options TO fsm_app_runtime;
GRANT SELECT ON quote_options TO fsm_worker_runtime;
ALTER TABLE quote_lines ADD COLUMN option_id uuid,
    ADD FOREIGN KEY(tenant_id,quote_id,option_id) REFERENCES quote_options(tenant_id,quote_id,id),
    DROP CONSTRAINT quote_lines_check,
    ADD CHECK (CASE WHEN option_id IS NOT NULL THEN NOT is_optional AND NOT is_preselected
                    ELSE is_optional OR (is_selected AND NOT is_preselected) END);
GRANT UPDATE(option_id) ON quote_lines TO fsm_app_runtime;
ALTER TABLE quote_acceptances ADD COLUMN selected_option_id uuid,
    ADD FOREIGN KEY(tenant_id,quote_id,selected_option_id) REFERENCES quote_options(tenant_id,quote_id,id);

CREATE TABLE job_change_orders (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL, change_order_number text NOT NULL, version integer NOT NULL CHECK(version>=1),
    title text NOT NULL, scope_summary text NOT NULL,
    status text NOT NULL CHECK(status IN ('draft','sent','approved','declined','void')), currency char(3) NOT NULL,
    subtotal_delta_minor bigint NOT NULL DEFAULT 0, tax_delta_minor bigint NOT NULL DEFAULT 0,
    total_delta_minor bigint NOT NULL DEFAULT 0, revision_digest bytea, sent_at timestamptz,
    approved_at timestamptz, approved_by_name text, approval_channel text CHECK(approval_channel IN ('portal','on_site','staff_manual')),
    signature_data text, declined_at timestamptz, decline_reason text, created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,job_id,version), UNIQUE(tenant_id,change_order_number),
    FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id), FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id)
);
ALTER TABLE job_change_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_change_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON job_change_orders AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON job_change_orders USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON job_change_orders TO fsm_app_runtime;
CREATE TABLE job_change_order_lines (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(), change_order_id uuid NOT NULL,
    position smallint NOT NULL CHECK(position>=1), action text NOT NULL CHECK(action IN ('add','modify','remove')),
    target_job_line_id uuid, original_job_line_id uuid, catalog_item_id uuid, description text NOT NULL,
    quantity numeric NOT NULL CHECK(quantity>0), unit_price_minor bigint NOT NULL CHECK(unit_price_minor>=0),
    unit_cost_minor bigint NOT NULL DEFAULT 0 CHECK(unit_cost_minor>=0), tax_code text NOT NULL DEFAULT 'taxable' CHECK(tax_code IN ('taxable','exempt')),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,change_order_id,position), UNIQUE(tenant_id,change_order_id,target_job_line_id),
    FOREIGN KEY(tenant_id,change_order_id) REFERENCES job_change_orders(tenant_id,id) ON DELETE CASCADE,
    FOREIGN KEY(tenant_id,target_job_line_id) REFERENCES job_lines(tenant_id,id) ON DELETE SET NULL (target_job_line_id),
    FOREIGN KEY(tenant_id,catalog_item_id) REFERENCES catalog_items(tenant_id,id)
);
ALTER TABLE job_change_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_change_order_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON job_change_order_lines AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON job_change_order_lines USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON job_change_order_lines TO fsm_app_runtime;
ALTER TABLE job_lines ADD COLUMN catalog_item_id uuid,
    ADD FOREIGN KEY(tenant_id,catalog_item_id) REFERENCES catalog_items(tenant_id,id);
GRANT SELECT(catalog_item_id) ON job_lines TO fsm_worker_runtime;
GRANT UPDATE(catalog_item_id,tax_code,quote_line_tax_bps) ON job_lines TO fsm_app_runtime;

-- Draft opportunity values use the displayed tier and its selected add-ons.
CREATE OR REPLACE FUNCTION pipeline_project(t uuid, origin text, source_id uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE
    customer uuid; req uuid; quote uuid; seller uuid; caption text; phase text; amount bigint; iso_currency char(3);
    loss text; retired boolean:=false; target uuid; old pipeline_opportunities%ROWTYPE; new_id uuid; version integer;
    current_stage uuid; effective_stage uuid; when_created timestamptz; state text; new_outcome text; stage_event uuid;
BEGIN
    -- A directly booked request owns its opportunity. Its unsent estimate remains a real quote,
    -- so subsequent line edits or an explicit delivery must still project the booked request.
    IF origin='quote' THEN
        SELECT p.request_id INTO req FROM ai_draft_proposals p JOIN jobs j
            ON (j.tenant_id,j.request_id)=(p.tenant_id,p.request_id)
            WHERE p.tenant_id=t AND p.quote_id=source_id AND j.quote_id IS NULL;
        IF FOUND THEN origin:='request'; source_id:=req; END IF;
    END IF;
    IF origin='request' THEN
        SELECT r.id,r.client_id,r.summary,r.status,r.created_at,a.currency INTO req,customer,caption,state,when_created,iso_currency
        FROM requests r JOIN tenants a ON a.id=r.tenant_id WHERE r.tenant_id=t AND r.id=source_id;
        SELECT * INTO old FROM pipeline_opportunities WHERE tenant_id=t AND request_id=req FOR UPDATE;
        IF old.quote_id IS NOT NULL AND NOT EXISTS (
            SELECT FROM ai_draft_proposals p JOIN jobs j ON (j.tenant_id,j.request_id)=(p.tenant_id,p.request_id)
            WHERE p.tenant_id=t AND p.quote_id=old.quote_id AND p.request_id=req AND j.quote_id IS NULL
        ) THEN RETURN; END IF;
        phase:=CASE WHEN state IN ('declined','archived') THEN 'lost' ELSE 'request' END;
        -- The sale is the customer's booked selection. Later catalog and job edits cannot
        -- change that agreement. Legacy direct jobs without a selection use their priced lines.
        SELECT j.currency,coalesce(
            (SELECT sum(rs.quantity::numeric*rs.unit_price_minor) FROM requested_services rs
              WHERE rs.tenant_id=t AND rs.request_id=req AND rs.currency=j.currency),
            (SELECT sum(round(l.quantity*l.unit_price_minor)) FROM job_lines l
              WHERE l.tenant_id=t AND l.job_id=j.id),0)::bigint
        INTO iso_currency,amount FROM jobs j WHERE j.tenant_id=t AND j.request_id=req;
        IF FOUND THEN phase:='won';
        ELSE SELECT currency INTO iso_currency FROM tenants WHERE id=t; END IF;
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
                WHERE l.tenant_id=t AND l.quote_id=quote AND l.is_selected) line) selected;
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
