-- NULL identifies snapshots generated before per-record provenance was available.
ALTER TABLE report_snapshots ADD COLUMN record_provenance jsonb CHECK(record_provenance IS NULL OR jsonb_typeof(record_provenance)='object');
