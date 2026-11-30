-- Bind external assistant scopes to one tenant, OAuth grant and authorizing member.
ALTER TABLE oauth_grants ADD UNIQUE (tenant_id,id,member_id);
ALTER TABLE assistant_grants ADD FOREIGN KEY (tenant_id,oauth_grant_id,member_id)
 REFERENCES oauth_grants(tenant_id,id,member_id);
