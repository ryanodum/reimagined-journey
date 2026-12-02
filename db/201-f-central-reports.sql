CREATE FUNCTION fsm.central_document_page(sid uuid,uid uuid,kind text,start_date date,end_date date,after_id uuid,page_size integer)
RETURNS SETOF jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE t uuid:=fsm.central_unit_source(sid,uid); tz text; lo timestamptz; hi timestamptz;
BEGIN
 IF t IS NULL OR start_date>=end_date OR page_size IS NULL OR page_size NOT BETWEEN 1 AND 501 THEN RETURN; END IF;
 SELECT timezone INTO tz FROM public.tenants WHERE id=t;
 lo:=start_date::timestamp AT TIME ZONE tz; hi:=end_date::timestamp AT TIME ZONE tz;
 IF kind='quotes' THEN
   RETURN QUERY SELECT jsonb_build_object('id',q.id,'number',q.quote_number,'client',c.display_name,'status',q.status,'currency',q.currency,'valueMinor',coalesce(p.value_minor,0)::text,
     'created',to_char(q.created_at AT TIME ZONE tz,'YYYY-MM-DD'),'issued',to_char(q.issued_at AT TIME ZONE tz,'YYYY-MM-DD'),'approved',to_char(q.approved_at AT TIME ZONE tz,'YYYY-MM-DD'),'assigned',m.display_name)
   FROM public.quotes q JOIN public.clients c ON(c.tenant_id,c.id)=(q.tenant_id,q.client_id) LEFT JOIN public.members m ON(m.tenant_id,m.id)=(q.tenant_id,q.salesperson_id)
   LEFT JOIN public.pipeline_opportunities p ON(p.tenant_id,p.quote_id)=(q.tenant_id,q.id) WHERE q.tenant_id=t AND q.reverted_at IS NULL AND q.created_at>=lo AND q.created_at<hi AND (after_id IS NULL OR q.id>after_id) ORDER BY q.id LIMIT page_size;
 ELSIF kind='invoices' THEN
   RETURN QUERY SELECT jsonb_build_object('id',i.id,'number',i.number,'client',c.display_name,'status',i.state,'issued',i.issued_on,'due',i.due_on,'assigned',m.display_name,
   'currency',i.currency,'subtotalMinor',i.subtotal_minor::text,'discountMinor',i.discount_minor::text,'taxMinor',i.tax_minor::text,'totalMinor',i.total_minor::text,'balanceMinor',(CASE WHEN i.state IN('void','written_off','reverted') THEN 0 ELSE public.invoice_unallocated(t,i.id) END)::text)
   FROM public.invoices i JOIN public.clients c ON(c.tenant_id,c.id)=(i.tenant_id,i.client_id)
   LEFT JOIN public.members m ON(m.tenant_id,m.id)=(i.tenant_id,i.created_by) WHERE i.tenant_id=t AND i.issued_on>=start_date AND i.issued_on<end_date AND i.state<>'reverted' AND (after_id IS NULL OR i.id>after_id) ORDER BY i.id LIMIT page_size;

 END IF;
END $$;
REVOKE ALL ON FUNCTION fsm.central_document_page(uuid,uuid,text,date,date,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.central_document_page(uuid,uuid,text,date,date,uuid,integer) TO fsm_app_runtime;

CREATE FUNCTION fsm.central_royalty_invoice(sid uuid, uid uuid, logical_key text)
RETURNS TABLE(id uuid,number text, issued_on date, currency text, total_minor bigint, state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH parts AS (SELECT string_to_array(regexp_replace(logical_key,'^paid-edge/',''),'/') keys, fsm.central_unit_source(sid,uid) t),
 candidates AS (
   SELECT keys[2]::uuid AS doc,t FROM parts WHERE keys[1] IN ('issued','paid')
   UNION ALL SELECT a.invoice_id,p.t FROM parts p JOIN public.payment_allocations a ON a.tenant_id=p.t
     AND a.id=(CASE WHEN keys[1]='payment' THEN keys[2] WHEN keys[1]='refund' THEN keys[3] END)::uuid
   UNION ALL SELECT a.invoice_id,p.t FROM parts p JOIN public.credit_applications a ON a.tenant_id=p.t
     AND ((keys[1]='credit' AND a.id=keys[2]::uuid) OR (keys[1]='release' AND a.release_entry_id=keys[2]::uuid))
   UNION ALL SELECT i.id,p.t FROM parts p JOIN public.journal_entries j ON keys[1]='void' AND j.tenant_id=p.t AND j.id=keys[2]::uuid
      JOIN public.invoices i ON(i.tenant_id,i.issue_entry_id)=(j.tenant_id,j.reversal_of)
 )
 SELECT i.id,i.number::text,i.issued_on,i.currency::text,i.total_minor,i.state FROM candidates c
 JOIN public.invoices i ON(i.tenant_id,i.id)=(c.t,c.doc) LIMIT 1;
$$;
REVOKE ALL ON FUNCTION fsm.central_royalty_invoice(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.central_royalty_invoice(uuid,uuid,text) TO fsm_app_runtime;
CREATE TABLE central_csv_exports (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL, requester uuid NOT NULL, kind text NOT NULL,
 starts_on date NOT NULL, ends_on date NOT NULL, units uuid[] NOT NULL, filename text NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days', PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,requester) REFERENCES members(tenant_id,id));
CREATE TABLE central_csv_parts (
 tenant_id uuid NOT NULL, id uuid NOT NULL, part integer NOT NULL, content bytea NOT NULL,
 PRIMARY KEY(tenant_id,id,part), FOREIGN KEY(tenant_id,id) REFERENCES central_csv_exports(tenant_id,id) ON DELETE CASCADE);
DO $$ DECLARE rel text; BEGIN FOREACH rel IN ARRAY ARRAY['central_csv_exports','central_csv_parts'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id())',rel);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',rel);
 EXECUTE format('GRANT SELECT,INSERT ON %I TO fsm_app_runtime',rel);
END LOOP; END $$;
ALTER TABLE fsm_hub_mail.central_report_mailbox ADD COLUMN download_url text;

-- Calculate full-period totals directly over document amounts. No intermediate
-- detail JSON or sorted detail tuplestore is needed to display a single page.
CREATE FUNCTION fsm.central_document_totals(sid uuid, uid uuid, kind text, starts date, ends date)
RETURNS SETOF jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE t uuid := fsm.central_unit_source(sid,uid); tz text;
BEGIN
 IF t IS NULL OR starts>=ends THEN RETURN; END IF;
 IF kind='quotes' THEN
  SELECT timezone INTO tz FROM public.tenants WHERE id=t;
  RETURN QUERY SELECT jsonb_build_object(
   'currency',q.currency,'count',count(*),'converted',count(*) FILTER (WHERE q.status='converted'),
   'conversionRateBps',round(10000.0*count(*) FILTER (WHERE q.status='converted')/count(*))::int,
   'valueMinor',sum(coalesce(o.value_minor,0))::text)
  FROM public.quotes q LEFT JOIN public.pipeline_opportunities o ON (o.tenant_id,o.quote_id)=(q.tenant_id,q.id)
  WHERE q.tenant_id=t AND q.reverted_at IS NULL
    AND q.created_at>=starts::timestamp AT TIME ZONE tz AND q.created_at<ends::timestamp AT TIME ZONE tz
  GROUP BY q.currency ORDER BY q.currency;
 ELSIF kind='invoices' THEN
  RETURN QUERY SELECT jsonb_build_object(
   'currency',i.currency,'count',count(*),'subtotalMinor',sum(i.subtotal_minor)::text,
   'discountMinor',sum(i.discount_minor)::text,'taxMinor',sum(i.tax_minor)::text,'totalMinor',sum(i.total_minor)::text,
   'balanceMinor',sum(CASE WHEN i.state IN('void','written_off','reverted') THEN 0
                   ELSE public.invoice_unallocated(t,i.id) END)::text)
  FROM public.invoices i WHERE i.tenant_id=t AND i.state<>'reverted' AND i.issued_on>=starts AND i.issued_on<ends
  GROUP BY i.currency ORDER BY i.currency;
 END IF;
END $$;
REVOKE ALL ON FUNCTION fsm.central_document_totals(uuid,uuid,text,date,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.central_document_totals(uuid,uuid,text,date,date) TO fsm_app_runtime;

CREATE INDEX central_csv_expiration ON central_csv_exports(tenant_id,expires_at,id);
CREATE FUNCTION fsm.prune_central_csv_exports() RETURNS int
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH expired AS MATERIALIZED (
  SELECT tenant_id,id FROM public.central_csv_exports
  WHERE tenant_id=fsm.tenant_id() AND expires_at<=statement_timestamp()
  ORDER BY expires_at,id LIMIT 32 FOR UPDATE SKIP LOCKED
 ), removed AS (
  DELETE FROM public.central_csv_exports e USING expired x
  WHERE (e.tenant_id,e.id)=(x.tenant_id,x.id) RETURNING e.id
 ) SELECT count(*)::int FROM removed;
$$;
REVOKE ALL ON FUNCTION fsm.prune_central_csv_exports() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.prune_central_csv_exports() TO fsm_worker_runtime;
