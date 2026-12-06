ALTER TABLE campaign_matches ADD COLUMN run_id uuid,
  ADD FOREIGN KEY (tenant_id, run_id) REFERENCES campaign_runs(tenant_id, id);

-- Reconnect existing automated runs to the source event used in their idempotency key.
UPDATE campaign_matches m SET run_id=r.id
FROM campaign_triggers t, campaign_runs r
WHERE (t.tenant_id,t.id)=(m.tenant_id,m.trigger_id)
  AND (r.tenant_id,r.campaign_id)=(t.tenant_id,t.campaign_id)
  AND r.automated AND m.state='queued'
  AND r.command_key=(m.trigger_id::text || '/' || m.source_id::text);

CREATE UNIQUE INDEX campaign_match_run ON campaign_matches(tenant_id,run_id) WHERE run_id IS NOT NULL;
