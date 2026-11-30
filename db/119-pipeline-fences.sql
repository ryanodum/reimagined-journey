-- Use the catalog-wide names checked during the tenant-isolation audit.
ALTER POLICY pipeline_configuration_tenant ON pipeline_configuration RENAME TO tenant_fence;
ALTER POLICY pipeline_commands_tenant ON pipeline_commands RENAME TO tenant_fence;
