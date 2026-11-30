-- Applied after the order table (numeric, then lexical migration ordering).
ALTER TABLE instant_payout_orders ALTER COLUMN provider_ref DROP NOT NULL,
 DROP CONSTRAINT instant_payout_orders_state_check,
 ADD CHECK(state IN('queued','pending','paid','failed','cancelled','reversed','needs_review')),
 ADD COLUMN retry_at timestamptz NOT NULL DEFAULT now(),ADD COLUMN tries integer NOT NULL DEFAULT 0;
GRANT UPDATE(provider_ref,retry_at,tries) ON instant_payout_orders TO fsm_worker_runtime;
CREATE INDEX instant_orders_due ON instant_payout_orders(tenant_id,retry_at,id) WHERE state='queued';
