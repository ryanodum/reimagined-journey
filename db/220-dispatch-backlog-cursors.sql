-- An opaque cursor can contain an internal dispatch rank. Derive independent
-- tenant keys so the same cursor works across restarts and API replicas.
CREATE TABLE fsm.dispatch_backlog_cipher (
  singleton boolean PRIMARY KEY CHECK (singleton),
  secret bytea NOT NULL CHECK (octet_length(secret)=32)
);
INSERT INTO fsm.dispatch_backlog_cipher VALUES (true,gen_random_bytes(32));
REVOKE ALL ON fsm.dispatch_backlog_cipher FROM PUBLIC;
CREATE FUNCTION fsm.dispatch_backlog_cursor_key() RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT public.hmac(convert_to('dispatch-backlog-v2/'||fsm.tenant_id()::text,'UTF8'),secret,'sha256')
  FROM fsm.dispatch_backlog_cipher WHERE singleton
$$;
REVOKE ALL ON FUNCTION fsm.dispatch_backlog_cursor_key() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.dispatch_backlog_cursor_key() TO fsm_app_runtime;
