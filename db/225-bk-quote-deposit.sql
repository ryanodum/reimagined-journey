ALTER TABLE invoice_sim_intents ALTER COLUMN invoice_id DROP NOT NULL,
 ADD COLUMN quote_id uuid,
 ADD FOREIGN KEY (tenant_id,quote_id) REFERENCES quotes(tenant_id,id),
 ADD CHECK (num_nonnulls(invoice_id,quote_id)=1);

ALTER TABLE payment_attempts ADD CHECK (
    reservation_kind IS DISTINCT FROM 'customer' OR quote_id IS NULL
    OR (invoice_id IS NULL AND tip_minor=0 AND channel IN ('card','ach'))
);
CREATE UNIQUE INDEX active_quote_deposit_attempt ON payment_attempts(tenant_id,quote_id)
 WHERE quote_id IS NOT NULL AND reservation_kind='customer' AND state IN ('created','requires_action','processing');


CREATE INDEX quote_deposit_credits ON client_credits(tenant_id,quote_id) WHERE quote_id IS NOT NULL AND kind='deposit';
