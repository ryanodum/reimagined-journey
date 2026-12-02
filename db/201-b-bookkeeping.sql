ALTER TABLE book_tasks ADD COLUMN resolution_reason text;
GRANT UPDATE (state,resolved_at,resolution_reason) ON book_tasks TO fsm_worker_runtime;

-- The original bank date and the effective date of a post-close journal can differ.
ALTER TABLE bank_transactions ADD COLUMN reviewed_bank_date date;
UPDATE bank_transactions SET reviewed_bank_date = CASE
  WHEN NOT needs_amendment THEN COALESCE((source_snapshot->>'date')::date,effective_on)
  ELSE effective_on END
WHERE state IN ('posted','matched');

UPDATE book_tasks t SET state='resolved',resolved_at=now(),
 resolution_reason='The institution removed this unposted transaction.'
FROM bank_transactions b WHERE (b.tenant_id,b.id)=(t.tenant_id,t.transaction_id)
 AND b.removed_at IS NOT NULL AND b.state NOT IN ('posted','matched') AND t.state<>'resolved';

-- Old imports did not distinguish a verified reinstatement from an outstanding removal.
-- Refetch affected live feeds and replay affected local feeds to recover their actual presence.
UPDATE book_bank_items i SET cursor='',due_at=now()
WHERE disconnected_at IS NULL AND EXISTS (
 SELECT FROM bank_feeds f JOIN bank_transactions b ON (b.tenant_id,b.feed_id)=(f.tenant_id,f.id)
 WHERE (f.tenant_id,f.bank_item_id)=(i.tenant_id,i.id) AND b.removed_at IS NOT NULL AND b.reviewed_operator IS NOT NULL);

ALTER TABLE book_matches
 DROP CONSTRAINT book_matches_pkey,
 DROP CONSTRAINT book_matches_tenant_id_entry_id_sequence_key,
 ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid(),
 ADD COLUMN released_at timestamptz,
 ADD COLUMN released_by uuid REFERENCES fsm.book_operators(identity_id),
 ADD COLUMN release_reason text,
 ADD PRIMARY KEY (tenant_id,id),
 ADD CHECK (num_nonnulls(released_at,released_by,release_reason) IN (0,3));
CREATE UNIQUE INDEX book_match_active_transaction ON book_matches(tenant_id,transaction_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX book_match_active_line ON book_matches(tenant_id,entry_id,sequence) WHERE released_at IS NULL;
GRANT UPDATE (released_at,released_by,release_reason) ON book_matches TO fsm_app_runtime;
