-- Keep the tenant boundary restrictive even when another permissive table policy is introduced.
CREATE POLICY tenant_fence ON field_share_deliveries AS RESTRICTIVE
 USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_fence ON fsm_hub_mail.field_mailbox AS RESTRICTIVE
 USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
