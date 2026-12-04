import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, Client } from 'pg';
/** Day-relative disposable fixture shared by Expo and the PostgreSQL E2E. */
export async function seedFieldDay(db: Pool | PoolClient | Client, tenant: string) {
  const member = (
    await db.query<{ id: string }>(
      "SELECT id FROM members WHERE tenant_id=$1 AND role_key='owner' LIMIT 1",
      [tenant]
    )
  ).rows[0].id;
  const existing = (
    await db.query<{ id: string; client_id: string }>(
      'SELECT id,client_id FROM properties WHERE tenant_id=$1 ORDER BY id LIMIT 1',
      [tenant]
    )
  ).rows[0];
  let property = existing?.id,
    client = existing?.client_id;
  if (!existing) {
    client = randomUUID();
    property = randomUUID();
    await db.query(
      "INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Field test client','person')",
      [tenant, client]
    );
    await db.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,region,country_code) VALUES($1,$2,$3,'18 Orchard Lane','Burlington','VT','US')",
      [tenant, property, client]
    );
  }
  await db.query('UPDATE properties SET location=ST_SetSRID(ST_MakePoint(-73.211,44.478),4326)::geography,pin_adjusted=true WHERE tenant_id=$1 AND id=$2',[tenant,property]);
  const job = randomUUID();
  await db.query(
    `INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,instructions,status,currency)
 SELECT $1,$2,$3,$4,coalesce(max(job_number),0)+1,'one_off','Field day work','Check the irrigation valves at the service entrance.','active','USD' FROM jobs WHERE tenant_id=$1`,
    [tenant, job, client, property]
  );
  const localized = (
    await db.query<{ label: string; timezone: string }>(
      'SELECT timezone,(now() AT TIME ZONE timezone)::date::text AS label FROM tenants WHERE id=$1',
      [tenant]
    )
  ).rows[0];
  const requestId=randomUUID(),assessmentId=randomUUID(),assessmentSlot=randomUUID();
  await db.query("INSERT INTO requests(tenant_id,id,client_id,property_id,origin,status,summary,submission_key,recorded_by) VALUES($1,$2,$3,$4,'staff','scheduled','Field survey',$5,$6)",[tenant,requestId,client,property,'demo-field-'+requestId,member]);
  await db.query("INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,duration_minutes,tzid,state) VALUES($1,$2,'assessment','Field survey',$3,$4,45,$5,'open')",[tenant,assessmentSlot,property,localized.label,localized.timezone]);
  await db.query("INSERT INTO assessments(tenant_id,id,request_id,schedule_item_id,assigned_to,status) VALUES($1,$2,$3,$4,$5,'scheduled')",[tenant,assessmentId,requestId,assessmentSlot,member]);
  await db.query("INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)",[tenant,assessmentSlot,member]);
  async function visit(title: string, slot: number, offset: number, assigned: boolean) {
    const item = randomUUID(),
      id = randomUUID();
    await db.query(
      `INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,duration_minutes,tzid,state)
  VALUES($1,$2,'visit',$3,$4,$5::date+$6::int,60,$7,'open')`,
      [tenant, item, title, property, localized.label, offset, localized.timezone]
    );
    await db.query(
      'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,$5)',
      [tenant, id, job, item, slot]
    );
    if (assigned)
      await db.query(
        'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
        [tenant, item, member]
      );
    return { id, item };
  }
  const today = await visit('Irrigation field inspection', 1, 0, true);
  const changed = await visit('Valve follow-up', 2, 0, true);
  const tomorrow = await visit('Tomorrow’s inspection', 3, 1, true);
  const other = await visit('Other crew inspection', 4, 0, false);
  const template = randomUUID(),
    version = randomUUID(),
    checklist = randomUUID(),
    question = randomUUID(),
    photoQuestion = randomUUID();
  await db.query(
    `INSERT INTO checklist_templates(tenant_id,id,name,template_slot) SELECT $1,$2,'Valve inspection',coalesce(max(template_slot),0)+1 FROM checklist_templates WHERE tenant_id=$1`,
    [tenant, template]
  );
  await db.query(
    'INSERT INTO checklist_versions(tenant_id,id,template_id,revision,published_at) VALUES($1,$2,$3,1,now())',
    [tenant, version, template]
  );
  await db.query(
    `INSERT INTO checklist_questions(tenant_id,id,version_id,section_title,position,question_type,prompt,required) VALUES
 ($1,$2,$3,'Inspection',1,'text','Valve condition',true),($1,$4,$3,'Inspection',2,'photo','Valve photo',false)`,
    [tenant, question, version, photoQuestion]
  );
  await db.query(
    `INSERT INTO checklist_instances(tenant_id,id,version_id,job_id,schedule_item_id) VALUES($1,$2,$3,$4,$5)`,
    [tenant, checklist, version, job, today.item]
  );
  await db.query(
    `INSERT INTO labor_rates(tenant_id,member_id,effective_at,hourly_minor,currency) VALUES($1,$2,now()-interval '2 days',2400,'USD') ON CONFLICT DO NOTHING`,
    [tenant, member]
  );
  if (process.env.FSM_SEED_LEGACY_VISIT_TIMER === 'true') {
    // Disposable upgrade fixture for a state that today's completion command refuses.
    await db.query(
      "UPDATE schedule_items SET state='completed',version=version+1 WHERE tenant_id=$1 AND id=$2",
      [tenant, changed.item]
    );
    await db.query(
      'UPDATE visits SET completed_at=now(),completed_by=$3 WHERE tenant_id=$1 AND id=$2',
      [tenant, changed.id, member]
    );
    await db.query(
      "INSERT INTO time_categories(tenant_id,code,label,is_payable) VALUES($1,'visit','Visit',true) ON CONFLICT (tenant_id,code) DO NOTHING",
      [tenant]
    );
    await db.query(
      `INSERT INTO time_entries(tenant_id,member_id,job_id,schedule_item_id,category_id,label_snapshot,is_payable,source,started_at,currency)
      SELECT $1,$2,$3,$4,id,'Visit',true,'timer',now()-interval '5 minutes','USD' FROM time_categories WHERE tenant_id=$1 AND code='visit'`,
      [tenant, member, job, changed.item]
    );
  }
  return {
    tenant,
    member,
    client,
    property,
    job,
    today,
    changed,
    tomorrow,
    other,
    checklist,
    question,
    photoQuestion,
  };
}
