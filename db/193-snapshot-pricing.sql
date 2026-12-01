-- Older captures recorded the values but did not persist proof of per-invoice price authorization.
-- Preserve the immutable data and expose only its nonmonetary fields to these downloads.
ALTER TABLE developer_snapshots ADD COLUMN pricing_projection_verified boolean NOT NULL DEFAULT false;
