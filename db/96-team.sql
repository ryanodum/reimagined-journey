-- Mutations replay their original response under the current authenticated tenant.
CREATE TABLE team_command_receipts (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL,
    member_id uuid NOT NULL,
    input_hash bytea NOT NULL CHECK (octet_length(input_hash)=32),
    response jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE TRIGGER immutable_team_receipts BEFORE UPDATE OR DELETE ON team_command_receipts
FOR EACH ROW EXECUTE FUNCTION reject_audit_rewrite();
