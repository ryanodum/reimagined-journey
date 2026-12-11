import { uploadDriver, readStoredObject, type StoredObject } from './media-storage.ts';
import {randomUUID,createHash} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import sharp from 'sharp';
import { sendHubNotification } from './client-hub-mail.ts';
import { saveBrandLogo } from './brand-logo.ts';
import {validateHeif} from './intake-heif.ts';
import type {TeamActor} from './team.ts';
import {digest,integer,invalid,uuid,validatePublication,normalizePostalCodes,validateSubmission,IntakeError} from './intake-validation.ts';
import type {IntakePage,PublishFormInput,SubmissionInput,StoredPhoto} from './intake-validation.ts';
import {clientDetail,findIntakeDuplicateIds,normalizeContactMethod} from './crm.ts';
import {bookingAreaEligibility,submitBooking,convertBookingRequest,visibleFormServiceSnapshot,lockSelectedFormServices} from './booking.ts';
export {IntakeError};
export type {PublishFormInput,SubmissionInput};

export interface PublishedIntake {
  tenantId:string;id:string;name:string;businessName:string;country?:string;contact?:string|null;version:number;bookingType:PublishFormInput['bookingType'];
  logoAssetId?:string|null;accentColor:string;timezone:string;approvalRequired:boolean;pages:IntakePage[];
  services:{id:string;name:string;description:string|null;durationMinutes:number;quantityAllowed:boolean;unitPriceMinor:string;currency:string}[];
}
type PublishedKey={formId:string;version:number;token:string};
type ReceiptService={name:string;quantity:number;unitPriceMinor:string;unitDurationMinutes:number;currency:string};
type Receipt={requestId:string;receiptToken:string;status:string;services?:ReceiptService[];booking?:Awaited<ReturnType<typeof submitBooking>>};
type Scope='all'|'assigned'|'own'|'crew';

async function staffScope(db:PoolClient,actor:TeamActor,resource:string,action:string,admin=false):Promise<Scope> {
  const row=(await db.query<{scope:Scope|null}>(
    `SELECT CASE WHEN p.effect='deny' THEN NULL WHEN p.effect='allow' THEN p.scope ELSE r.scope END AS scope
      FROM members m JOIN tenants t ON t.id=m.tenant_id
      LEFT JOIN role_capabilities r ON (r.role_key,r.capability,r.action)=(m.role_key,$4,$5)
      LEFT JOIN member_permissions p ON (p.tenant_id,p.member_id,p.capability,p.action)=(m.tenant_id,m.id,$4,$5)
      WHERE m.tenant_id=$1 AND m.tenant_id=fsm.tenant_id() AND m.id=$2 AND m.state='active'
      AND t.access_state='open' AND fsm.domain_credential_permits(m.tenant_id,m.id,$3,$4,$5)
      AND (NOT $6::boolean OR m.role_key IN ('admin','owner'))
      AND EXISTS(SELECT 1 FROM subscriptions z WHERE z.tenant_id=t.id AND z.state IN ('trial','paid') AND z.valid_during @> statement_timestamp())
      FOR SHARE OF m`,[actor.tenantId,actor.memberId,actor.sessionId,resource,action,admin])).rows[0];
  if(!row?.scope)throw new IntakeError('FORBIDDEN','This operation requires an active authorized member.');
  return row.scope;
}
async function tenantLock(db:PoolClient,t:string) {
  if(!(await db.query('SELECT id FROM tenants WHERE id=$1 AND id=fsm.tenant_id() FOR UPDATE',[t])).rowCount)
    throw new IntakeError('FORBIDDEN','Account unavailable.');
}
export async function publishIntakeForm(db:PoolClient,actor:TeamActor,input:PublishFormInput):Promise<PublishedKey> {
  validatePublication(input);
  const t=actor.tenantId;
  await tenantLock(db,t);await staffScope(db,actor,'settings','configure',true);
  const hash=digest(input);
  const prior=(await db.query<{member_id:string;input_digest:Buffer;result:PublishedKey}>(
    'SELECT member_id,input_digest,result FROM intake_publications WHERE tenant_id=$1 AND id=$2',[t,input.commandId])).rows[0];
  if(prior){if(prior.member_id!==actor.memberId||!prior.input_digest.equals(hash))throw new IntakeError('CONFLICT','Publication command already used.');return prior.result;}
  const id=input.formId??randomUUID();
  const current=(await db.query<{version:number;logo_asset_id:string|null;allowed_postal_codes:string[]|null;radius:PublishFormInput['serviceRadius']}>(`SELECT f.version,f.logo_asset_id,f.allowed_postal_codes,
    CASE WHEN f.service_radius_miles IS NOT NULL THEN v.editor_definition->'serviceRadius' END AS radius
    FROM booking_forms f LEFT JOIN booking_form_versions v ON (v.tenant_id,v.form_id,v.version)=(f.tenant_id,f.id,f.version)
    WHERE f.tenant_id=$1 AND f.id=$2 FOR UPDATE OF f`,[t,id])).rows[0];
  if(input.formId && (!current || current.version!==input.expectedVersion))throw new IntakeError('CONFLICT','Form revision has changed.');
  const version=(current?.version??0)+1;
  if(!(await db.query('SELECT FROM pg_timezone_names WHERE name=$1',[input.timezone])).rowCount)invalid('Unknown IANA timezone.');
  const selected=input.serviceIds??[];
  const sv=await db.query(`SELECT s.id,c.name,c.description,s.duration_minutes AS "durationMinutes",s.quantity_allowed AS "quantityAllowed",
      c.unit_price_minor::text AS "unitPriceMinor",c.currency FROM services s JOIN catalog_items c
      ON (s.tenant_id,s.catalog_item_id)=(c.tenant_id,c.id) WHERE s.tenant_id=$1 AND s.id=ANY($2::uuid[])
      AND s.published AND c.archived_at IS NULL ORDER BY array_position($2::uuid[],s.id)`,[t,selected]);
  if(sv.rowCount!==selected.length)invalid('A selected service is unavailable.');
  if(input.bookingType==='service'&&!selected.length)invalid('Publish at least one bookable service.');
  if(input.isDefault)await db.query('UPDATE booking_forms SET is_default=false WHERE tenant_id=$1 AND is_default AND id<>$2',[t,id]);
  const logoAssetId=input.logoUpload===undefined?(current?.logo_asset_id??null):input.logoUpload===null?null:await saveBrandLogo(db,t,actor.memberId,input.logoUpload);
  const color=input.accentColor??'#24533B';
  const allowedPostalCodes = input.allowedPostalCodes === undefined ? current?.allowed_postal_codes ?? [] : normalizePostalCodes(input.allowedPostalCodes);
  const radius = input.serviceArea ? null : input.serviceRadius === undefined ? current?.radius : input.serviceRadius;
  const params=[t,id,input.name.trim(),input.slug,input.bookingType,input.approvalRequired??true,input.isDefault??false,input.visibleInHub??false,color,input.timezone,input.leadMinutes??0,input.slotIntervalMinutes??15,input.serviceArea?JSON.stringify(input.serviceArea):null,version,logoAssetId,allowedPostalCodes,radius?.miles,radius?.latitude,radius?.longitude];
  try {
    await db.query(`INSERT INTO booking_forms(tenant_id,id,name,slug,booking_type,approval_required,is_default,visible_in_hub,accent_color,timezone,
      lead_minutes,slot_interval_minutes,service_area,version,status,logo_asset_id,allowed_postal_codes,service_radius_miles,service_center_lat,service_center_lng)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,CASE WHEN $17::numeric IS NULL
        THEN ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($13::text),4326))
        ELSE fsm.booking_radius_polygon($18,$19,$17::double precision)
        END,$14,'published',$15,$16,CASE WHEN $17::numeric IS NOT NULL THEN greatest(0.01,$17) END,$18,$19)
      ON CONFLICT(tenant_id,id) DO UPDATE SET name=EXCLUDED.name,slug=EXCLUDED.slug,booking_type=EXCLUDED.booking_type,
       approval_required=EXCLUDED.approval_required,is_default=EXCLUDED.is_default,visible_in_hub=EXCLUDED.visible_in_hub,
       accent_color=EXCLUDED.accent_color,logo_asset_id=EXCLUDED.logo_asset_id,timezone=EXCLUDED.timezone,lead_minutes=EXCLUDED.lead_minutes,
       slot_interval_minutes=EXCLUDED.slot_interval_minutes,service_area=EXCLUDED.service_area,
       service_radius_miles=EXCLUDED.service_radius_miles,service_center_lat=EXCLUDED.service_center_lat,service_center_lng=EXCLUDED.service_center_lng,allowed_postal_codes=EXCLUDED.allowed_postal_codes,version=EXCLUDED.version,status='published'`,params);
  }catch(err){if(err instanceof Error && 'code' in err && err.code==='23505')throw new IntakeError('CONFLICT','This URL slug is already used.');if(err instanceof Error && 'code' in err && ['23514','XX000','22023'].includes(String(err.code)))invalid('Invalid service area geometry.');throw err;}
  if(current){
    await db.query('DELETE FROM booking_questions WHERE tenant_id=$1 AND page_id IN(SELECT id FROM booking_pages WHERE tenant_id=$1 AND form_id=$2)',[t,id]);
    for(const table of ['booking_pages','booking_form_services','booking_work_windows'])await db.query(`DELETE FROM ${table} WHERE tenant_id=$1 AND form_id=$2`,[t,id]);
  }
  for(const [i,page] of input.pages.entries()){
    const pageId=randomUUID();
    await db.query('INSERT INTO booking_pages(tenant_id,id,form_id,position,heading) VALUES($1,$2,$3,$4,$5)',[t,pageId,id,i,page.heading]);
    for(const [j,q] of page.questions.entries())await db.query(
      'INSERT INTO booking_questions(tenant_id,id,page_id,position,label,kind,required,choices) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [t,q.id,pageId,j,q.label,q.kind,q.required??false,q.choices??null]);
  }
  await db.query('INSERT INTO booking_form_services(tenant_id,form_id,service_id) SELECT $1,$2,id FROM unnest($3::uuid[]) ids(id)',[t,id,selected]);
  for(const w of input.workWindows??[]){
    if(!(await db.query(`INSERT INTO booking_work_windows(tenant_id,form_id,member_id,iso_weekday,local_start,local_end)
      SELECT $1,$2,id,$4,$5,$6 FROM members WHERE tenant_id=$1 AND id=$3 AND state='active'`,[t,id,w.memberId,w.isoWeekday,w.localStart,w.localEnd])).rowCount)invalid('A selected worker is inactive.');
  }
  const definition={logoAssetId,name:input.name.trim(),bookingType:input.bookingType,approvalRequired:input.approvalRequired??true,timezone:input.timezone,accentColor:color,
    pages:input.pages,services:sv.rows};
  const {commandId:_command,formId:_form,expectedVersion:_previous,logoUpload:_source,...editorDefinition}=input;
  await db.query('INSERT INTO booking_form_versions(tenant_id,form_id,version,definition,editor_definition) VALUES($1,$2,$3,$4,$5)',[t,id,version,definition,{...editorDefinition,allowedPostalCodes,serviceRadius:radius??null}]);
  const {public_token:token}=(await db.query('INSERT INTO intake_links(tenant_id,form_id) VALUES($1,$2) ON CONFLICT(tenant_id,form_id) DO UPDATE SET form_id=EXCLUDED.form_id RETURNING public_token',[t,id])).rows[0];
  const result={formId:id,version,token};
  await db.query('INSERT INTO intake_publications(tenant_id,id,member_id,input_digest,result) VALUES($1,$2,$3,$4,$5)',[t,input.commandId,actor.memberId,hash,result]);
  await db.query(`INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
    VALUES($1,$2,'member','form.published','booking_form',$3,$4,$5)`,[t,actor.memberId,id,{version},input.commandId]);
  return result;
}
export async function withPublishedIntake<T>(pool:Pool,token:string,callback:(db:PoolClient,form:PublishedIntake)=>Promise<T>,readOnly=false):Promise<T> {
  if(typeof token!=='string'||!/^[0-9a-f]{64}$/.test(token))throw new IntakeError('NOT_FOUND','Form unavailable.');
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    const link=(await db.query<{tenant_id:string;form_id:string}>('SELECT * FROM fsm.lookup_published_form($1)',[token])).rows[0];
    if(!link)throw new IntakeError('NOT_FOUND','Form unavailable.');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[link.tenant_id]);
    if(!readOnly)await tenantLock(db,link.tenant_id);
    const live=(await db.query(`SELECT f.version,jsonb_set(v.definition,'{services}',${visibleFormServiceSnapshot}) definition,coalesce(p.public_business_name,t.display_name) AS business,t.country,
      coalesce(p.public_contact,c.office_phone,c.company_reply_email) contact FROM booking_forms f
      JOIN booking_form_versions v ON(v.tenant_id,v.form_id,v.version)=(f.tenant_id,f.id,f.version)
      JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id) JOIN tenants t ON t.id=f.tenant_id
      LEFT JOIN portal_settings p ON p.tenant_id=t.id LEFT JOIN communication_settings c ON c.tenant_id=t.id
      WHERE f.tenant_id=$1 AND f.id=$2 AND l.public_token=$3 AND f.status='published' AND t.access_state='open'
      AND EXISTS(SELECT 1 FROM subscriptions s WHERE s.tenant_id=f.tenant_id AND s.state IN ('trial','paid') AND s.valid_during @> statement_timestamp())
      FOR SHARE OF f`,[link.tenant_id,link.form_id,token])).rows[0];
    if(!live)throw new IntakeError('NOT_FOUND','Form unavailable.');
    const result=await callback(db,{...live.definition,id:link.form_id,tenantId:link.tenant_id,businessName:live.business,country:live.country,contact:live.contact,version:live.version});
    await db.query('COMMIT');return result;
  }catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}
}
export function getPublishedForm(pool:Pool,token:string) {
  return withPublishedIntake(pool,token,async(_db,{tenantId:_,...publicForm})=>publicForm,true);
}
export async function receiptServices(db:PoolClient,tenant:string,requestId:string):Promise<ReceiptService[]> {
  return (await db.query<ReceiptService>(`SELECT coalesce(rs.service_name,snap.line->>'name','Service') AS name,rs.quantity,
    rs.unit_price_minor::text AS "unitPriceMinor",rs.unit_duration_minutes AS "unitDurationMinutes",rs.currency
    FROM requested_services rs JOIN requests r ON (r.tenant_id,r.id)=(rs.tenant_id,rs.request_id)
    LEFT JOIN booking_form_versions v ON (v.tenant_id,v.form_id,v.version)=(r.tenant_id,r.form_id,r.form_version)
    LEFT JOIN LATERAL (SELECT line,position FROM jsonb_array_elements(v.definition->'services') WITH ORDINALITY x(line,position)
      WHERE x.line->>'id'=rs.service_id::text LIMIT 1) snap ON true
    WHERE rs.tenant_id=$1 AND rs.request_id=$2 ORDER BY snap.position NULLS LAST,rs.service_id`,[tenant,requestId])).rows;
}
export async function requireIntakeReceipt(db:PoolClient,form:PublishedIntake,requestId:string,receiptToken:string) {
  const row=(await db.query<{clientId:string;propertyId:string;status:string}>(`SELECT r.client_id AS "clientId",r.property_id AS "propertyId",r.status
    FROM requests r JOIN intake_submissions s ON (s.tenant_id,s.request_id)=(r.tenant_id,r.id)
    WHERE r.tenant_id=$1 AND s.form_id=$2 AND r.id=$3 AND s.receipt_token=$4`,[form.tenantId,form.id,uuid(requestId),receiptToken])).rows[0];
  if(!row)throw new IntakeError('NOT_FOUND','Booking receipt unavailable.');
  return row;
}
export async function decodeIntakePhoto(photo:Pick<StoredPhoto,'mimeType'|'bytes'>):Promise<void> {
  try {
    // Decode the complete image before allowing retrieval. Bound expanded pixel memory independently of upload bytes.
    if(photo.mimeType==='image/heif'||photo.mimeType==='image/heic')await validateHeif(photo.bytes);
    else await sharp(photo.bytes,{failOn:'error',limitInputPixels:64000000}).stats();
  } catch { invalid('The photo could not be decoded. Use a supported image without corruption.'); }
}
export function submissionDigest(input: SubmissionInput) {
  const { turnstileToken: _token, ...content } = input;
  return digest({
    ...content,
    photos: input.photos?.map((p) => ({
      questionId: p.questionId,
      name: p.name,
      mimeType: p.mimeType,
      encodedDigest: createHash('sha256').update(p.base64).digest('hex')
    }))
  });
}
export async function prepareSubmission(input: SubmissionInput, pages: IntakePage[]) {
  const photos = validateSubmission(input, pages);
  for (const photo of photos) await decodeIntakePhoto(photo);
  return photos;
}
export async function intakeEligibility(
  db: PoolClient,
  form: PublishedIntake,
  input: SubmissionInput,
  hash: Buffer
) {
  const t = form.tenantId,
    key = uuid(input.submissionKey);
  const prior = (
    await db.query<{ input_digest: Buffer; result: Receipt }>(
      'SELECT input_digest,result FROM intake_submissions WHERE tenant_id=$1 AND form_id=$2 AND submission_key=$3',
      [t, form.id, key]
    )
  ).rows[0];
  if (prior) {
    if (!prior.input_digest.equals(hash)) throw new IntakeError('CONFLICT', 'Submission key already used.');
    if (!prior.result.services && input.services?.length)
      return { ...prior.result, services: await receiptServices(db, t, prior.result.requestId) };
    return prior.result;
  }
  if (form.version !== input.version)
    throw new IntakeError('CONFLICT', 'This form has changed. Reload its current version.');
  if (!input.address) invalid('Enter a service address.');
  if (!(await bookingAreaEligibility(db, t, { formId: form.id, ...input.address })))
    throw new IntakeError('OUTSIDE_AREA', 'Address is outside the service area.');
}
export async function submitIntake(pool: Pool, token: string, input: SubmissionInput,
  admitCreation?: (formId:string)=>Promise<void>): Promise<Receipt> {
  const hash = submissionDigest(input);
  const snapshot = await withPublishedIntake(
    pool,
    token,
    async (db, form) => ({
      form,
      prior: await intakeEligibility(db, form, input, hash)
    }),
    true
  );
  if (snapshot.prior) return snapshot.prior;
  if (admitCreation) await admitCreation(snapshot.form.id);
  const photos = await prepareSubmission(input, snapshot.form.pages);
  return withPublishedIntake(pool, token, (db, form) => submitPublishedIntake(db, form, input, hash, photos));
}
async function notifyIntake(db: PoolClient, form: PublishedIntake, input: SubmissionInput, receipt: Receipt, contact: string, email: string) {
  const { address } = input;
  const booking = receipt.booking;
  const details = [input.summary.trim(), receipt.services?.map(s => s.quantity + ' × ' + s.name).join(', '),
    [address.line,address.city,address.region,address.postalCode,address.country].filter(Boolean).join(', ')];
  if (booking?.startsAt && booking.endsAt) {
    const format = new Intl.DateTimeFormat('en-US', {dateStyle:'medium',timeStyle:'short',timeZone:form.timezone});
    details.push(format.formatRange(new Date(booking.startsAt), new Date(booking.endsAt)) + ' (' + form.timezone + ')');
  }
  if (booking?.status === 'pending_assessment') details.push('This assessment is awaiting approval.');
  details.push('Reference: ' + receipt.requestId);
  const summary = details.filter(Boolean).join('\n');
  const recipients = await db.query<{email:string}>(`SELECT DISTINCT lower(trim(email)) AS email FROM (
    SELECT fsm.notice_member_address(id) AS email FROM members WHERE tenant_id=$1 AND state='active' AND role_key IN ('owner','admin')
    UNION ALL SELECT company_reply_email FROM communication_settings WHERE tenant_id=$1
  ) addresses WHERE trim(email)<>''`, [form.tenantId]);
  for (const owner of recipients.rows) {
    await sendHubNotification(db, form.tenantId, null, {recipient:owner.email,
      subject:booking ? 'New online booking' : 'New service request', body:input.name.trim() + '\n' + summary});
  }
  await sendHubNotification(db, form.tenantId, contact, {recipient:email,
    subject:form.businessName + (booking ? ' booking confirmation' : ' request confirmation'),
    body:form.businessName + ' received your ' + (booking ? 'booking' : 'service request') + '.\n' + summary});
  await db.query(`INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
    SELECT s.tenant_id,'field_lead','field_device_request',gen_random_uuid(),1,
      jsonb_build_object('requestId',$2::uuid,'memberId',s.member_id,'deviceId',s.device_id,'revision',s.revision),$2::uuid
    FROM field_push_subscriptions s JOIN members m ON (m.tenant_id,m.id)=(s.tenant_id,s.member_id)
    JOIN field_devices d ON (d.tenant_id,d.id,d.member_id)=(s.tenant_id,s.device_id,s.member_id)
    JOIN access_sessions a ON (a.tenant_id,a.id,a.member_id)=(s.tenant_id,s.session_id,s.member_id)
    WHERE s.tenant_id=$1 AND s.enabled AND m.state='active' AND m.role_key IN ('owner','admin')
      AND d.revoked_at IS NULL AND a.revoked_at IS NULL AND a.expires_at>now() ON CONFLICT DO NOTHING`, [form.tenantId,receipt.requestId]);
}
export async function submitPublishedIntake(db:PoolClient,form:PublishedIntake,input:SubmissionInput,hash:Buffer,photos:StoredPhoto[]):Promise<Receipt>{
    await tenantLock(db,form.tenantId);
    const t=form.tenantId,key=uuid(input.submissionKey);
    const prior=await intakeEligibility(db,form,input,hash);
    if(prior)return prior;
    let referrer:string|null=null;
    if(input.referralCode) {
      const found=(await db.query<{id:string}>(`SELECT r.id FROM hub_referral_links r JOIN portal_settings p ON p.tenant_id=r.tenant_id AND p.show_referrals
        JOIN clients c ON (c.tenant_id,c.id)=(r.tenant_id,r.client_id) AND c.archived_at IS NULL
        WHERE r.tenant_id=$1 AND r.opaque_code=$2`,[t,input.referralCode])).rows[0];
      if(!found)invalid('Invalid referral link.');
      referrer=found.id;
    }
    if(form.bookingType==='request'&&input.booking)invalid('A request-only form cannot reserve time.');
    if(form.bookingType!=='request'&&!input.booking)invalid('Choose an appointment time.');
    const addr=input.address;
    const choices=input.services??[];
    if(!Array.isArray(choices)||choices.length>100||new Set(choices.map(c=>c.serviceId)).size!==choices.length)invalid('Invalid services.');
    if(form.bookingType==='service'&&!choices.length)invalid('Choose a service.');
    const selections=choices.map(c=>{
      const service=form.services.find(s=>s.id===uuid(c.serviceId));if(!service)invalid('A selected service is no longer available. Choose another service.');
      return {service,quantity:integer(c.quantity,1,service.quantityAllowed?10000:1,'service quantity')};
    });
    if(!input.booking)await lockSelectedFormServices(db,t,form.id,selections.map(({service})=>service.id));
    const email=normalizeContactMethod('email',input.email),phone=input.phone?normalizeContactMethod('phone',input.phone):undefined;
    const candidates=await findIntakeDuplicateIds(db,t,{email,phone});
    const clientId=randomUUID(),propertyId=randomUUID(),contactId=randomUUID(),requestId=randomUUID();
    await db.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,$3,'person')",[t,clientId,input.name.trim()]);
    await db.query('INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,$4)',[t,contactId,clientId,input.name.trim()]);
    for(const [kind,value] of [['email',email],['phone',phone]])if(value)await db.query('INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,$3,$4,true)',[t,contactId,kind,value]);
    await db.query(`INSERT INTO properties(tenant_id,id,client_id,address_line,city,region,postal_code,country_code,location)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,ST_SetSRID(ST_MakePoint($9,$10),4326)::geography)`,[t,propertyId,clientId,addr.line,addr.city,addr.region??null,addr.postalCode??null,addr.country,addr.longitude,addr.latitude]);
    await db.query('INSERT INTO property_contacts(tenant_id,client_id,property_id,contact_id) VALUES($1,$2,$3,$4)',[t,clientId,propertyId,contactId]);
    const u=input.utm;
    if(u)await db.query('INSERT INTO client_attributions(tenant_id,client_id,utm_source,utm_medium,utm_campaign,utm_term,utm_content) VALUES($1,$2,$3,$4,$5,$6,$7)',[t,clientId,u.source,u.medium,u.campaign,u.term,u.content]);
    await db.query(`INSERT INTO requests(tenant_id,id,client_id,property_id,form_id,form_version,origin,status,summary,answers,submission_key,referral_link_id,submitted_contact_id)
      VALUES($1,$2,$3,$4,$5,$6,'public_form','new',$7,$8,$9,$10,$11)`,[t,requestId,clientId,propertyId,form.id,form.version,input.summary.trim(),input.answers,form.id+':'+key,referrer,contactId]);
    await db.query('INSERT INTO intake_duplicate_candidates(tenant_id,request_id,candidate_id) SELECT $1,$2,id FROM unnest($3::uuid[]) ids(id)',[t,requestId,candidates]);
    for(const {quantity,service} of selections)await db.query(`INSERT INTO requested_services(tenant_id,request_id,service_id,quantity,unit_duration_minutes,unit_price_minor,currency,service_name,service_description)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[t,requestId,service.id,quantity,service.durationMinutes,service.unitPriceMinor,service.currency,service.name,service.description]);
    for(const [i,photo] of photos.entries()){
      const assetId=randomUUID();
      await db.query(`INSERT INTO media_assets(tenant_id,id,storage_key,byte_length,mime_type,display_name,sha256,scan_state,storage_driver)
        VALUES($1,$2,$3,$4,$5,$6,$7,'ready',$8)`,[t,assetId,'intake/'+assetId,photo.bytes.length,photo.mimeType,photo.name,photo.sha256,await uploadDriver(db)]);
      await db.query('INSERT INTO intake_image_content(tenant_id,id,content) VALUES($1,$2,$3)',[t,assetId,photo.bytes]);
      await db.query('INSERT INTO request_uploads(tenant_id,request_id,asset_id,slot,mime_type,byte_count,question_id) VALUES($1,$2,$3,$4,$5,$6,$7)',[t,requestId,assetId,i+1,photo.mimeType,photo.bytes.length,photo.questionId]);
    }
    const {receipt_token}=(await db.query('INSERT INTO intake_submissions(tenant_id,request_id,form_id,submission_key,input_digest) VALUES($1,$2,$3,$4,$5) RETURNING receipt_token',[t,requestId,form.id,key,hash])).rows[0];
    await db.query(`INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
      VALUES($1,'request.submitted','request',$2,1,$3,$4)`,[t,requestId,{requestId,propertyId,formRevision:form.version},key]);
    const booking=input.booking?await submitBooking(db,t,{requestId,startsAt:input.booking.startsAt,commandId:key}):undefined;
    const services=selections.length?await receiptServices(db,t,requestId):[];
    const result:Receipt={requestId,receiptToken:receipt_token,status:booking?.status??'new',...(services.length?{services}:{}),...(booking?{booking}:{})};
    await notifyIntake(db,form,input,result,contactId,email);
    await db.query('UPDATE intake_submissions SET result=$3 WHERE tenant_id=$1 AND request_id=$2',[t,requestId,result]);
    return result;
}

interface RequestSummary {id:string;summary:string;status:string;clientId:string;propertyId:string|null;createdAt:string;duplicateCandidateCount:number}
const summaryFields=`r.id,r.summary,r.status,r.client_id AS "clientId",r.property_id AS "propertyId",
  to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  (SELECT count(*)::int FROM intake_duplicate_candidates c WHERE c.tenant_id=r.tenant_id AND c.request_id=r.id) AS "duplicateCandidateCount"`;
// Form submitters own no staff records. A narrower grant uses actual assessment assignments.
const requestFilter=`r.tenant_id=$1 AND ($2='all' OR r.recorded_by=$3 OR ($2<>'own' AND EXISTS(SELECT 1 FROM assessments a
  WHERE a.tenant_id=r.tenant_id AND a.request_id=r.id AND (a.assigned_to=$3
    OR EXISTS(SELECT 1 FROM schedule_assignments sa WHERE sa.tenant_id=a.tenant_id AND sa.schedule_item_id=a.schedule_item_id AND sa.member_id=$3)
    OR ($2='crew' AND EXISTS(SELECT 1 FROM schedule_crews sc JOIN fsm.current_crew_memberships cm
      ON (cm.tenant_id,cm.crew_id)=(sc.tenant_id,sc.crew_id) WHERE sc.tenant_id=a.tenant_id AND sc.schedule_item_id=a.schedule_item_id
      AND cm.member_id=$3))))))`;
async function scopedRequest(db:PoolClient,actor:TeamActor,id:string,action:string,write=false){
  const scope=await staffScope(db,actor,'requests',action);
  const record=(await db.query<RequestSummary & {answers:Record<string,unknown>;formId:string|null}>(`SELECT ${summaryFields},r.answers,r.form_id AS "formId"
    FROM requests r WHERE ${requestFilter} AND r.id=$4 ${write?'FOR UPDATE OF r':''}`,[actor.tenantId,scope,actor.memberId,uuid(id)])).rows[0];
  if(!record)throw new IntakeError('NOT_FOUND','Request unavailable.');
  return record;
}
export async function listIntakeRequests(db:PoolClient,actor:TeamActor,options:{limit?:number;afterId?:string|null;bucket?:string|null}={}) {
  const scope=await staffScope(db,actor,'requests','read');
  const limit=integer(options.limit??50,1,100,'page size'), after=options.afterId?uuid(options.afterId):null;
  if (options.bucket) {
    if (!['all','open','handled'].includes(options.bucket)) invalid('Unknown inbox filter.');
    return (await db.query<RequestSummary>(`WITH visible AS (SELECT ${summaryFields},r.created_at FROM requests r WHERE ${requestFilter})
      SELECT * FROM visible WHERE ($6='all' OR (status IN ('new','pending_assessment','approved','scheduled'))=($6='open'))
      AND ($4::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM visible WHERE id=$4))
      ORDER BY created_at DESC,id DESC LIMIT $5`,[actor.tenantId,scope,actor.memberId,after,limit,options.bucket])).rows;
  }
  return (await db.query<RequestSummary>(`SELECT ${summaryFields} FROM requests r WHERE ${requestFilter}
    AND ($4::uuid IS NULL OR r.id>$4) ORDER BY r.id LIMIT $5`,[actor.tenantId,scope,actor.memberId,after,limit])).rows;
}
export async function getIntakeRequest(db:PoolClient,actor:TeamActor,id:string) {
  const row=await scopedRequest(db,actor,id,'read');
  const uploads=(await db.query(`SELECT u.id,u.asset_id AS "assetId",u.question_id AS "questionId",m.display_name AS name,
    u.mime_type AS "mimeType",u.byte_count AS "byteCount" FROM request_uploads u JOIN media_assets m ON(m.tenant_id,m.id)=(u.tenant_id,u.asset_id)
    WHERE u.tenant_id=$1 AND u.request_id=$2 ORDER BY u.slot`,[actor.tenantId,id])).rows;
  // Duplicates refer to other clients. Disclose those IDs only to a member with tenant-wide client visibility.
  let duplicateCandidates: { id:string; name:string; contact:string|null; address:string|null }[] = [];
  if(row.duplicateCandidateCount){
    let clientScope:Scope|undefined;
    try{clientScope=await staffScope(db,actor,'clients','read');}catch(error){if(!(error instanceof IntakeError)||error.code!=='FORBIDDEN')throw error;}
    if(clientScope==='all') duplicateCandidates=(await db.query(
      `SELECT c.id,c.display_name name,
        (SELECT concat_ws(' · ',ct.display_name,cm.normalized_value) FROM contacts ct
         LEFT JOIN contact_methods cm ON (cm.tenant_id,cm.contact_id)=(ct.tenant_id,ct.id) AND cm.is_primary
         WHERE (ct.tenant_id,ct.client_id)=(c.tenant_id,c.id) ORDER BY ct.billing_contact DESC,ct.id,cm.kind LIMIT 1) contact,
        (SELECT concat_ws(', ',p.address_line,p.city,p.region,p.postal_code) FROM properties p
         WHERE (p.tenant_id,p.client_id)=(c.tenant_id,c.id) AND p.archived_at IS NULL AND p.merged_into IS NULL ORDER BY p.id LIMIT 1) address
       FROM intake_duplicate_candidates d JOIN clients c ON (c.tenant_id,c.id)=(d.tenant_id,d.candidate_id)
       WHERE d.tenant_id=$1 AND d.request_id=$2 ORDER BY c.display_name,c.id`,[actor.tenantId,id])).rows;
  }
  const params=[actor.tenantId,id];
  const labels=(await db.query(`SELECT q->>'id' id,q->>'label' label FROM requests r
    JOIN booking_form_versions v ON (v.tenant_id,v.form_id,v.version)=(r.tenant_id,r.form_id,r.form_version)
    CROSS JOIN LATERAL jsonb_array_elements(v.definition->'pages') page
    CROSS JOIN LATERAL jsonb_array_elements(page->'questions') q WHERE r.tenant_id=$1 AND r.id=$2`,params)).rows;
  const conversion = row.status === 'converted' ? (await db.query(`SELECT 'quote' target,id AS "targetId" FROM quotes
    WHERE tenant_id=$1 AND request_id=$2 AND reverted_at IS NULL UNION ALL SELECT 'job',id FROM jobs
    WHERE tenant_id=$1 AND request_id=$2 AND quote_id IS NULL LIMIT 1`,params)).rows[0] : null;
  const schedulingForms = row.propertyId && ['assessed','new'].includes(row.status) ? (await db.query(`
    SELECT f.id,f.name,f.booking_type AS "bookingType" FROM booking_forms f JOIN properties p ON p.tenant_id=f.tenant_id
    WHERE p.tenant_id=$1 AND p.id=$2 AND p.location IS NOT NULL AND f.status='published'
    AND (f.service_area IS NULL OR ST_Covers(f.service_area,p.location::geometry))
    AND (coalesce(cardinality(f.allowed_postal_codes),0)=0 OR upper(trim(p.postal_code))=ANY(f.allowed_postal_codes))
    AND EXISTS(SELECT FROM booking_work_windows w WHERE (w.tenant_id,w.form_id)=(f.tenant_id,f.id))
    ORDER BY f.name,f.id`,[actor.tenantId,row.propertyId])).rows : [];
  return {...row,uploads,duplicateCandidates,duplicateCandidateIds:duplicateCandidates.map(c=>c.id),
    questionLabels:Object.fromEntries(labels.map(l=>[l.id,l.label])),conversion,schedulingForms,
    hasServices: !!(await db.query('SELECT FROM requested_services WHERE tenant_id=$1 AND request_id=$2 LIMIT 1',params)).rowCount};
}
export async function readIntakePhoto(db:PoolClient,actor:TeamActor,requestId:string,assetId:string) {
  await scopedRequest(db,actor,requestId,'read');
  const row=(await db.query<StoredObject & {storage_offloaded:boolean;mimeType:string;name:string;bytes:Buffer|null}>(`SELECT m.storage_offloaded,m.storage_driver,m.storage_key,m.sha256, u.mime_type AS "mimeType",m.display_name AS name,b.content AS bytes
    FROM request_uploads u JOIN media_assets m ON (m.tenant_id,m.id)=(u.tenant_id,u.asset_id)
    LEFT JOIN intake_image_content b ON (b.tenant_id,b.id)=(u.tenant_id,u.asset_id)
    WHERE u.tenant_id=$1 AND u.request_id=$2 AND u.asset_id=$3 AND m.scan_state='ready'`,[actor.tenantId,requestId,uuid(assetId)])).rows[0];
  if(!row)throw new IntakeError('NOT_FOUND','Attachment unavailable.');
  const bytes=row.storage_offloaded?await readStoredObject(actor.tenantId,row):row.bytes;
  if(!bytes)throw new IntakeError('NOT_FOUND','Attachment unavailable.');
  return {mimeType:row.mimeType,name:row.name,bytes};
}
export async function reviewIntakeRequest(db:PoolClient,actor:TeamActor,input:{requestId:string;action:'approve'|'decline'|'match';candidateClientId?:string}) {
  if(!['approve','decline','match'].includes(input.action))invalid('Invalid review action.');
  await tenantLock(db,actor.tenantId);
  const row=await scopedRequest(db,actor,input.requestId,'review',true);
  const t=actor.tenantId,id=row.id,next=input.action==='match'?row.status:input.action==='approve'?'assessed':'declined';
  if(input.action==='match'&&!input.candidateClientId)invalid('Choose a duplicate candidate.');
  if(row.status===next&&(!input.candidateClientId||input.candidateClientId===row.clientId))return {id,status:next};
  if((input.action==='match'?['converted','declined','archived'].includes(row.status):row.status!=='new'))throw new IntakeError('CONFLICT','Review this appointment using its current booking state.');
  if(input.candidateClientId){
    if(input.action==='decline')invalid('Choose a duplicate only when approving a request.');
    if(await staffScope(db,actor,'clients','edit')!=='all')throw new IntakeError('FORBIDDEN','Changing the customer requires access to both records.');
    const dest=uuid(input.candidateClientId);
    if(!(await db.query(`SELECT FROM intake_duplicate_candidates d JOIN clients c ON(c.tenant_id,c.id)=(d.tenant_id,d.candidate_id)
      WHERE d.tenant_id=$1 AND d.request_id=$2 AND d.candidate_id=$3 AND c.archived_at IS NULL AND c.merged_into IS NULL`,[t,id,dest])).rowCount)invalid('Choose an active matched customer.');
    const matched=(await db.query<{confirmed_client_id:string|null}>('SELECT confirmed_client_id FROM intake_submissions WHERE tenant_id=$1 AND request_id=$2 FOR UPDATE',[t,id])).rows[0];
    if(!matched || (matched.confirmed_client_id && matched.confirmed_client_id!==dest))throw new IntakeError('CONFLICT','This submission has already been matched.');
    const property=randomUUID();
    await db.query(`INSERT INTO properties(tenant_id,id,client_id,label,address_line,city,region,postal_code,country_code,location,pin_adjusted)
      SELECT tenant_id,$3,$4,label,address_line,city,region,postal_code,country_code,location,pin_adjusted FROM properties WHERE tenant_id=$1 AND id=$2`,
      [t,row.propertyId,property,dest]);
    await db.query('UPDATE requests SET client_id=$3,property_id=$4,submitted_contact_id=NULL WHERE tenant_id=$1 AND id=$2',[t,id,dest,row.propertyId?property:null]);
    await db.query(`INSERT INTO client_attributions(tenant_id,client_id,lead_source_id,utm_source,utm_medium,utm_campaign,utm_term,utm_content,captured_at)
      SELECT tenant_id,$3,lead_source_id,utm_source,utm_medium,utm_campaign,utm_term,utm_content,captured_at FROM client_attributions
      WHERE tenant_id=$1 AND client_id=$2`,[t,row.clientId,dest]);
    await db.query('UPDATE intake_submissions SET confirmed_client_id=$3 WHERE tenant_id=$1 AND request_id=$2',[t,id,dest]);
    if(row.propertyId)await db.query(`UPDATE schedule_items si SET property_id=$3,version=si.version+1 FROM assessments a
      WHERE si.tenant_id=$1 AND a.tenant_id=si.tenant_id AND a.schedule_item_id=si.id AND a.request_id=$2`,[t,id,property]);
    // Keep the original submission identity and contact evidence. Do not merge an unverified email into the customer's wallet or delegates.
  }
  await db.query('UPDATE requests SET status=$3 WHERE tenant_id=$1 AND id=$2',[t,id,next]);
  await db.query(`INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
    VALUES($1,$2,'member','request.reviewed','request',$3,$4,$5)`,[t,actor.memberId,id,{from:row.status,to:next,matchedClientId:input.candidateClientId??null},randomUUID()]);
  return {id,status:next};
}
export async function convertIntakeRequest(db:PoolClient,actor:TeamActor,input:{requestId:string;target:'quote'|'job';startsAt?:string;memberId?:string;formId?:string;commandId?:string}) {
  if(!['quote','job'].includes(input.target))invalid('Choose a quote or job.');
  const t=actor.tenantId;
  await tenantLock(db,t);
  const req=await scopedRequest(db,actor,input.requestId,'convert',true);
  await staffScope(db,actor,input.target==='job'?'jobs':'quotes','create');
  if (!['new', 'assessed', 'converted'].includes(req.status))
    throw new IntakeError('CONFLICT', 'Finish the assessment or review the request before converting it.');
  if(input.target==='job'){
    if(!input.startsAt)invalid('Select a scheduled start for the converted job.');
    const result=await convertBookingRequest(db,t,{requestId:req.id,startsAt:input.startsAt,memberId:input.memberId,formId:input.formId,commandId:input.commandId??req.id});
    if(!result.jobId)throw new IntakeError('CONFLICT','The booking did not produce a job.');
    return {requestId:req.id,target:input.target,targetId:result.jobId};
  }
  if (req.status === 'converted' && (await db.query(
    'SELECT FROM jobs WHERE tenant_id=$1 AND request_id=$2 AND quote_id IS NULL', [t, req.id]
  )).rowCount) throw new IntakeError('CONFLICT', 'This request was already booked directly as a job.');
  const existing=(await db.query<{id:string}>('SELECT id FROM quotes WHERE tenant_id=$1 AND request_id=$2 AND reverted_at IS NULL',[t,req.id])).rows[0];
  if(existing)return {requestId:req.id,target:'quote',targetId:existing.id};
  if (req.status === 'converted')
    throw new IntakeError('CONFLICT', 'The request has already been converted to another document.');
  const quote=randomUUID();
  await db.query(`INSERT INTO quotes(tenant_id,id,client_id,property_id,request_id,quote_number,currency,status)
    SELECT id,$2,$3,$4,$5,$6,currency,'draft' FROM tenants WHERE id=$1`,[t,quote,req.clientId,req.propertyId,req.id,'Q-'+quote]);
  await db.query(`INSERT INTO quote_lines(tenant_id,quote_id,catalog_item_id,position,name,description,quantity,unit_price_minor,unit_cost_minor,uses_document_tax)
    SELECT r.tenant_id,$3,c.id,row_number() OVER(ORDER BY s.slot),COALESCE(r.service_name,c.name),COALESCE(r.service_description,c.description),r.quantity,r.unit_price_minor,c.unit_cost_minor,c.taxable
    FROM requested_services r JOIN services s ON(s.tenant_id,s.id)=(r.tenant_id,r.service_id)
    JOIN catalog_items c ON(c.tenant_id,c.id)=(s.tenant_id,s.catalog_item_id) WHERE r.tenant_id=$1 AND r.request_id=$2`,[t,req.id,quote]);
  await db.query("UPDATE requests SET status='converted' WHERE tenant_id=$1 AND id=$2",[t,req.id]);
  await db.query(`INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
    VALUES($1,$2,'member','request.converted','request',$3,$4,$5)`,[t,actor.memberId,req.id,{quoteId:quote},input.commandId??randomUUID()]);
  return {requestId:req.id,target:'quote',targetId:quote};
}

export async function recordInquiry(db:PoolClient,actor:TeamActor,input:{commandId:string;clientId:string;propertyId?:string;summary:string}) {
  const t=actor.tenantId,client=uuid(input.clientId);
  const key='staff:'+uuid(input.commandId),hash=digest(input);
  if(typeof input.summary!=='string'||!input.summary.trim()||input.summary.length>5000)invalid('Enter a request description.');
  const property=input.propertyId?uuid(input.propertyId):null;
  await tenantLock(db,t);await staffScope(db,actor,'requests','create');
  await clientDetail(db,actor,{clientId:client});
  const prior=(await db.query<{id:string;recorded_by:string;staff_input_digest:Buffer}>('SELECT id,recorded_by,staff_input_digest FROM requests WHERE tenant_id=$1 AND submission_key=$2',[t,key])).rows[0];
  if(prior){
    if(prior.recorded_by!==actor.memberId||!prior.staff_input_digest.equals(hash))throw new IntakeError('CONFLICT','Inquiry command ID already used.');
    return {id:prior.id};
  }
  if (
    property &&
    !(
      await db.query(
        'SELECT FROM properties WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND merged_into IS NULL AND archived_at IS NULL',
        [t, client, property],
      )
    ).rowCount
  )
    invalid('Choose a service property of this customer.');
  const id=randomUUID();
  await db.query(`INSERT INTO requests(tenant_id,id,client_id,property_id,origin,status,summary,submission_key,recorded_by,staff_input_digest)
    VALUES($1,$2,$3,$4,'staff','new',$5,$6,$7,$8)`,[t,id,client,property,input.summary.trim(),key,actor.memberId,hash]);
  await db.query(`INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
    VALUES($1,'request.submitted','request',$2,1,$3,$4)`,[t,id,{requestId:id,propertyId:property,formRevision:null},input.commandId]);
  return {id};
}

export async function listIntakeForms(db:PoolClient,actor:TeamActor) {
  await staffScope(db,actor,'settings','configure',true);
  return (await db.query(`SELECT f.id,f.name,f.slug,f.booking_type AS "bookingType",f.version,l.public_token AS token,f.is_default AS "isDefault"
    FROM booking_forms f JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id)
    WHERE f.tenant_id=$1 AND f.status='published' ORDER BY f.is_default DESC,f.name,f.id`,[actor.tenantId])).rows;
}

export async function getIntakeFormEditor(db:PoolClient,actor:TeamActor,input:{formId:string}) {
  await staffScope(db,actor,'settings','configure',true);
  const t=actor.tenantId,id=uuid(input.formId);
  const record=(await db.query(`SELECT f.name,f.slug,f.booking_type AS "bookingType",f.version,f.approval_required AS "approvalRequired",
    f.logo_asset_id AS "logoAssetId",f.accent_color AS "accentColor",f.timezone,f.is_default AS "isDefault",f.visible_in_hub AS "visibleInHub",f.lead_minutes AS "leadMinutes",
    coalesce(f.allowed_postal_codes,ARRAY[]::text[]) AS "allowedPostalCodes",f.slot_interval_minutes AS "slotIntervalMinutes",CASE WHEN f.service_radius_miles IS NULL THEN ST_AsGeoJSON(f.service_area)::json END AS "serviceArea",
    CASE WHEN f.service_radius_miles IS NOT NULL THEN coalesce(v.editor_definition->'serviceRadius',jsonb_build_object('latitude',f.service_center_lat,'longitude',f.service_center_lng,'miles',f.service_radius_miles)) END AS "serviceRadius",l.public_token AS token,v.definition->'pages' AS pages
    FROM booking_forms f JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id)
    JOIN booking_form_versions v ON(v.tenant_id,v.form_id,v.version)=(f.tenant_id,f.id,f.version)
    WHERE f.tenant_id=$1 AND f.id=$2 AND f.status='published'`,[t,id])).rows[0];
  if(!record)throw new IntakeError('NOT_FOUND','Published form unavailable.');
  const serviceIds=(await db.query<{service_id:string}>('SELECT service_id FROM booking_form_services WHERE tenant_id=$1 AND form_id=$2 ORDER BY id',[t,id])).rows.map(r=>r.service_id);
  const workWindows=(await db.query(`SELECT member_id AS "memberId",iso_weekday AS "isoWeekday",to_char(local_start,'HH24:MI') AS "localStart",
    to_char(local_end,'HH24:MI') AS "localEnd" FROM booking_work_windows WHERE tenant_id=$1 AND form_id=$2 ORDER BY iso_weekday,local_start,member_id`,[t,id])).rows;
  const history=(await db.query(`SELECT version,published_at AS "publishedAt",
    jsonb_array_length(COALESCE(editor_definition->'pages',definition->'pages')) AS "pageCount",
    (SELECT count(*)::int FROM jsonb_array_elements(COALESCE(editor_definition->'pages',definition->'pages')) p
     CROSS JOIN LATERAL jsonb_array_elements(p->'questions') q) AS "questionCount" FROM booking_form_versions WHERE tenant_id=$1 AND form_id=$2 ORDER BY version DESC`,[t,id])).rows;
  const {token,version,logoAssetId,...settings}=record;
  return {token,history,logoAssetId,definition:{...settings,formId:id,expectedVersion:version,serviceIds,workWindows}};
}

export async function requestScopeTarget(db:PoolClient,tenantId:string,id:string){
  const {rows}=await db.query<{ownerId?:string;memberIds:string[];crewIds:string[]}>(`
    SELECT r.recorded_by AS "ownerId",ARRAY(SELECT a.assigned_to FROM assessments a WHERE a.tenant_id=r.tenant_id AND a.request_id=r.id AND a.assigned_to IS NOT NULL
      UNION SELECT s.member_id FROM assessments a JOIN schedule_assignments s ON (s.tenant_id,s.schedule_item_id)=(a.tenant_id,a.schedule_item_id)
      WHERE a.tenant_id=r.tenant_id AND a.request_id=r.id) AS "memberIds",
      ARRAY(SELECT sc.crew_id FROM assessments a JOIN schedule_crews sc ON (sc.tenant_id,sc.schedule_item_id)=(a.tenant_id,a.schedule_item_id)
      WHERE a.tenant_id=r.tenant_id AND a.request_id=r.id) AS "crewIds" FROM requests r WHERE r.tenant_id=$1 AND r.id=$2`,[tenantId,id]);
  if(!rows.length) throw new IntakeError('NOT_FOUND','This request is unavailable.');
  return {id,tenantId,...rows[0]};
}
