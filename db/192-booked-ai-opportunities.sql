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


-- Reconcile existing primary cards without changing source documents or their acceptance evidence.
DO $$
DECLARE rec record;
BEGIN
    FOR rec IN
        SELECT o.tenant_id,o.request_id,j.created_at
        FROM pipeline_opportunities o
        JOIN ai_draft_proposals p ON (p.tenant_id,p.request_id,p.quote_id)=(o.tenant_id,o.request_id,o.quote_id)
        JOIN jobs j ON (j.tenant_id,j.request_id)=(o.tenant_id,o.request_id)
        WHERE j.quote_id IS NULL
    LOOP
        PERFORM pipeline_project(rec.tenant_id,'request',rec.request_id);
        UPDATE pipeline_opportunities SET closed_at=rec.created_at
        WHERE tenant_id=rec.tenant_id AND request_id=rec.request_id AND workflow_stage='won';
    END LOOP;
END
$$;
