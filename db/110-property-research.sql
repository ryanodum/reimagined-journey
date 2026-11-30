-- Retain facts and answers at the property revision used to obtain them.
ALTER TABLE property_insights ADD COLUMN property_revision bigint NOT NULL DEFAULT 1;
CREATE INDEX property_insights_fresh ON property_insights(tenant_id,property_id,property_revision,as_of DESC);
CREATE TABLE property_research (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    property_id uuid NOT NULL,
    insight_id uuid NOT NULL,
    asked_by uuid NOT NULL,
    command_id uuid NOT NULL,
    question text NOT NULL CHECK (length(question) BETWEEN 1 AND 1200),
    answer text NOT NULL CHECK (length(answer) BETWEEN 1 AND 12000),
    provider text NOT NULL,
    model text NOT NULL,
    provider_reference text NOT NULL,
    asked_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    UNIQUE (tenant_id,command_id),
    FOREIGN KEY(tenant_id,property_id) REFERENCES properties(tenant_id,id),
    FOREIGN KEY(tenant_id,asked_by) REFERENCES members(tenant_id,id)
);
ALTER TABLE property_insights ADD UNIQUE(tenant_id,property_id,id);
ALTER TABLE property_research ADD FOREIGN KEY(tenant_id,property_id,insight_id)
    REFERENCES property_insights(tenant_id,property_id,id);
CREATE INDEX property_questions_latest ON property_research(tenant_id,property_id,asked_at DESC);
ALTER TABLE property_research ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_research FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON property_research AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON property_research AS PERMISSIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT ON property_insights,property_research TO fsm_app_runtime;
