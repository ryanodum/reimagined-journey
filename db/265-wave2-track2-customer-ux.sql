ALTER TABLE site_domains ADD COLUMN is_primary boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX site_domains_one_primary ON site_domains(tenant_id,site_id) WHERE is_primary;

-- Capture the signed baseline. Historical orders without a snapshot retain their known delta.
ALTER TABLE job_change_orders ADD COLUMN original_total_minor bigint;
ALTER TABLE job_change_order_lines ADD COLUMN original_unit_price_minor bigint,
  ADD COLUMN original_quantity numeric;

-- Same live-share guard for branded waiting and tracking screens.
CREATE FUNCTION fsm.arrival_brand_tenant(token bytea) RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
  SELECT tenant_id FROM (
    SELECT tenant_id FROM public.visit_arrival_shares WHERE token_digest=token
    UNION ALL SELECT tenant_id FROM public.provider_arrival_shares WHERE token_digest=token
  ) share WHERE fsm.arrival_share_open(token) LIMIT 1
$$;
REVOKE ALL ON FUNCTION fsm.arrival_brand_tenant(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.arrival_brand_tenant(bytea) TO fsm_app_runtime;
