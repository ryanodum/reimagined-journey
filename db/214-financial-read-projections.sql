-- Staff supplies authorized invoice IDs. Central supplies the verified unit's
-- tenant and a half-open issue-date window, optionally limited to one ID page.
-- Keep each settlement source at one row per invoice before combining amounts.
CREATE FUNCTION fsm.invoice_balance_projection(
    t uuid, starts date, ends date, after_id uuid, page_size integer, invoice_ids uuid[] DEFAULT NULL
) RETURNS TABLE(invoice_id uuid, outstanding_minor numeric)
LANGUAGE sql STABLE SECURITY INVOKER
BEGIN ATOMIC
    WITH scope AS MATERIALIZED (
        SELECT i.id, i.state, i.total_minor
        FROM public.invoices AS i
        WHERE invoice_ids IS NOT NULL AND i.tenant_id = t AND i.id = ANY(invoice_ids)
        UNION ALL
        (SELECT i.id, i.state, i.total_minor
         FROM public.invoices AS i
         WHERE invoice_ids IS NULL AND i.tenant_id = t AND i.state <> 'reverted'
           AND i.issued_on >= starts AND i.issued_on < ends
           AND (after_id IS NULL OR i.id > after_id)
         ORDER BY CASE WHEN page_size IS NOT NULL THEN i.id END
         LIMIT page_size)
    ), cash AS (
        SELECT a.invoice_id, sum(a.amount_minor) AS amount
        FROM public.payment_allocations AS a JOIN scope AS s ON s.id = a.invoice_id
        WHERE a.tenant_id = t GROUP BY a.invoice_id
    ), credits AS (
        SELECT a.invoice_id, sum(a.amount_minor) AS amount
        FROM public.credit_applications AS a JOIN scope AS s ON s.id = a.invoice_id
        WHERE a.tenant_id = t AND a.release_entry_id IS NULL GROUP BY a.invoice_id
    ), refunds AS (
        SELECT a.invoice_id, sum(r.principal_minor) AS amount
        FROM public.refunds AS r
        JOIN public.payment_allocations AS a ON (a.tenant_id,a.id) = (r.tenant_id,r.allocation_id)
        JOIN scope AS s ON s.id = a.invoice_id
        WHERE r.tenant_id = t AND r.state = 'settled' GROUP BY a.invoice_id
    ), rewards AS (
        SELECT r.invoice_id, sum(r.amount_minor) AS amount
        FROM public.referral_redemptions AS r JOIN scope AS s ON s.id = r.invoice_id
        WHERE r.tenant_id = t AND r.journal_id IS NOT NULL AND r.removed_at IS NULL GROUP BY r.invoice_id
    )
    SELECT s.id, CASE WHEN s.state IN ('void','written_off','reverted') THEN 0::numeric
           ELSE s.total_minor - coalesce(cash.amount,0) - coalesce(credits.amount,0)
                + coalesce(refunds.amount,0) - coalesce(rewards.amount,0) END
    FROM scope AS s
    LEFT JOIN cash ON cash.invoice_id = s.id
    LEFT JOIN credits ON credits.invoice_id = s.id
    LEFT JOIN refunds ON refunds.invoice_id = s.id
    LEFT JOIN rewards ON rewards.invoice_id = s.id;
END;
REVOKE ALL ON FUNCTION fsm.invoice_balance_projection(uuid,date,date,uuid,integer,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.invoice_balance_projection(uuid,date,date,uuid,integer,uuid[]) TO fsm_app_runtime;

CREATE OR REPLACE FUNCTION fsm.central_report_rows(sid uuid,uid uuid,kind text,start_date date,end_date date) RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE t uuid:=fsm.central_unit_source(sid,uid); tz text; cur text; lo timestamptz; hi timestamptz;
BEGIN
 IF t IS NULL OR start_date>=end_date THEN RETURN; END IF;
 SELECT timezone,currency INTO tz,cur FROM public.tenants WHERE id=t;
 lo:=start_date::timestamp AT TIME ZONE tz; hi:=end_date::timestamp AT TIME ZONE tz;
 IF kind IN ('reviews','campaigns') AND NOT fsm.central_marketing_entitled(sid,uid) THEN RETURN; END IF;
 IF kind='performance' THEN
   RETURN QUERY WITH issue AS (
     SELECT currency,business_date,pretax_minor FROM fsm.central_financial_basis(sid,uid)
     WHERE basis='issued_invoices' AND business_date>=start_date AND business_date<end_date),
   closed AS (
     SELECT j.id,j.currency,(max(e.recorded_at) AT TIME ZONE tz)::date dt,
       coalesce((SELECT sum(round(l.quantity*l.unit_price_minor)) FROM public.job_lines l WHERE l.tenant_id=t AND l.job_id=j.id),0) value
     FROM public.jobs j JOIN public.outbox_events e ON(e.tenant_id,e.aggregate_id)=(j.tenant_id,j.id) AND e.topic='job.closed'
     WHERE j.tenant_id=t AND e.recorded_at>=lo AND e.recorded_at<hi GROUP BY j.tenant_id,j.id),
   combined AS (SELECT date_trunc('month',business_date)::date dt,currency,pretax_minor issued,0::numeric job_value,0 jobs FROM issue
     UNION ALL SELECT date_trunc('month',dt)::date,currency,0,value,1 FROM closed)
   SELECT jsonb_build_object('month',dt,'currency',currency,'issuedMinor',sum(issued)::text,'closedJobs',sum(jobs),'jobValueMinor',sum(job_value)::text,'averageJobMinor',round(sum(job_value)/nullif(sum(jobs),0))::text) FROM combined GROUP BY dt,currency ORDER BY dt,currency;
 ELSIF kind='funnel' THEN
   RETURN QUERY SELECT jsonb_build_object('leads',(SELECT count(*) FROM public.clients c WHERE c.tenant_id=t AND c.merged_into IS NULL AND c.created_at>=lo AND c.created_at<hi),
   'quoted',(SELECT count(DISTINCT q.client_id) FROM public.quotes q WHERE q.tenant_id=t AND q.reverted_at IS NULL AND q.issued_at>=lo AND q.issued_at<hi),
   'booked',(SELECT count(DISTINCT j.client_id) FROM public.jobs j WHERE j.tenant_id=t AND j.created_at>=lo AND j.created_at<hi));
 ELSIF kind IN ('sources','trends') THEN
   RETURN QUERY WITH attribution AS (
     SELECT c.id,c.created_at,coalesce(s.name,a.utm_source,'Unspecified') source FROM public.clients c
     LEFT JOIN LATERAL(SELECT lead_source_id,utm_source FROM public.client_attributions ca WHERE ca.tenant_id=t AND ca.client_id=c.id ORDER BY ca.captured_at,ca.id LIMIT 1)a ON true
     LEFT JOIN public.lead_sources s ON(s.tenant_id,s.id)=(c.tenant_id,coalesce(c.lead_source_id,a.lead_source_id))
     WHERE c.tenant_id=t AND c.merged_into IS NULL),
   first_bill AS (SELECT DISTINCT ON(i.client_id) i.client_id,i.issued_on,i.currency,i.subtotal_minor-i.discount_minor net
     FROM public.invoices i WHERE i.tenant_id=t AND i.issue_entry_id IS NOT NULL AND i.state NOT IN('void','reverted') ORDER BY i.client_id,i.issued_on,i.id),
   steps AS (
     SELECT source,(created_at AT TIME ZONE tz)::date dt,cur currency,1 leads,0 converted,0::numeric estimate,0::numeric revenue FROM attribution WHERE created_at>=lo AND created_at<hi
     UNION ALL SELECT source,(c.converted_at AT TIME ZONE tz)::date,cur,0,1,0,0 FROM attribution a JOIN public.clients c ON c.tenant_id=t AND c.id=a.id WHERE c.converted_at>=lo AND c.converted_at<hi
     UNION ALL SELECT source,b.issued_on,b.currency,0,0,0,b.net FROM attribution a JOIN first_bill b ON b.client_id=a.id WHERE b.issued_on>=start_date AND b.issued_on<end_date
     UNION ALL SELECT source,(q.created_at AT TIME ZONE tz)::date,q.currency,0,0,coalesce(p.value_minor,0),0 FROM attribution a
     JOIN public.quotes q ON q.tenant_id=t AND q.client_id=a.id LEFT JOIN public.pipeline_opportunities p ON p.tenant_id=t AND p.quote_id=q.id WHERE q.created_at>=lo AND q.created_at<hi AND q.reverted_at IS NULL)
   SELECT jsonb_build_object('source',source,'month',date_trunc('month',dt)::date,'currency',currency,'leads',sum(leads),'converted',sum(converted),'estimatedMinor',sum(estimate)::text,'revenueMinor',sum(revenue)::text) FROM steps GROUP BY source,date_trunc('month',dt),currency ORDER BY date_trunc('month',dt),source,currency;
 ELSIF kind='quotes' THEN
   RETURN QUERY SELECT jsonb_build_object('id',q.id,'number',q.quote_number,'client',c.display_name,'status',q.status,'currency',q.currency,'valueMinor',coalesce(p.value_minor,0)::text,
     'created',to_char(q.created_at AT TIME ZONE tz,'YYYY-MM-DD'),'issued',to_char(q.issued_at AT TIME ZONE tz,'YYYY-MM-DD'),'approved',to_char(q.approved_at AT TIME ZONE tz,'YYYY-MM-DD'),'assigned',m.display_name)
   FROM public.quotes q JOIN public.clients c ON(c.tenant_id,c.id)=(q.tenant_id,q.client_id) LEFT JOIN public.members m ON(m.tenant_id,m.id)=(q.tenant_id,q.salesperson_id)
   LEFT JOIN public.pipeline_opportunities p ON(p.tenant_id,p.quote_id)=(q.tenant_id,q.id) WHERE q.tenant_id=t AND q.reverted_at IS NULL AND q.created_at>=lo AND q.created_at<hi ORDER BY q.created_at DESC,q.id;
 ELSIF kind='invoices' THEN
   RETURN QUERY SELECT jsonb_build_object(
     'id',i.id,'number',i.number,'client',c.display_name,'status',i.state,'issued',i.issued_on,
     'due',i.due_on,'assigned',m.display_name,'currency',i.currency,'subtotalMinor',i.subtotal_minor::text,
     'discountMinor',i.discount_minor::text,'taxMinor',i.tax_minor::text,'totalMinor',i.total_minor::text,
     'balanceMinor',b.outstanding_minor::text)
   FROM fsm.invoice_balance_projection(t,start_date,end_date,NULL,NULL) AS b
   JOIN public.invoices i ON i.tenant_id=t AND i.id=b.invoice_id
   JOIN public.clients c ON (c.tenant_id,c.id)=(i.tenant_id,i.client_id)
   LEFT JOIN public.members m ON (m.tenant_id,m.id)=(i.tenant_id,i.created_by)
   ORDER BY i.issued_on DESC,i.id;
 ELSIF kind='reviews' THEN
   RETURN QUERY SELECT jsonb_build_object('reviews',count(*),'rating',round(avg(r.rating),2),'responses',count(r.replied_at),'responseRateBps',round(10000*count(r.replied_at)::numeric/nullif(count(*),0)),
      'averageResponseSeconds',round(avg(extract(epoch FROM(r.replied_at-r.reviewed_at))) FILTER(WHERE r.replied_at>=r.reviewed_at)))
    FROM public.google_reviews r WHERE r.tenant_id=t AND r.reviewed_at>=lo AND r.reviewed_at<hi;
 ELSIF kind='campaigns' THEN
   RETURN QUERY WITH audience AS (
     SELECT d.id campaign_id,d.name,r.id recipient,r.client_id,(r.provider_message_id IS NOT NULL OR r.received_at IS NOT NULL) sent,
       EXISTS(SELECT FROM public.campaign_receipts e WHERE e.tenant_id=t AND e.recipient_id=r.id AND e.event_type='delivered') delivered,
       EXISTS(SELECT FROM public.campaign_receipts e WHERE e.tenant_id=t AND e.recipient_id=r.id AND e.event_type='opened') opened,
       EXISTS(SELECT FROM public.campaign_receipts e WHERE e.tenant_id=t AND e.recipient_id=r.id AND e.event_type='clicked') clicked
      FROM public.campaign_runs u JOIN public.campaign_drafts d ON(d.tenant_id,d.id)=(u.tenant_id,u.campaign_id)
      JOIN public.campaign_recipients r ON(r.tenant_id,r.run_id)=(u.tenant_id,u.id) WHERE u.tenant_id=t AND u.snapshot_at>=lo AND u.snapshot_at<hi),
   counts AS (SELECT campaign_id,name,count(DISTINCT client_id) FILTER(WHERE sent) sent,count(DISTINCT client_id) FILTER(WHERE delivered) delivered,count(DISTINCT client_id) FILTER(WHERE opened) opened,count(DISTINCT client_id) FILTER(WHERE clicked) clicked,
    count(DISTINCT client_id) FILTER(WHERE EXISTS(SELECT FROM public.campaign_attributions a WHERE a.tenant_id=t AND a.recipient_id=au.recipient)) converted FROM audience au GROUP BY campaign_id,name),
   revenue AS (SELECT campaign_id,a.currency,sum(a.revenue_minor) v FROM audience au JOIN public.campaign_attributions a ON a.tenant_id=t AND a.recipient_id=au.recipient GROUP BY campaign_id,a.currency)
   SELECT to_jsonb(k)||jsonb_build_object('attributedRevenue',coalesce((SELECT jsonb_object_agg(r.currency,r.v::text) FROM revenue r WHERE r.campaign_id=k.campaign_id),'{}'::jsonb)) FROM counts k ORDER BY k.name,k.campaign_id;
 ELSE RAISE EXCEPTION 'Unknown report' USING ERRCODE='22023'; END IF;
END $$;

CREATE OR REPLACE FUNCTION fsm.central_document_page(sid uuid,uid uuid,kind text,start_date date,end_date date,after_id uuid,page_size integer)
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
   RETURN QUERY SELECT jsonb_build_object(
     'id',i.id,'number',i.number,'client',c.display_name,'status',i.state,'issued',i.issued_on,
     'due',i.due_on,'assigned',m.display_name,'currency',i.currency,'subtotalMinor',i.subtotal_minor::text,
     'discountMinor',i.discount_minor::text,'taxMinor',i.tax_minor::text,'totalMinor',i.total_minor::text,
     'balanceMinor',b.outstanding_minor::text)
   FROM fsm.invoice_balance_projection(t,start_date,end_date,after_id,page_size) AS b
   JOIN public.invoices i ON i.tenant_id=t AND i.id=b.invoice_id
   JOIN public.clients c ON (c.tenant_id,c.id)=(i.tenant_id,i.client_id)
   LEFT JOIN public.members m ON (m.tenant_id,m.id)=(i.tenant_id,i.created_by)
   ORDER BY i.id;
 END IF;
END $$;

CREATE OR REPLACE FUNCTION fsm.central_document_totals(sid uuid, uid uuid, kind text, starts date, ends date)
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
   'discountMinor',sum(i.discount_minor)::text,'taxMinor',sum(i.tax_minor)::text,
   'totalMinor',sum(i.total_minor)::text,'balanceMinor',sum(b.outstanding_minor)::text)
  FROM fsm.invoice_balance_projection(t,starts,ends,NULL,NULL) AS b
  JOIN public.invoices i ON i.tenant_id=t AND i.id=b.invoice_id
  GROUP BY i.currency ORDER BY i.currency;
 END IF;
END $$;
