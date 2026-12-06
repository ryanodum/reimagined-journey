CREATE TABLE voip_ring_groups (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    strategy text NOT NULL DEFAULT 'simultaneous' CHECK(strategy IN ('simultaneous','round_robin','sequential')),
    ring_timeout_seconds smallint NOT NULL DEFAULT 25 CHECK(ring_timeout_seconds BETWEEN 5 AND 120),
    fallback_action text NOT NULL DEFAULT 'voicemail' CHECK(fallback_action IN ('voicemail','receptionist','forward')),
    fallback_target text,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,name)
);

CREATE TABLE voip_ring_group_members (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    ring_group_id uuid NOT NULL,
    member_id uuid NOT NULL,
    position smallint NOT NULL DEFAULT 1 CHECK(position>=1),
    active boolean NOT NULL DEFAULT true,
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,ring_group_id) REFERENCES voip_ring_groups(tenant_id,id),
    FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
    UNIQUE(tenant_id,ring_group_id,member_id)
);

CREATE TABLE call_tracking_sources (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    phone_number_id uuid NOT NULL,
    name text NOT NULL,
    lead_source text,
    utm_source text,
    utm_medium text,
    utm_campaign text,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,phone_number_id) REFERENCES phone_numbers(tenant_id,id),
    UNIQUE(tenant_id,phone_number_id)
);

CREATE TABLE voip_calls (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    phone_number_id uuid NOT NULL,
    ring_group_id uuid,
    call_tracking_source_id uuid,
    provider_call_sid text NOT NULL,
    direction text NOT NULL CHECK(direction IN ('inbound','outbound')),
    from_e164 text NOT NULL,
    to_e164 text NOT NULL,
    state text NOT NULL CHECK(state IN ('ringing','in_progress','completed','missed','voicemail','failed','canceled')),
    answered_by_member_id uuid,
    initiated_by_member_id uuid,
    client_id uuid,
    contact_id uuid,
    request_id uuid,
    duration_seconds integer CHECK(duration_seconds>=0),
    recording_ref text,
    started_at timestamptz NOT NULL DEFAULT now(),
    answered_at timestamptz,
    ended_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,phone_number_id) REFERENCES phone_numbers(tenant_id,id),
    FOREIGN KEY(tenant_id,ring_group_id) REFERENCES voip_ring_groups(tenant_id,id),
    FOREIGN KEY(tenant_id,call_tracking_source_id) REFERENCES call_tracking_sources(tenant_id,id),
    FOREIGN KEY(tenant_id,answered_by_member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY(tenant_id,initiated_by_member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
    FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),
    FOREIGN KEY(tenant_id,request_id) REFERENCES requests(tenant_id,id),
    UNIQUE(tenant_id,provider_call_sid)
);

CREATE TABLE voip_voicemails (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    call_id uuid NOT NULL,
    client_id uuid,
    from_e164 text NOT NULL,
    audio_ref text NOT NULL,
    duration_seconds integer NOT NULL DEFAULT 0 CHECK(duration_seconds>=0),
    transcript text,
    transcription_status text NOT NULL DEFAULT 'pending' CHECK(transcription_status IN ('pending','completed','failed')),
    listened_by uuid,
    listened_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,call_id) REFERENCES voip_calls(tenant_id,id),
    FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
    FOREIGN KEY(tenant_id,listened_by) REFERENCES members(tenant_id,id),
    UNIQUE(tenant_id,call_id)
);

ALTER TABLE voip_ring_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE voip_ring_groups FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON voip_ring_groups AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON voip_ring_groups USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE ON voip_ring_groups TO fsm_app_runtime, fsm_worker_runtime;

ALTER TABLE voip_ring_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE voip_ring_group_members FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON voip_ring_group_members AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON voip_ring_group_members USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE ON voip_ring_group_members TO fsm_app_runtime, fsm_worker_runtime;

ALTER TABLE call_tracking_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE call_tracking_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON call_tracking_sources AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON call_tracking_sources USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE ON call_tracking_sources TO fsm_app_runtime, fsm_worker_runtime;

ALTER TABLE voip_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE voip_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON voip_calls AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON voip_calls USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE ON voip_calls TO fsm_app_runtime, fsm_worker_runtime;

ALTER TABLE voip_voicemails ENABLE ROW LEVEL SECURITY;
ALTER TABLE voip_voicemails FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON voip_voicemails AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON voip_voicemails USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE ON voip_voicemails TO fsm_app_runtime, fsm_worker_runtime;

ALTER TABLE phone_numbers DROP CONSTRAINT phone_numbers_inbound_target_check,
    ADD CHECK(inbound_target IN ('forward','receptionist','ring_group','disabled')),
    ADD COLUMN ring_group_id uuid,
    ADD FOREIGN KEY(tenant_id,ring_group_id) REFERENCES voip_ring_groups(tenant_id,id);
GRANT UPDATE(ring_group_id,inbound_target) ON phone_numbers TO fsm_app_runtime;
GRANT DELETE ON voip_ring_group_members TO fsm_app_runtime;
CREATE INDEX voip_client_history ON voip_calls(tenant_id,client_id,started_at DESC);
