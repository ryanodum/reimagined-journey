-- Device registration and replay share the staff actor, a tenant-scoped command ID and durable receipt.
ALTER TABLE field_devices DROP CONSTRAINT field_devices_platform_check;
ALTER TABLE field_devices ADD CONSTRAINT field_devices_platform_check CHECK(platform IN ('ios','android','web'));
GRANT SELECT,INSERT ON field_devices,field_sync_receipts TO fsm_app_runtime;
GRANT UPDATE (last_active_at,locale) ON field_devices TO fsm_app_runtime;
CREATE INDEX field_member_device ON field_devices(tenant_id,member_id,id) WHERE revoked_at IS NULL;
