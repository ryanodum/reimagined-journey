-- Each branch covers one contiguous portion of the worker pass. These are
-- read-only prerequisites, not claims. Deliberately leave the domain predicates,
-- leases, recipient policies and accounting decisions with the original workers.
CREATE FUNCTION fsm.worker_batch_ready(assignment uuid, batch text) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
SET fsm.tenant_id = ''
AS $$
BEGIN
  PERFORM set_config('fsm.tenant_id', assignment::text, true);
  CASE batch
    WHEN 'messages' THEN
      RETURN
        EXISTS (SELECT FROM quote_provider_receipts WHERE tenant_id=assignment AND processed_at IS NULL)
        OR EXISTS (SELECT FROM quote_message_queue WHERE tenant_id=assignment AND state IN ('pending','retry','leased'))
        OR EXISTS (SELECT FROM quote_sim_callbacks WHERE tenant_id=assignment AND acknowledged_at IS NULL AND attempts<8)
        OR EXISTS (SELECT FROM terminal_sim_intents WHERE tenant_id=assignment AND callback_at IS NULL)
        OR EXISTS (SELECT FROM invoice_sim_intents WHERE tenant_id=assignment AND callback_at IS NULL)
        OR EXISTS (SELECT FROM vehicle_arrival_messages WHERE tenant_id=assignment AND state IN ('queued','submitting'))
        OR EXISTS (SELECT FROM ocr_documents WHERE tenant_id=assignment AND state='queued')
        OR EXISTS (SELECT FROM comms_sms_queue WHERE tenant_id=assignment AND state IN ('queued','submitting'))
        OR EXISTS (SELECT FROM automation_executions WHERE tenant_id=assignment AND state='scheduled' AND due_at<=statement_timestamp())
        OR EXISTS (SELECT FROM automation_notices WHERE tenant_id=assignment AND
              ((state IN ('queued','sending') AND retry_at<=statement_timestamp())
               OR (state='sent' AND callback_due_at<=statement_timestamp())))
        OR EXISTS (SELECT FROM connector_jobs WHERE tenant_id=assignment AND operation='developer.export'
                    AND status='ready' AND run_at<=statement_timestamp())
        OR EXISTS (SELECT FROM webhook_deliveries WHERE tenant_id=assignment AND status IN ('queued','retry')
                    AND available_at<=statement_timestamp());
    WHEN 'engagement' THEN
      -- Retention rules and campaign triggers can derive work from historical
      -- business events. Their presence alone must keep those scans eligible.
      RETURN
        EXISTS (SELECT FROM review_request_rules WHERE tenant_id=assignment)
        OR EXISTS (SELECT FROM referral_programs WHERE tenant_id=assignment)
        OR EXISTS (SELECT FROM campaign_runs WHERE tenant_id=assignment)
        OR EXISTS (SELECT FROM retention_deliveries WHERE tenant_id=assignment AND state IN ('queued','submitting'))
        OR EXISTS (SELECT FROM retention_callbacks WHERE tenant_id=assignment AND acknowledged_at IS NULL AND attempts<8)
        OR EXISTS (SELECT FROM report_exports WHERE tenant_id=assignment AND status='queued')
        OR EXISTS (SELECT FROM ai_quote_settings WHERE tenant_id=assignment)
        OR EXISTS (SELECT FROM profile_publication_jobs WHERE tenant_id=assignment AND state IN ('queued','sending'))
        OR EXISTS (SELECT FROM marketing_draft_refreshes WHERE tenant_id=assignment AND processed_at IS NULL)
        OR EXISTS (SELECT FROM campaign_triggers WHERE tenant_id=assignment AND disabled_at IS NULL)
        OR EXISTS (SELECT FROM campaign_diagnostics WHERE tenant_id=assignment AND state='queued')
        OR EXISTS (SELECT FROM social_posts WHERE tenant_id=assignment AND status IN ('scheduled','sending'))
        OR EXISTS (SELECT FROM social_public_photos WHERE tenant_id=assignment AND expires_at<=statement_timestamp())
        OR EXISTS (SELECT FROM book_notice_deliveries WHERE tenant_id=assignment AND state IN ('queued','retry') AND due_at<=statement_timestamp())
        OR EXISTS (SELECT FROM book_bank_items WHERE tenant_id=assignment AND disconnected_at IS NULL AND due_at<=statement_timestamp());
    WHEN 'integrations' THEN
      RETURN
        EXISTS (SELECT FROM report_schedules WHERE tenant_id=assignment AND enabled AND connection_id IS NOT NULL AND next_run_at<=fsm.retention_now())
        OR EXISTS (SELECT FROM site_releases WHERE tenant_id=assignment AND state='review' AND next_review_at<=statement_timestamp())
        OR EXISTS (SELECT FROM security_recovery_requests WHERE tenant_id=assignment AND completed_at IS NULL)
        OR EXISTS (SELECT FROM connector_jobs WHERE tenant_id=assignment AND status IN ('ready','retry','running') AND run_at<=statement_timestamp())
        OR EXISTS (SELECT FROM roof_orders WHERE tenant_id=assignment AND phase IN ('ready','sending','ordered') AND check_after<=statement_timestamp())
        OR EXISTS (SELECT FROM responsibid_contact_links WHERE tenant_id=assignment AND outbound_due AND last_error IS NULL AND next_attempt_at<=statement_timestamp())
        OR EXISTS (SELECT FROM partner_marketing_deliveries WHERE tenant_id=assignment AND state IN ('queued','dispatching'))
        OR EXISTS (SELECT FROM customer_partner_activity WHERE tenant_id=assignment AND state IN ('queued','dispatching'))
        -- The simulator schedules its first repayment from accepted funding terms,
        -- independently of queued callbacks. Its domain handles sale and due-cycle checks.
        OR EXISTS (SELECT FROM financial_service_agreements a JOIN funding_offers o ON o.tenant_id=a.tenant_id
                    WHERE a.tenant_id=assignment AND a.product='capital' AND a.mode='simulator'
                      AND a.effective_at<=statement_timestamp() AND (a.expires_at IS NULL OR a.expires_at>statement_timestamp())
                      AND o.provider='capital' AND o.status='funded' AND o.accepted_at IS NOT NULL)
        OR EXISTS (SELECT FROM financial_service_sim_queue WHERE tenant_id=assignment AND delivered_at IS NULL AND attempts<20 AND due_at<=statement_timestamp())
        OR EXISTS (SELECT FROM invoice_notice_dispatch WHERE tenant_id=assignment AND phase IN ('ready','claim'))
        OR EXISTS (SELECT FROM overdue_invoice_rules WHERE tenant_id=assignment AND (first_days IS NOT NULL OR second_days IS NOT NULL))
        OR EXISTS (SELECT FROM instant_payout_orders WHERE tenant_id=assignment AND state='queued' AND retry_at<=statement_timestamp())
        OR EXISTS (SELECT FROM service_notice_events WHERE tenant_id=assignment AND processed_at IS NULL)
        OR EXISTS (SELECT FROM appointment_notices WHERE tenant_id=assignment AND status='scheduled' AND message_id IS NULL AND due_at<=statement_timestamp())
        OR EXISTS (SELECT FROM service_notice_deliveries WHERE tenant_id=assignment AND state IN ('queued','submitting'))
        OR EXISTS (SELECT FROM service_notice_sim_mailbox WHERE tenant_id=assignment AND acknowledged_at IS NULL AND callback_attempts<8)
        OR EXISTS (SELECT FROM service_receipt_mail WHERE tenant_id=assignment AND state='pending');
    WHEN 'finance' THEN
      RETURN
        EXISTS (SELECT FROM accounting_sync_items WHERE tenant_id=assignment AND direction='outbound'
                  AND state IN ('queued','retry') AND coalesce(retry_at,'-infinity')<=statement_timestamp())
        OR EXISTS (SELECT FROM accounting_sync_items j JOIN accounting_connections c
                    ON (c.tenant_id,c.id)=(j.tenant_id,j.connection_id)
                    WHERE j.tenant_id=assignment AND c.active AND c.credential_ref='simulator:books'
                      AND j.state IN ('sent','warning') AND j.external_ref IS NOT NULL
                      AND NOT EXISTS (SELECT FROM accounting_callbacks r WHERE (r.tenant_id,r.connection_id)=(j.tenant_id,j.connection_id)
                                          AND r.event_ref='sim-'||j.id::text))
        OR EXISTS (SELECT FROM processor_sim_settlements WHERE tenant_id=assignment AND delivered_at IS NULL)
        OR EXISTS (SELECT FROM billing_schedules WHERE tenant_id=assignment AND stopped_at IS NULL AND autocollect
                    AND (mode='per_visit' OR next_bill_at<=statement_timestamp()))
        OR EXISTS (SELECT FROM recurring_charge_dispatch d JOIN payment_attempts a ON (a.tenant_id,a.id)=(d.tenant_id,d.id)
                    WHERE d.tenant_id=assignment AND a.state IN ('created','processing','requires_action') AND d.retry_at<=statement_timestamp())
        OR EXISTS (SELECT FROM recurring_mandate_messages WHERE tenant_id=assignment AND
                    ((state IN ('queued','sending') AND retry_at<=statement_timestamp()) OR
                     (state='accepted' AND callback_due_at<=statement_timestamp())))
        OR EXISTS (SELECT FROM visit_patterns WHERE tenant_id=assignment AND retired_at IS NULL AND fill_retry_at<=statement_timestamp())
        OR EXISTS (SELECT FROM profit_thresholds WHERE tenant_id=assignment AND enabled)
        OR EXISTS (SELECT FROM workforce_notifications WHERE tenant_id=assignment AND kind='profit_digest' AND delivered_at IS NULL)
        OR EXISTS (SELECT FROM payroll_exports WHERE tenant_id=assignment AND status IN ('queued','retry'))
        OR EXISTS (SELECT FROM field_share_deliveries WHERE tenant_id=assignment AND state='pending' AND next_attempt<=statement_timestamp())
        OR EXISTS (SELECT FROM wallet_detachments WHERE tenant_id=assignment AND detached_at IS NULL AND due_at<=statement_timestamp());
    ELSE
      RAISE EXCEPTION 'Unknown worker batch' USING ERRCODE='22023';
  END CASE;
END;
$$;
REVOKE ALL ON FUNCTION fsm.worker_batch_ready(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.worker_batch_ready(uuid,text) TO fsm_worker_runtime;
