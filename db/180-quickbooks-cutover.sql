-- Preserve the original connection, mappings, and queue when an existing business opts in.
ALTER TABLE accounting_connections ADD COLUMN legacy_migrated_at timestamptz,
 ADD COLUMN legacy_migrated_by uuid,
 ADD FOREIGN KEY (tenant_id, legacy_migrated_by) REFERENCES members(tenant_id,id),
 ADD CHECK (legacy_migrated_at IS NULL OR (provider='qbo' AND profile='current' AND legacy_migrated_by IS NOT NULL));
