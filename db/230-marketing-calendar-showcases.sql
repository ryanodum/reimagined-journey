CREATE INDEX marketing_activity_showcase ON marketing_activities(tenant_id,showcase_id)
  WHERE showcase_id IS NOT NULL;
