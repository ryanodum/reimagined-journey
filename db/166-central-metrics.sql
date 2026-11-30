-- Recognize invoice/payment/credit/refund crossings using the financial journal's business date.
CREATE OR REPLACE FUNCTION fsm.central_financial_basis(sid uuid,uid uuid)
RETURNS TABLE(source_id uuid,source_key text,basis text,business_date date,occurred_at timestamptz,currency text,pretax_minor bigint,tax_minor bigint,state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH loc AS (SELECT fsm.central_unit_source(sid,uid) id),
 inv AS (
  SELECT i.id,i.tenant_id,i.currency::text currency,i.issued_on,i.issue_entry_id,i.total_minor total,
    i.subtotal_minor-i.discount_minor net,i.tax_minor tax,j.created_at issued_at
  FROM public.invoices i JOIN loc l ON l.id=i.tenant_id JOIN public.journal_entries j ON(j.tenant_id,j.id)=(i.tenant_id,i.issue_entry_id) AND j.posted),
 allocations AS (
  SELECT a.id,a.payment_id,a.invoice_id,a.amount_minor,
    sum(a.amount_minor::numeric) OVER(PARTITION BY a.payment_id ORDER BY a.id) allocation_end,
    p.principal_minor,p.received_at,j.effective_on FROM public.payment_allocations a
    JOIN inv i ON i.tenant_id=a.tenant_id AND i.id=a.invoice_id
    JOIN public.payments p ON(p.tenant_id,p.id)=(a.tenant_id,a.payment_id)
    JOIN public.journal_entries j ON(j.tenant_id,j.id)=(p.tenant_id,p.posted_entry_id) AND j.posted),
 ref AS (
  SELECT md5('refund:'||r.id||'/'||a.id)::uuid id,'refund/'||r.id||'/'||a.id key,a.invoice_id,
    -CASE WHEN r.allocation_id IS NOT NULL THEN r.principal_minor ELSE
       round(r.principal_minor::numeric*a.allocation_end/nullif(a.principal_minor,0))
       -round(r.principal_minor::numeric*(a.allocation_end-a.amount_minor)/nullif(a.principal_minor,0)) END amt,
    j.effective_on AS day,j.created_at ts FROM public.refunds r JOIN loc l ON l.id=r.tenant_id
    JOIN allocations a ON a.payment_id=r.payment_id AND (r.allocation_id IS NULL OR a.id=r.allocation_id)
    JOIN public.journal_entries j ON(j.tenant_id,j.id)=(r.tenant_id,r.entry_id) AND j.posted
    WHERE r.state='settled' AND r.principal_minor>0),
 credits AS (
  SELECT c.tenant_id,c.id,c.invoice_id,c.amount_minor,c.entry_id,c.release_entry_id,x.payment_id
  FROM public.credit_applications c JOIN inv i ON i.id=c.invoice_id AND i.tenant_id=c.tenant_id
  JOIN public.client_credits x ON(x.tenant_id,x.id)=(c.tenant_id,c.credit_id)),
 flow AS (
  SELECT a.id,'payment/'||a.id key,a.invoice_id,a.amount_minor::numeric amt,a.effective_on AS day,a.received_at ts,true cash FROM allocations a
  UNION ALL SELECT id,key,invoice_id,amt,day,ts,true FROM ref WHERE amt<>0
  UNION ALL SELECT c.id,'credit/'||c.id,c.invoice_id,c.amount_minor,j.effective_on,j.created_at,c.payment_id IS NOT NULL
    FROM credits c JOIN public.journal_entries j ON(j.tenant_id,j.id)=(c.tenant_id,c.entry_id) AND j.posted
  UNION ALL SELECT j.id,'release/'||j.id,c.invoice_id,-c.amount_minor,j.effective_on,j.created_at,c.payment_id IS NOT NULL
    FROM credits c JOIN public.journal_entries j ON(j.tenant_id,j.id)=(c.tenant_id,c.release_entry_id) AND j.posted),
 cumulative AS (SELECT e.*,i.currency,i.total,i.net,i.tax,
   sum(e.amt) OVER(PARTITION BY i.id ORDER BY e.day,e.ts,e.id ROWS UNBOUNDED PRECEDING) total_applied,
   sum(CASE WHEN e.cash THEN e.amt ELSE 0 END) OVER(PARTITION BY i.id ORDER BY e.day,e.ts,e.id ROWS UNBOUNDED PRECEDING) cash_applied
   FROM flow e JOIN inv i ON i.id=e.invoice_id WHERE i.total>0),
 applied AS (SELECT a.*,
   round(a.cash_applied*a.net/a.total)-round((a.cash_applied-a.amt)*a.net/a.total) cash_net,
   CASE WHEN a.total_applied>=a.total AND a.total_applied-a.amt<a.total THEN 1
        WHEN a.total_applied<a.total AND a.total_applied-a.amt>=a.total THEN -1 ELSE 0 END crossing
   FROM cumulative a),
 edges AS (SELECT a.*,row_number() OVER(PARTITION BY invoice_id ORDER BY day,ts,id) nth FROM applied a WHERE crossing<>0)
 SELECT i.id,'issued/'||i.id,'issued_invoices',i.issued_on,i.issued_at,i.currency,i.net,i.tax,'issued' FROM inv i
 UNION ALL SELECT j.id,'void/'||j.id,'issued_invoices',j.effective_on,j.created_at,i.currency,-i.net,-i.tax,'void' FROM inv i
   JOIN public.journal_entries j ON(j.tenant_id,j.reversal_of)=(i.tenant_id,i.issue_entry_id) AND j.posted AND j.event_type='invoice.voided'
 UNION ALL SELECT a.id,a.key,'payments',a.day,a.ts,a.currency,a.cash_net::bigint,(a.amt-a.cash_net)::bigint,
   CASE WHEN a.amt<0 THEN 'refunded' ELSE 'settled' END FROM applied a WHERE a.cash
 UNION ALL SELECT CASE WHEN e.nth=1 THEN e.invoice_id ELSE md5('paid-edge:'||e.key)::uuid END,
   CASE WHEN e.nth=1 THEN 'paid/'||e.invoice_id ELSE 'paid-edge/'||e.key END,'paid_invoices',e.day,e.ts,e.currency,e.crossing*e.net,e.crossing*e.tax,
   CASE WHEN e.crossing=1 THEN 'paid' ELSE 'reopened' END FROM edges e;
$$;


-- Earlier recognitions are valid initial versions. New adjustments refer to the same source.
ALTER TABLE royalty_basis_events ADD COLUMN IF NOT EXISTS logical_key text;
CREATE FUNCTION fsm.royalty_logical_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.logical_key=coalesce(NEW.logical_key,NEW.recognition_key); RETURN NEW; END $$;
CREATE TRIGGER default_royalty_logical_key BEFORE INSERT ON royalty_basis_events FOR EACH ROW EXECUTE FUNCTION fsm.royalty_logical_key();

CREATE INDEX royalty_basis_logical ON royalty_basis_events(tenant_id,unit_id,currency,recognized_on,logical_key,basis);
