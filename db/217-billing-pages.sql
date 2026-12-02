-- DESC puts undated drafts first in the existing staff billing order.
CREATE INDEX invoices_staff_keyset ON invoices(tenant_id,(coalesce(issued_on,'infinity'::date)) DESC,number DESC,id DESC)
WHERE state IN('draft','issued','paid','written_off','void');
CREATE INDEX client_billing_choices ON clients(tenant_id,display_name,id)
WHERE archived_at IS NULL AND merged_into IS NULL;
