-- The app pool reads published document links through the location-admin export service.
GRANT SELECT(tenant_id,id,invoice_id,asset_id,display_order,purpose) ON invoice_media TO fsm_app_runtime;
