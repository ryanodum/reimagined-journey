-- Retain the institution's original category so replay never depends on
-- obtaining the same inference a second time.
ALTER TABLE bank_transactions ADD COLUMN auto_source_category text;
GRANT UPDATE (approved_category_id,entry_id,reviewed_bank_date,auto_source_category) ON bank_transactions TO fsm_worker_runtime;

-- Process previously imported suggestions at the next successful feed refresh.
UPDATE book_bank_items i SET due_at=now()
WHERE i.disconnected_at IS NULL AND EXISTS (
    SELECT FROM bank_feeds f JOIN bank_transactions b ON (b.tenant_id,b.feed_id)=(f.tenant_id,f.id)
    WHERE (f.tenant_id,f.bank_item_id)=(i.tenant_id,i.id) AND f.disconnected_at IS NULL
      AND b.removed_at IS NULL AND b.state IN ('suggested','imported')
);
