-- A controlled vocabulary records changes without copying private notes, contact details,
-- answers, processor references, credentials, signed documents or contents of attachments.
CREATE FUNCTION fsm.track_record_history() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
DECLARE before_row jsonb;after_row jsonb;record_row jsonb;diff jsonb='{}';field text;
        actor uuid;principal text;tenant uuid;object uuid;event text;
BEGIN
 before_row=CASE WHEN TG_OP='INSERT' THEN '{}'::jsonb ELSE to_jsonb(OLD) END;
 after_row=CASE WHEN TG_OP='DELETE' THEN '{}'::jsonb ELSE to_jsonb(NEW) END;
 record_row=CASE WHEN TG_OP='DELETE' THEN before_row ELSE after_row END;
 tenant=(record_row->>'tenant_id')::uuid;object=(record_row->>'id')::uuid;
 FOREACH field IN ARRAY string_to_array(TG_ARGV[1],',') LOOP
   IF (before_row->field) IS DISTINCT FROM (after_row->field) THEN
     diff=diff||jsonb_build_object(field,jsonb_build_object('from',before_row->field,'to',after_row->field));
   END IF;
 END LOOP;
 IF TG_OP='UPDATE' AND diff='{}' THEN RETURN NEW; END IF;
 SELECT s.member_id INTO actor FROM public.access_sessions s JOIN public.members m ON(m.tenant_id,m.id)=(s.tenant_id,s.member_id)
 WHERE s.id=nullif(current_setting('fsm.audit_session',true),'')::uuid AND s.tenant_id=tenant
 AND s.revoked_at IS NULL AND s.expires_at>statement_timestamp() AND m.state='active';
 principal=CASE WHEN actor IS NOT NULL THEN 'member' WHEN current_setting('role',true)='fsm_worker_runtime' OR session_user='fsm_core_worker' THEN 'worker'
   WHEN TG_TABLE_NAME='requests' AND record_row->>'origin'='portal' THEN 'portal' ELSE 'application' END;
 event=TG_ARGV[0]||'.'||CASE WHEN TG_OP='INSERT' THEN 'created' WHEN TG_OP='UPDATE' THEN 'updated' ELSE 'deleted' END;
 INSERT INTO public.audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
 VALUES(tenant,actor,principal,event,TG_ARGV[0],object,diff,gen_random_uuid());
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION fsm.track_record_history() FROM PUBLIC;
CREATE TRIGGER track_request_history AFTER INSERT OR UPDATE OR DELETE ON requests FOR EACH ROW
 EXECUTE FUNCTION fsm.track_record_history('request','status,summary,origin,client_id,property_id');
CREATE TRIGGER track_time_history AFTER INSERT OR UPDATE OR DELETE ON time_entries FOR EACH ROW
 EXECUTE FUNCTION fsm.track_record_history('timesheet','started_at,ended_at,approved_at,paid_at,is_payable,label_snapshot,source,job_id,version');
CREATE TRIGGER track_quote_history AFTER INSERT OR UPDATE OR DELETE ON quotes FOR EACH ROW
 EXECUTE FUNCTION fsm.track_record_history('quote','status,quote_number,revision,salesperson_id,sent_at,approved_at,converted_at,loss_reason');
CREATE TRIGGER track_invoice_history AFTER INSERT OR UPDATE OR DELETE ON invoices FOR EACH ROW
 EXECUTE FUNCTION fsm.track_record_history('invoice','state,number,issued_on,due_on,revision,subtotal_minor,discount_minor,tax_minor,total_minor,allow_customer_partial');
CREATE TRIGGER track_job_activity AFTER INSERT OR UPDATE OR DELETE ON jobs FOR EACH ROW
 EXECUTE FUNCTION fsm.track_record_history('job','status,title,job_number,closed_at');
CREATE TRIGGER track_schedule_activity AFTER INSERT OR UPDATE OR DELETE ON schedule_items FOR EACH ROW
 EXECUTE FUNCTION fsm.track_record_history('schedule','kind,title,state,local_day,starts_at,ends_at');
CREATE VIEW fsm.activity_subjects WITH(security_invoker=true) AS
 SELECT c.tenant_id,c.id,'client'::text object_type,c.display_name label,'clients'::text resource,c.id client_id,ARRAY[c.created_by] owners,NULL::uuid job_id,NULL::uuid schedule_id FROM clients c
 UNION ALL SELECT p.tenant_id,p.id,'property',coalesce(to_jsonb(p)->>'address_line','Service property'),'clients',p.client_id,ARRAY[c.created_by],NULL,NULL FROM properties p JOIN clients c ON(c.tenant_id,c.id)=(p.tenant_id,p.client_id)
 UNION ALL SELECT r.tenant_id,r.id,'request',r.summary,'requests',r.client_id,ARRAY[c.created_by],NULL,NULL FROM requests r JOIN clients c ON(c.tenant_id,c.id)=(r.tenant_id,r.client_id)
 UNION ALL SELECT q.tenant_id,q.id,'quote',q.quote_number,'quotes',q.client_id,ARRAY[coalesce(q.salesperson_id,q.created_by,c.created_by)],NULL,NULL FROM quotes q JOIN clients c ON(c.tenant_id,c.id)=(q.tenant_id,q.client_id)
 UNION ALL SELECT i.tenant_id,i.id,'invoice',i.number,'invoices',i.client_id,ARRAY[c.created_by],NULL,NULL FROM invoices i JOIN clients c ON(c.tenant_id,c.id)=(i.tenant_id,i.client_id)
 UNION ALL SELECT e.tenant_id,e.id,'timesheet',e.label_snapshot,'timesheets',NULL,ARRAY[e.member_id],e.job_id,e.schedule_item_id FROM time_entries e
 UNION ALL SELECT j.tenant_id,j.id,'job',coalesce(to_jsonb(j)->>'title',j.job_number::text),'jobs',j.client_id,ARRAY[c.created_by],j.id,NULL FROM jobs j JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id)
 UNION ALL SELECT si.tenant_id,si.id,'schedule',si.title,'schedule',NULL,ARRAY[si.created_by],NULL,si.id FROM schedule_items si
 UNION ALL SELECT m.tenant_id,m.id,'member',m.display_name,'team',NULL,ARRAY[m.id],NULL,NULL FROM members m;
GRANT SELECT ON fsm.activity_subjects,member_notification_preferences TO fsm_app_runtime;
GRANT INSERT,UPDATE ON member_notification_preferences TO fsm_app_runtime;
