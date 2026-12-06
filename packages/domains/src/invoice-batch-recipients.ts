// Correlated with the invoice row `i`. Preview and send must agree about each
// contact's email preference and which service properties they may represent.
export const batchInvoiceRecipients = `
  SELECT c.id, m.normalized_value AS email, c.hub_access
  FROM contacts c
  JOIN LATERAL (
    SELECT normalized_value FROM contact_methods
    WHERE tenant_id=c.tenant_id AND contact_id=c.id AND kind='email'
    ORDER BY is_primary DESC,id LIMIT 1
  ) m ON true
  WHERE (c.tenant_id,c.client_id)=(i.tenant_id,i.client_id)
    AND coalesce(c.communication_preferences->>'billingEmail','true')<>'false'
    AND coalesce(c.communication_preferences->>'emailAllowed','true')<>'false'
    AND NOT EXISTS (SELECT FROM contact_notice_preferences n WHERE (n.tenant_id,n.contact_id)=(c.tenant_id,c.id)
      AND n.purpose='general' AND NOT n.allowed)
    AND NOT EXISTS (SELECT FROM channel_suppressions s WHERE s.tenant_id=c.tenant_id AND s.address=m.normalized_value
      AND s.channel='email' AND s.scope='all' AND s.resumed_at IS NULL)
    AND (c.billing_contact OR EXISTS (
      SELECT FROM property_contacts pc
      WHERE (pc.tenant_id,pc.contact_id)=(c.tenant_id,c.id) AND pc.billing_contact
        AND (pc.property_id=i.property_id OR EXISTS (
          SELECT FROM invoice_sources s JOIN jobs j ON (j.tenant_id,j.id)=(s.tenant_id,s.job_id)
          WHERE (s.tenant_id,s.invoice_id)=(i.tenant_id,i.id) AND j.property_id=pc.property_id
        ))
    ))
    AND fsm.invoice_property_scope(i.tenant_id,i.id,c.id)`;
