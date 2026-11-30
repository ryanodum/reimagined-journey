ALTER TABLE requested_services ADD COLUMN service_name text, ADD COLUMN service_description text;
ALTER TABLE booking_form_versions ADD COLUMN editor_definition jsonb;
GRANT SELECT ON hub_referral_links TO fsm_app_runtime;
