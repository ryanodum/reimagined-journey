ALTER TABLE quote_deliveries ADD COLUMN customer_message text
  CHECK (length(customer_message) <= 6000);
GRANT UPDATE(customer_message) ON quote_deliveries TO fsm_app_runtime;
