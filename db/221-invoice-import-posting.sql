CREATE OR REPLACE FUNCTION guard_journal_header() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.posted) THEN
        RAISE EXCEPTION 'sealed journals are immutable';
    END IF;
    IF TG_OP = 'INSERT' AND NEW.posted THEN
        RAISE EXCEPTION 'new entries must start open';
    END IF;
    IF TG_OP = 'UPDATE' AND (
        (OLD.tenant_id, OLD.id) IS DISTINCT FROM (NEW.tenant_id, NEW.id)
    ) THEN
        RAISE EXCEPTION 'journal identity cannot change';
    END IF;
    IF NEW.posted THEN
        -- Book close takes FOR UPDATE. A key-share reader blocks that close while allowing unrelated customer creation.
        PERFORM 1 FROM tenants WHERE id=NEW.tenant_id FOR KEY SHARE;
        IF EXISTS (SELECT 1 FROM book_periods WHERE tenant_id=NEW.tenant_id
                   AND state='closed' AND NEW.effective_on BETWEEN starts_on AND ends_on) THEN
            RAISE EXCEPTION 'accounting period closed';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM journal_lines WHERE tenant_id=NEW.tenant_id AND entry_id=NEW.id
            HAVING count(*) >= 2 AND sum(debit_minor)=sum(credit_minor)
        ) THEN RAISE EXCEPTION 'unbalanced journal'; END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE INDEX invoice_import_customer_email ON contact_methods(tenant_id,lower(normalized_value),contact_id)
WHERE kind='email';

-- Most configuration commands already lock the tenant before touching their rows.
-- Preserve that authorization boundary for direct state changes as well, including
-- an owner-initiated revoke performed by a background service.
CREATE FUNCTION fsm.lock_import_policy_change() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE account_id uuid;
BEGIN
    IF TG_TABLE_NAME='tenants' THEN account_id := OLD.id;
    ELSIF TG_OP='DELETE' THEN account_id := OLD.tenant_id;
    ELSE account_id := NEW.tenant_id;
    END IF;
    PERFORM id FROM public.tenants WHERE id=account_id FOR UPDATE;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.lock_import_policy_change() FROM PUBLIC;
CREATE TRIGGER lock_import_account_authorization BEFORE UPDATE OF access_state,policy_epoch,country,channel ON tenants
FOR EACH ROW WHEN ((OLD.access_state,OLD.policy_epoch,OLD.country,OLD.channel)
    IS DISTINCT FROM (NEW.access_state,NEW.policy_epoch,NEW.country,NEW.channel)) EXECUTE FUNCTION fsm.lock_import_policy_change();
CREATE TRIGGER lock_import_member_authorization BEFORE UPDATE OF role_key,state ON members
FOR EACH ROW WHEN ((OLD.role_key,OLD.state) IS DISTINCT FROM (NEW.role_key,NEW.state)) EXECUTE FUNCTION fsm.lock_import_policy_change();
CREATE TRIGGER lock_import_grants BEFORE INSERT OR UPDATE OR DELETE ON member_permissions
FOR EACH ROW EXECUTE FUNCTION fsm.lock_import_policy_change();
-- Subscription INSERT/UPDATE already takes FOR UPDATE in check_contract_capacity.
CREATE TRIGGER lock_import_contract_removal BEFORE DELETE ON subscriptions
FOR EACH ROW EXECUTE FUNCTION fsm.lock_import_policy_change();
