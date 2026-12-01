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
    WHERE r.state='settled' AND r.credit_id IS NULL AND r.principal_minor>0),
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



-- Do not activate an enforcement change over a pre-existing, incompatible paid commitment.
-- Release an occupied seat explicitly or record the approved billed amendment, then reapply.
DO $$
DECLARE incompatible record;
BEGIN
 SELECT s.tenant_id,s.id,count(m.id) occupied,s.included_seats+s.extra_seats capacity INTO incompatible
 FROM subscriptions s JOIN members m ON m.tenant_id=s.tenant_id AND m.state IN('active','invited')
 WHERE s.state IN('paid','trial') AND (upper_inf(s.valid_during) OR upper(s.valid_during)>statement_timestamp() OR s.valid_during @> statement_timestamp())
 GROUP BY s.tenant_id,s.id,s.included_seats,s.extra_seats HAVING count(m.id)>s.included_seats+s.extra_seats LIMIT 1;
 IF FOUND THEN RAISE EXCEPTION 'Workspace % has % occupied seats against capacity % in term %. Resolve the workforce or contract before applying seat enforcement.',incompatible.tenant_id,incompatible.occupied,incompatible.capacity,incompatible.id USING ERRCODE='23514'; END IF;
END $$;

-- Retain the successor's management priority if a deactivated staff member later rejoins.
ALTER TABLE members ADD COLUMN management_priority_since timestamptz;
UPDATE members SET management_priority_since=deactivated_at WHERE state='deactivated';
CREATE FUNCTION fsm.refresh_shared_management_priority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.state='deactivated' AND NEW.state IN ('active','invited') THEN NEW.management_priority_since:=clock_timestamp(); END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER update_shared_management_priority BEFORE UPDATE OF state ON members
 FOR EACH ROW EXECUTE FUNCTION fsm.refresh_shared_management_priority();
-- The first invitation identifies the original workspace of a shared person within the current linked group.
-- Location staff and their privileges are verified independently on both sides of every change.
CREATE OR REPLACE FUNCTION fsm.shared_seat_origin(t uuid,subject uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((
   SELECT peer.tenant_id FROM public.members requested JOIN public.policy_grant_scopes local_grant
     ON local_grant.tenant_id=requested.tenant_id AND local_grant.capability='linked_accounts' AND local_grant.effective_during @> statement_timestamp()
   JOIN public.policy_grant_scopes remote_grant ON remote_grant.contract_ref=local_grant.contract_ref AND remote_grant.capability='linked_accounts'
     AND remote_grant.effective_during @> statement_timestamp()
   JOIN public.members peer ON peer.tenant_id=remote_grant.tenant_id AND peer.identity_id=requested.identity_id
   WHERE requested.tenant_id=t AND requested.id=subject AND t=fsm.tenant_id()
   AND peer.state IN ('active','invited')
   ORDER BY coalesce(peer.management_priority_since,peer.invited_at),peer.id LIMIT 1),t);
$$;
CREATE OR REPLACE FUNCTION check_member_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    seats integer;
    occupied integer;
BEGIN
    IF NEW.state='deactivated' THEN RETURN NEW; END IF;
    PERFORM id FROM tenants WHERE id=NEW.tenant_id FOR UPDATE;
    SELECT min(included_seats + extra_seats) INTO seats FROM subscriptions
      WHERE tenant_id=NEW.tenant_id AND (upper_inf(valid_during) OR upper(valid_during)>statement_timestamp() OR valid_during @> statement_timestamp())
        AND state IN ('paid','trial');
    IF seats IS NULL THEN RETURN NEW; END IF;
    SELECT count(*) INTO occupied FROM members
      WHERE tenant_id=NEW.tenant_id AND state IN ('invited','active') AND id<>NEW.id;
    IF occupied >= seats THEN
        RAISE EXCEPTION 'Contract seat capacity exhausted' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE OR REPLACE FUNCTION check_contract_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM id FROM tenants WHERE id=NEW.tenant_id FOR UPDATE;
    IF NEW.state IN ('paid','trial') AND (upper_inf(NEW.valid_during) OR upper(NEW.valid_during)>statement_timestamp() OR NEW.valid_during @> statement_timestamp())
       AND (SELECT count(*) FROM members WHERE tenant_id=NEW.tenant_id
            AND state IN ('invited','active')) > NEW.included_seats+NEW.extra_seats THEN
        RAISE EXCEPTION 'Contract would leave active or invited members without seats' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$$;
