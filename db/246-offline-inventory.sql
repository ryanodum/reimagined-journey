ALTER TABLE field_sync_receipts DROP CONSTRAINT field_sync_receipts_kind_check;
ALTER TABLE field_sync_receipts ADD CONSTRAINT field_sync_receipts_kind_check
    CHECK (kind IN ('add_note','attach_media','complete_visit','save_checklist','timer_event','deduct_stock'));
