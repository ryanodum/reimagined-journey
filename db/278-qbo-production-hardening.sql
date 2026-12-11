-- A committed lease coordinates OAuth rotation across API and worker processes.
ALTER TABLE accounting_tokens ADD COLUMN refresh_lease_until timestamptz;
