-- The setup checklist reads mobile session metadata under the existing tenant policy.
GRANT SELECT (device_ref, refresh_expires_at) ON public.access_sessions TO fsm_app_runtime;
