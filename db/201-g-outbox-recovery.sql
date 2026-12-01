ALTER TABLE outbox_events ADD COLUMN invalid_delivery_attempts integer NOT NULL DEFAULT 0
  CHECK (invalid_delivery_attempts >= 0);
GRANT UPDATE (invalid_delivery_attempts) ON outbox_events TO fsm_worker_runtime;

UPDATE outbox_events SET invalid_delivery_attempts=least(attempt_count,8)
WHERE topic='identity.member.deactivated' AND last_error_code='unsupported_event';

-- Earlier relay versions exhausted the poison-message budget on infrastructure failures.
UPDATE outbox_events e SET dead_at=NULL, lease_until=NULL, next_attempt_at=now()
WHERE e.topic='identity.member.deactivated' AND e.dead_at IS NOT NULL
  AND e.last_error_code IN ('queue_unavailable','consumer_failed')
  AND NOT EXISTS (SELECT FROM consumer_receipts r WHERE r.tenant_id=e.tenant_id
    AND r.event_id=e.id AND r.consumer='connectors.cancelRevokedJobs.v1');
