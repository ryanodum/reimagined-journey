GRANT SELECT(policy_epoch) ON tenants TO fsm_worker_runtime;
ALTER TABLE field_asset_uploads ADD COLUMN purpose text NOT NULL DEFAULT 'note' CHECK(purpose IN('note','checklist'));
UPDATE field_asset_uploads u SET purpose='checklist'
WHERE EXISTS (SELECT FROM checklist_photos p WHERE(p.tenant_id,p.asset_id)=(u.tenant_id,u.id));
