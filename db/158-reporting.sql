-- As-of outstanding principal includes only journals effective by the local report date.
CREATE FUNCTION fsm.report_invoice_balance(t uuid, inv uuid, cutoff date) RETURNS numeric LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN coalesce((SELECT ch.new_state FROM invoice_changes ch JOIN journal_entries e ON(e.tenant_id,e.id)=(ch.tenant_id,ch.entry_id) WHERE ch.tenant_id=t AND ch.invoice_id=inv AND e.posted AND e.effective_on<=cutoff ORDER BY ch.revision DESC LIMIT 1),'issued') IN('void','written_off','reverted') THEN 0 ELSE v.total_minor
 -coalesce((SELECT sum(a.amount_minor) FROM payment_allocations a JOIN journal_entries e ON(e.tenant_id,e.id)=(a.tenant_id,a.entry_id) WHERE a.tenant_id=t AND a.invoice_id=inv AND e.effective_on<=cutoff AND e.posted),0)
 -coalesce((SELECT sum(a.amount_minor) FROM credit_applications a JOIN journal_entries e ON(e.tenant_id,e.id)=(a.tenant_id,a.entry_id) LEFT JOIN journal_entries rev ON(rev.tenant_id,rev.id)=(a.tenant_id,a.release_entry_id) WHERE a.tenant_id=t AND a.invoice_id=inv AND e.effective_on<=cutoff AND e.posted AND (rev.effective_on IS NULL OR rev.effective_on>cutoff)),0)
 +coalesce((SELECT sum(r.principal_minor) FROM refunds r JOIN payment_allocations a ON(a.tenant_id,a.id)=(r.tenant_id,r.allocation_id) JOIN journal_entries e ON(e.tenant_id,e.id)=(r.tenant_id,r.entry_id) WHERE r.tenant_id=t AND a.invoice_id=inv AND e.effective_on<=cutoff AND e.posted),0)
 -coalesce((SELECT sum(r.amount_minor) FROM referral_redemptions r JOIN journal_entries e ON(e.tenant_id,e.id)=(r.tenant_id,r.journal_id) LEFT JOIN journal_entries rev ON(rev.tenant_id,rev.id)=(r.tenant_id,r.reversal_journal_id) WHERE r.tenant_id=t AND r.invoice_id=inv AND e.effective_on<=cutoff AND e.posted AND (rev.effective_on IS NULL OR rev.effective_on>cutoff)),0) END
 FROM invoices v WHERE v.tenant_id=t AND v.id=inv AND t=fsm.tenant_id() AND v.issued_on<=cutoff
$$;
GRANT SELECT ON invoice_changes,invoice_sources,invoice_tax_lines,credit_applications,journal_entries,journal_lines,chart_accounts,
 referral_redemptions,field_waypoints,checklist_instances,checklist_answers,satisfaction_surveys,message_delivery_events,message_recipients,communication_messages,communication_threads,
 payouts,payout_components,payments,payment_allocations,refunds,expenses,expense_categories,job_visit_earnings,report_presets,report_exports,revenue_goals,deletion_events,audit_events TO fsm_app_runtime;
GRANT SELECT(topic,tenant_id,aggregate_id,recorded_at) ON outbox_events TO fsm_app_runtime;
GRANT SELECT ON postal_boundaries TO fsm_app_runtime;
GRANT INSERT,UPDATE(target_minor,set_by,currency) ON revenue_goals TO fsm_app_runtime;
