-- The quote row has already passed the caller's update policy. Only its AFTER
-- UPDATE trigger may publish this event. Keep the worker's outbox policy intact.
REVOKE EXECUTE ON FUNCTION fsm.emit_quote_archived() FROM PUBLIC, fsm_worker_runtime, fsm_app_runtime;
ALTER FUNCTION fsm.emit_quote_archived() SECURITY DEFINER;
