-- Verified provider movements retain their original date if a later close changes the posting date.
ALTER TABLE journal_entries
  ADD COLUMN source_effective_on date,
  ADD CHECK (source_effective_on IS NULL OR source_effective_on <= effective_on);
