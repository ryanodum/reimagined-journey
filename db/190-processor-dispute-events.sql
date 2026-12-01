-- Processor object references endure across deliveries. Preserve each simulator
-- command separately so a dispute can receive both evidence and a final outcome.
ALTER TABLE processor_sim_settlements ADD COLUMN delivery_key text NOT NULL DEFAULT '';
DO $$
DECLARE object_key name;
BEGIN
    SELECT conname INTO STRICT object_key FROM pg_constraint
    WHERE conrelid='processor_sim_settlements'::regclass AND contype='u'
      AND pg_get_constraintdef(oid)='UNIQUE (tenant_id, gateway_id, kind, provider_ref)';
    EXECUTE format('ALTER TABLE processor_sim_settlements DROP CONSTRAINT %I', object_key);
END $$;
ALTER TABLE processor_sim_settlements ADD CONSTRAINT processor_sim_delivery_key
    UNIQUE (tenant_id,gateway_id,kind,provider_ref,delivery_key);
