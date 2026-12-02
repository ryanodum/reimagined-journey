-- A void is an immutable historical installment. Exactly one current invoice may collect a stage.
ALTER TABLE invoices DROP CONSTRAINT invoices_tenant_id_progress_stage_id_key;
CREATE UNIQUE INDEX active_progress_stage_invoice ON invoices(tenant_id,progress_stage_id)
  WHERE progress_stage_id IS NOT NULL AND state <> 'void';
ALTER TABLE invoices ADD COLUMN replaces_invoice_id uuid,
  ADD FOREIGN KEY(tenant_id,replaces_invoice_id) REFERENCES invoices(tenant_id,id),
  ADD UNIQUE(tenant_id,replaces_invoice_id),
  ADD CHECK(replaces_invoice_id IS NULL OR progress_stage_id IS NOT NULL);

-- Keep new principal refunds against a written-off invoice in the same bad-debt cycle.
ALTER TABLE journal_entries ADD COLUMN writeoff_parent_id uuid,
  ADD FOREIGN KEY(tenant_id,writeoff_parent_id) REFERENCES journal_entries(tenant_id,id);
CREATE INDEX writeoff_supplements ON journal_entries(tenant_id,writeoff_parent_id)
  WHERE writeoff_parent_id IS NOT NULL;

-- Recover currently written-off balances affected by a settled refund in a prior release.
-- Sealed historical statements stay sealed. The correction retains its source journal and
-- takes effect in the first open period from the migration date.
DO $$
DECLARE r record; supplement uuid; d date;
BEGIN
 FOR r IN
   SELECT i.tenant_id,i.id,i.currency,i.client_id,h.entry_id,
          invoice_unallocated(i.tenant_id,i.id)-l.credit_minor AS delta,
          greatest(current_date,original.effective_on,(SELECT max(j.effective_on)
            FROM refunds f JOIN payment_allocations pa ON(pa.tenant_id,pa.id)=(f.tenant_id,f.allocation_id)
            JOIN journal_entries j ON(j.tenant_id,j.id)=(f.tenant_id,f.entry_id)
            WHERE pa.tenant_id=i.tenant_id AND pa.invoice_id=i.id AND f.state='settled'
              AND f.principal_minor>0 AND j.posted)) AS correction_on
   FROM invoices i JOIN invoice_changes h ON(h.tenant_id,h.invoice_id,h.revision)=(i.tenant_id,i.id,i.revision)
   JOIN journal_entries original ON(original.tenant_id,original.id)=(i.tenant_id,h.entry_id)
   JOIN journal_lines l ON(l.tenant_id,l.entry_id)=(i.tenant_id,h.entry_id)
   JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id)
   WHERE i.state='written_off' AND h.new_state='written_off' AND a.control_role='accounts_receivable'
   AND invoice_unallocated(i.tenant_id,i.id)>l.credit_minor
 LOOP
   PERFORM set_config('fsm.tenant_id',r.tenant_id::text,true);
   SELECT min(candidate) INTO d FROM (SELECT r.correction_on AS candidate UNION ALL SELECT ends_on+1 FROM book_periods WHERE tenant_id=r.tenant_id AND state='closed' AND ends_on>=r.correction_on) days
   WHERE NOT EXISTS(SELECT FROM book_periods WHERE tenant_id=r.tenant_id AND state='closed' AND candidate BETWEEN starts_on AND ends_on);
   INSERT INTO journal_entries(tenant_id,document_key,event_type,idempotency_key,effective_on,currency,memo,writeoff_parent_id)
   VALUES(r.tenant_id,'invoice/'||r.id,'invoice.writeoff_adjusted','writeoff-repair/'||r.entry_id,d,r.currency,
          'Recognize refunded principal on a previously written-off invoice',r.entry_id) RETURNING id INTO supplement;
   INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,debit_minor,credit_minor)
   SELECT r.tenant_id,supplement,sequence,account_id,r.client_id,
          CASE WHEN debit_minor>0 THEN r.delta ELSE 0 END,CASE WHEN credit_minor>0 THEN r.delta ELSE 0 END
   FROM journal_lines WHERE tenant_id=r.tenant_id AND entry_id=r.entry_id;
   UPDATE journal_entries SET posted=true WHERE tenant_id=r.tenant_id AND id=supplement;
 END LOOP;
END $$;
