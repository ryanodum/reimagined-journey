ALTER TABLE responsibid_contact_links
 ADD COLUMN outbound_attempts integer NOT NULL DEFAULT 0 CHECK (outbound_attempts BETWEEN 0 AND 8),
 ADD COLUMN outbound_revision bigint NOT NULL DEFAULT 0 CHECK (outbound_revision >= 0);
GRANT UPDATE (outbound_attempts) ON responsibid_contact_links TO fsm_worker_runtime;

-- Each new edit is a distinct outbound command. Retries of the same edit share its identity.
CREATE OR REPLACE FUNCTION fsm.flag_responsibid_contact() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE t uuid; k uuid;
BEGIN
 IF TG_TABLE_NAME='contacts' THEN t:=NEW.tenant_id;k:=NEW.id;
 ELSIF TG_OP='DELETE' THEN t:=OLD.tenant_id;k:=OLD.contact_id;
 ELSE t:=NEW.tenant_id;k:=NEW.contact_id; END IF;
 UPDATE responsibid_contact_links SET outbound_due=true,next_attempt_at=now(),
   outbound_revision=outbound_revision+1,outbound_attempts=0
 WHERE tenant_id=t AND contact_id=k;
 RETURN NULL;
END $$;

-- Recover only previous transport failures whose stored reason unambiguously identifies them.
UPDATE responsibid_contact_links SET last_error=NULL,next_attempt_at=now()
 WHERE outbound_due AND (last_error ~ '^ResponsiBid did not accept the contact update \((408|429|5[0-9]{2})\)\.$'
 OR last_error IN ('fetch failed','The operation was aborted due to timeout'));

CREATE TABLE developer_snapshot_records (
 tenant_id uuid NOT NULL,
 job_id uuid NOT NULL,
 position bigint NOT NULL CHECK(position>0),
 record_id uuid NOT NULL,
 projection jsonb NOT NULL,
 PRIMARY KEY(tenant_id,job_id,position),
 UNIQUE(tenant_id,job_id,record_id),
 FOREIGN KEY(tenant_id,job_id) REFERENCES developer_snapshots(tenant_id,job_id) ON DELETE CASCADE
);
-- Preserve the originally delivered result of completed pre-upgrade snapshots.
INSERT INTO developer_snapshot_records(tenant_id,job_id,position,record_id,projection)
 SELECT s.tenant_id,s.job_id,v.ord,(v.item->>'id')::uuid,v.item
 FROM developer_snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.result) WITH ORDINALITY v(item,ord)
 WHERE s.completed_at IS NOT NULL;
ALTER TABLE developer_snapshot_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE developer_snapshot_records FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON developer_snapshot_records AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON developer_snapshot_records USING(true) WITH CHECK(true);
GRANT SELECT ON developer_snapshot_records TO fsm_app_runtime;
GRANT INSERT ON developer_snapshot_records TO fsm_worker_runtime;
