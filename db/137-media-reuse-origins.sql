ALTER VIEW fsm.library_origins RENAME TO library_originals;
CREATE VIEW fsm.library_origins WITH(security_invoker=true) AS
 SELECT o.*,NULL::text AS original_key FROM fsm.library_originals o
 UNION ALL
 SELECT r.tenant_id,r.asset_id,'reuse:'||r.id,'note',w.kind,w.id,r.note_id,w.client_id,w.property_id,w.title,w.search_title,n.author_id,r.origin_key
 FROM media_library_reuses r JOIN fsm.library_originals original ON (original.tenant_id,original.asset_id,original.origin_key)=(r.tenant_id,r.asset_id,r.origin_key)
 JOIN field_notes n ON(n.tenant_id,n.id)=(r.tenant_id,r.note_id)
 JOIN note_links l ON(l.tenant_id,l.note_id,l.record_kind,l.record_id)=(r.tenant_id,r.note_id,r.target_kind,r.target_id)
 JOIN fsm.library_work_records w ON (w.tenant_id,w.kind,w.id,w.client_id)=(r.tenant_id,r.target_kind,r.target_id,r.client_id);
GRANT SELECT ON fsm.library_originals,fsm.library_origins TO fsm_app_runtime,fsm_worker_runtime;
