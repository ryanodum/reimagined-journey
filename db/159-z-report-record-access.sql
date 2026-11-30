-- Older scoped files have no captured record set and expire when their scope is rechecked.
ALTER TABLE report_export_files ADD COLUMN authorized_record_ids uuid[];
