-- Scheduled deliveries must prove the contact can see the document property before sending its PDF.
GRANT SELECT(tenant_id,contact_id,property_id) ON property_contacts TO fsm_worker_runtime;
GRANT SELECT(property_id) ON quotes TO fsm_worker_runtime;
