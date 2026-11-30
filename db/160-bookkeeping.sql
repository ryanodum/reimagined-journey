-- Internal operators authenticate independently of a customer's team members or commercial seats.
CREATE TABLE fsm.book_operators(identity_id uuid PRIMARY KEY REFERENCES identities(id),display_name text NOT NULL,active boolean NOT NULL DEFAULT true);
CREATE TABLE fsm.book_sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),identity_id uuid NOT NULL REFERENCES fsm.book_operators(identity_id),
 token_hash bytea NOT NULL UNIQUE CHECK(octet_length(token_hash)=32),expires_at timestamptz NOT NULL,revoked_at timestamptz);
GRANT SELECT ON fsm.book_operators TO fsm_identity_runtime;
GRANT INSERT,SELECT,UPDATE(revoked_at) ON fsm.book_sessions TO fsm_identity_runtime;
ALTER TABLE bookkeeping_engagements ALTER assigned_member_id DROP NOT NULL,
 ADD COLUMN operator_identity uuid REFERENCES fsm.book_operators(identity_id),
 ADD CHECK (assigned_member_id IS NOT NULL OR operator_identity IS NOT NULL);
CREATE UNIQUE INDEX managed_current_case ON bookkeeping_engagements(tenant_id) WHERE operator_identity IS NOT NULL AND ends_on IS NULL;
CREATE FUNCTION fsm.assigned_book_cases(credential bytea) RETURNS TABLE(id uuid,tenant_id uuid,business text,operator_identity uuid,operator_name text,expires_at timestamptz)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT b.id,t.id,t.display_name,o.identity_id,o.display_name,s.expires_at FROM fsm.book_sessions s
 JOIN fsm.book_operators o ON o.identity_id=s.identity_id AND o.active
 JOIN bookkeeping_engagements b ON b.operator_identity=o.identity_id AND b.starts_on<=current_date AND (b.ends_on IS NULL OR b.ends_on>=current_date) AND b.setup_state<>'ended'
 JOIN tenants t ON t.id=b.tenant_id AND t.access_state='open' AND t.country='US' AND t.channel='direct'
 WHERE s.token_hash=credential AND s.revoked_at IS NULL AND s.expires_at>statement_timestamp()
 AND EXISTS(SELECT FROM subscriptions su WHERE su.tenant_id=t.id AND su.state='paid' AND su.valid_during @> statement_timestamp())
 AND EXISTS(SELECT FROM addon_subscriptions ad WHERE ad.tenant_id=t.id AND ad.addon='bookkeeping' AND ad.effective_during @> statement_timestamp())
 ORDER BY t.display_name,t.id
$$;
REVOKE ALL ON FUNCTION fsm.assigned_book_cases(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.assigned_book_cases(bytea) TO fsm_identity_runtime,fsm_app_runtime;
ALTER TABLE book_periods ADD COLUMN closed_operator uuid REFERENCES fsm.book_operators(identity_id);
DO $$DECLARE old_check text;BEGIN
 SELECT conname INTO STRICT old_check FROM pg_constraint WHERE conrelid='book_periods'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%closed_by IS NOT NULL%';
 EXECUTE format('ALTER TABLE book_periods DROP CONSTRAINT %I',old_check);
END $$;
ALTER TABLE book_periods ADD CHECK((state='closed')=(closed_at IS NOT NULL AND num_nonnulls(closed_by,closed_operator)=1));
ALTER TABLE bank_transactions ADD COLUMN reviewed_operator uuid REFERENCES fsm.book_operators(identity_id),
 ADD COLUMN removed_at timestamptz,ADD COLUMN needs_amendment boolean NOT NULL DEFAULT false,ADD COLUMN source_snapshot jsonb NOT NULL DEFAULT '{}';
ALTER TABLE book_reconciliations ADD COLUMN reviewed_operator uuid REFERENCES fsm.book_operators(identity_id);
ALTER TABLE book_messages ALTER author_id DROP NOT NULL,ADD COLUMN author_operator uuid REFERENCES fsm.book_operators(identity_id), ADD CHECK(num_nonnulls(author_id,author_operator)=1);
ALTER TABLE statement_exports ALTER requested_by DROP NOT NULL,ADD COLUMN requested_operator uuid REFERENCES fsm.book_operators(identity_id),ADD CHECK(num_nonnulls(requested_by,requested_operator)=1);
CREATE TABLE book_commands(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,engagement_id uuid NOT NULL,actor_identity uuid NOT NULL REFERENCES identities(id),
 hash bytea NOT NULL,result jsonb NOT NULL,occurred_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,engagement_id) REFERENCES bookkeeping_engagements(tenant_id,id));
CREATE TABLE book_bank_items(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),engagement_id uuid NOT NULL,
 mode text NOT NULL CHECK(mode IN('production','simulator')),external_item text NOT NULL,secret_envelope bytea NOT NULL,cursor text NOT NULL DEFAULT '',disconnected_at timestamptz,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,external_item),FOREIGN KEY(tenant_id,engagement_id) REFERENCES bookkeeping_engagements(tenant_id,id));
ALTER TABLE bank_feeds ADD COLUMN bank_item_id uuid,ADD COLUMN feed_type text NOT NULL DEFAULT 'depository' CHECK(feed_type IN('depository','credit')),
 ADD FOREIGN KEY(tenant_id,bank_item_id) REFERENCES book_bank_items(tenant_id,id);
CREATE TABLE book_link_challenges(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),engagement_id uuid NOT NULL,requested_by uuid NOT NULL,
 mode text NOT NULL CHECK(mode IN('production','simulator')),expires_at timestamptz NOT NULL,used_at timestamptz,PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,engagement_id) REFERENCES bookkeeping_engagements(tenant_id,id));
CREATE TABLE book_sim_changes(tenant_id uuid NOT NULL REFERENCES tenants(id),id bigint GENERATED ALWAYS AS IDENTITY,bank_item_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN('added','modified','removed','error')),payload jsonb NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,bank_item_id) REFERENCES book_bank_items(tenant_id,id));
CREATE TABLE book_report_files(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,asset_id uuid NOT NULL,bytes bytea NOT NULL CHECK(octet_length(bytes)>0),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES statement_exports(tenant_id,id),FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id));
CREATE TABLE book_matches(tenant_id uuid NOT NULL REFERENCES tenants(id),transaction_id uuid NOT NULL,entry_id uuid NOT NULL,sequence int NOT NULL,
 PRIMARY KEY(tenant_id,transaction_id),UNIQUE(tenant_id,entry_id,sequence),FOREIGN KEY(tenant_id,transaction_id) REFERENCES bank_transactions(tenant_id,id),FOREIGN KEY(tenant_id,entry_id,sequence) REFERENCES journal_lines(tenant_id,entry_id,sequence));
DO $$DECLARE rel text;BEGIN FOREACH rel IN ARRAY ARRAY['book_commands','book_bank_items','book_link_challenges','book_sim_changes','book_report_files','book_matches'] LOOP
EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',rel);EXECUTE format('GRANT SELECT,INSERT ON %I TO fsm_app_runtime',rel);
END LOOP;END $$;
GRANT USAGE ON SEQUENCE book_sim_changes_id_seq TO fsm_app_runtime;
GRANT SELECT ON bookkeeping_engagements,accounting_connections TO fsm_app_runtime;
GRANT UPDATE(setup_state,kickoff_at) ON bookkeeping_engagements TO fsm_app_runtime;
GRANT UPDATE(cursor,disconnected_at) ON book_bank_items TO fsm_app_runtime;
GRANT UPDATE(used_at) ON book_link_challenges TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON bank_feeds,bank_transactions,book_reconciliations,book_periods,book_tasks,catchup_assignments TO fsm_app_runtime;
GRANT SELECT,INSERT ON book_messages TO fsm_app_runtime;
ALTER TABLE book_link_challenges ADD COLUMN encrypted_link bytea;
ALTER TABLE book_bank_items ADD COLUMN authorized_by uuid,ADD COLUMN due_at timestamptz NOT NULL DEFAULT now(),ADD COLUMN sync_error text,
 ADD FOREIGN KEY(tenant_id,authorized_by) REFERENCES members(tenant_id,id);
GRANT UPDATE(due_at,sync_error) ON book_bank_items TO fsm_app_runtime;
GRANT UPDATE(encrypted_link) ON book_link_challenges TO fsm_app_runtime;
GRANT DELETE ON book_sim_changes TO fsm_app_runtime;
GRANT UPDATE(secret_envelope) ON book_bank_items TO fsm_app_runtime;
ALTER TABLE journal_entries ADD COLUMN book_operator uuid REFERENCES fsm.book_operators(identity_id);
ALTER TABLE book_tasks ADD COLUMN answered_by uuid,ADD FOREIGN KEY(tenant_id,answered_by) REFERENCES members(tenant_id,id);
ALTER TABLE catchup_assignments ADD COLUMN approved_by uuid, ADD FOREIGN KEY(tenant_id,approved_by) REFERENCES members(tenant_id,id);
ALTER TABLE fsm.book_operators ADD COLUMN message_phone text, ADD COLUMN phone_consent_at timestamptz,
 ADD CHECK(message_phone IS NULL OR message_phone ~ '^\+[1-9][0-9]{7,14}$');
CREATE FUNCTION fsm.book_destination(t uuid,eng uuid,to_operator boolean,ch text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT CASE WHEN to_operator THEN CASE WHEN ch='email' THEN i.email WHEN ch='sms' AND o.phone_consent_at IS NOT NULL THEN o.message_phone END
 ELSE CASE WHEN ch='email' THEN(SELECT owner.email FROM members m JOIN identities owner ON owner.id=m.identity_id WHERE m.tenant_id=t AND m.role_key='owner' AND m.state='active' ORDER BY m.id LIMIT 1) END END
 FROM bookkeeping_engagements b JOIN fsm.book_operators o ON o.identity_id=b.operator_identity AND o.active JOIN identities i ON i.id=o.identity_id
 WHERE(b.tenant_id,b.id)=(t,eng) AND t=fsm.tenant_id() AND b.setup_state<>'ended'
$$;
REVOKE ALL ON FUNCTION fsm.book_destination(uuid,uuid,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.book_destination(uuid,uuid,boolean,text) TO fsm_app_runtime,fsm_worker_runtime;
CREATE TABLE book_notice_deliveries(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,engagement_id uuid NOT NULL,recipient text NOT NULL,channel text NOT NULL CHECK(channel IN('email','sms')),to_operator boolean NOT NULL,
 attempts int NOT NULL DEFAULT 0,state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','retry','sent','failed','cancelled')),due_at timestamptz NOT NULL DEFAULT now(),provider_ref text,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES book_messages(tenant_id,id),FOREIGN KEY(tenant_id,engagement_id) REFERENCES bookkeeping_engagements(tenant_id,id)
);
ALTER TABLE book_notice_deliveries ENABLE ROW LEVEL SECURITY;ALTER TABLE book_notice_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON book_notice_deliveries AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON book_notice_deliveries USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON book_notice_deliveries TO fsm_app_runtime;
GRANT SELECT,UPDATE(state,attempts,due_at,provider_ref) ON book_notice_deliveries TO fsm_worker_runtime;
GRANT SELECT ON book_messages,bookkeeping_engagements,book_bank_items,bank_feeds,book_sim_changes,chart_accounts,bank_transactions,book_tasks TO fsm_worker_runtime;
GRANT UPDATE(cursor,sync_error,due_at) ON book_bank_items TO fsm_worker_runtime;
GRANT UPDATE(balance_minor,last_cursor) ON bank_feeds TO fsm_worker_runtime;
GRANT INSERT,UPDATE(effective_on,memo,amount_minor,suggested_category_id,confidence,model_version,source_snapshot,removed_at,needs_amendment,state) ON bank_transactions TO fsm_worker_runtime;
GRANT INSERT ON book_tasks TO fsm_worker_runtime;
CREATE TABLE book_notice_mailbox (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,channel text NOT NULL CHECK(channel IN('sms','email')),recipient text NOT NULL,subject text NOT NULL,body text NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES book_notice_deliveries(tenant_id,id)
);
ALTER TABLE book_notice_mailbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE book_notice_mailbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON book_notice_mailbox AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON book_notice_mailbox USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON book_notice_mailbox TO fsm_worker_runtime;

ALTER TABLE book_notice_deliveries ADD COLUMN delivered_at timestamptz, ADD COLUMN failure_at timestamptz;
CREATE UNIQUE INDEX book_notice_provider_ref ON book_notice_deliveries(tenant_id,provider_ref) WHERE provider_ref IS NOT NULL;
GRANT UPDATE(delivered_at,failure_at) ON book_notice_deliveries TO fsm_app_runtime;
