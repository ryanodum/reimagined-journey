CREATE INDEX payouts_bank_feed_candidate ON payouts(tenant_id,currency,net_minor,arrival_on)
  WHERE state='paid';
