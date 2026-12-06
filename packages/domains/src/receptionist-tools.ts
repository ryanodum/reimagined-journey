import {
  issueCallerChallenge,
  appointmentsForCaller,
  changeCallerAppointment,
  replacementOptions
} from './receptionist-changes.ts';
import { message } from './communications.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { bookingAreaEligibility, bookingSlots, submitBooking, listBookableServices } from './booking.ts';
import {
  validateSubmission,
  digest,
  text,
  type IntakePage,
  type SubmissionInput
} from './intake-validation.ts';
import {
  agentPolicy,
  appendTurn,
  configuration,
  conv,
  engage,
  fail,
  phone,
  reveal,
  seal,
  type Binding
} from './receptionist-core.ts';
export type AgentCommand =
  | 'create_request'
  | 'find_appointment'
  | 'book_appointment'
  | 'escalate'
  | 'callback'
  | 'knowledge'
  | 'verify_caller'
  | 'list_appointments'
  | 'change_appointment'
  | 'replacement_options';
export interface IntakeArgs {
  summary: string;
  media?: { questionId: string; assetId: string }[];
  addressLine: string;
  postalCode: string;
  answers?: Record<string, unknown>;
  service?: string;
  name?: string;
  email?: string;
  city?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
}
export async function loadAgentForm(db: PoolClient, t: string, c: Binding) {
  const s = await configuration(db, t);
  const f = (
    await db.query<{ id: string; version: number; kind: string; pages: IntakePage[]; timezone: string }>(
      `SELECT f.id,f.version,f.booking_type kind,v.definition->'pages' pages,f.timezone FROM booking_forms f JOIN booking_form_versions v ON (v.tenant_id,v.form_id,v.version)=(f.tenant_id,f.id,f.version) WHERE f.tenant_id=$1 AND f.id=$2 AND f.status='published' FOR SHARE OF f`,
      [t, s.form_id]
    )
  ).rows[0];
  if (!f) fail('NOT_FOUND', 'There is no published intake form for this line.');
  return f;
}
async function intake(db: PoolClient, t: string, c: Binding, i: IntakeArgs) {
  await agentPolicy(db, t, c.id, 'AP-073', c.state);
  if (c.intake_request_id) return { requestId: c.intake_request_id };
  const f = await loadAgentForm(db, t, c);
  const name = i.name?.trim(),
    email = i.email?.toLowerCase().trim();
  let client = c.client_id,
    contact = c.recognized_contact;
  const line = text(i.addressLine, 255, 'service address'),
    postal = text(i.postalCode, 20, 'postal code');
  let prop = (
    await db.query<{
      id: string;
      line: string;
      city: string;
      country: string;
      latitude: number;
      longitude: number;
      displayName: string;
      email: string;
    }>(
      `SELECT p.id,p.address_line line,p.city,p.country_code country,ST_Y(p.location::geometry) latitude,ST_X(p.location::geometry) longitude,co.display_name AS "displayName",(SELECT normalized_value FROM contact_methods m WHERE m.tenant_id=co.tenant_id AND m.contact_id=co.id AND m.kind='email' ORDER BY is_primary DESC,id LIMIT 1) email FROM properties p JOIN contacts co ON(co.tenant_id,co.client_id)=(p.tenant_id,p.client_id) WHERE p.tenant_id=$1 AND co.id=$2 AND p.client_id=$3 AND p.merged_into IS NULL AND lower(trim(p.address_line))=lower(trim($4)) AND lower(trim(p.postal_code))=lower(trim($5)) AND p.location IS NOT NULL LIMIT 1`,
      [t, contact, client, line, postal]
    )
  ).rows[0];
  if (client && !prop)
    fail('FORBIDDEN', 'Confirm the service street address and postal code before booking.');
  if (!prop) {
    if (
      !name ||
      !email ||
      !i.city ||
      !i.country ||
      typeof i.latitude !== 'number' ||
      typeof i.longitude !== 'number'
    )
      fail('INVALID_INPUT', 'Provide your contact name, email and complete service address.');
    prop = {
      id: randomUUID(),
      line,
      city: i.city,
      country: i.country,
      latitude: i.latitude,
      longitude: i.longitude,
      displayName: name,
      email
    };
    client = randomUUID();
    contact = randomUUID();
  }
  const answers: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(i.answers ?? {})) {
    const q = f.pages
      .flatMap((x) => x.questions)
      .find((q) => q.id === key || q.label.toLowerCase() === key.toLowerCase());
    if (!q) fail('INVALID_INPUT', 'Unknown intake question.');
    answers[q.id] = v;
  }
  const requestId = randomUUID();
  const input: SubmissionInput = {
    submissionKey: requestId,
    version: f.version,
    name: prop.displayName,
    email: prop.email ?? email,
    phone: c.remote_address,
    summary: i.summary,
    address: {
      line,
      city: prop.city,
      postalCode: postal,
      country: prop.country,
      latitude: prop.latitude,
      longitude: prop.longitude
    },
    answers
  };
  const media = i.media ?? [];
  if (media.length > 10 || (media.length > 0 && c.channel !== 'sms'))
    fail('INVALID_INPUT', 'Use up to ten incoming text photos.');
  const photos: NonNullable<SubmissionInput['photos']> = [];
  for (const image of media) {
    const row = (
      await db.query(
        `SELECT b.bytes,a.mime_type,a.display_name FROM message_media mm JOIN communication_messages m ON(m.tenant_id,m.id)=(mm.tenant_id,mm.message_id) JOIN communication_threads th ON(th.tenant_id,th.id)=(m.tenant_id,m.thread_id) JOIN receptionist_turns rt ON(rt.tenant_id,rt.event_key)=(m.tenant_id,m.provider_message_id) JOIN comms_image_bytes b ON(b.tenant_id,b.id)=(mm.tenant_id,mm.asset_id) JOIN media_assets a ON(a.tenant_id,a.id)=(mm.tenant_id,mm.asset_id) WHERE mm.tenant_id=$1 AND mm.asset_id=$2 AND rt.conversation_id=$3 AND th.local_number_id=$4 AND th.remote_address=$5 AND m.direction='inbound' AND a.scan_state='ready'`,
        [t, image.assetId, c.id, c.number_id, c.remote_address]
      )
    ).rows[0];
    if (!row || !['image/png', 'image/jpeg'].includes(row.mime_type))
      fail('INVALID_INPUT', 'Attach a JPEG or PNG photo to this text conversation.');
    photos.push({
      questionId: image.questionId,
      name: row.display_name,
      mimeType: row.mime_type,
      base64: row.bytes.toString('base64')
    });
  }
  const attachments = validateSubmission({ ...input, photos }, f.pages);
  if (
    !(await bookingAreaEligibility(db, t, {
      formId: f.id,
      postalCode: postal,
      latitude: prop.latitude,
      longitude: prop.longitude
    }))
  )
    fail('INVALID_INPUT', 'This address is outside the service area.');
  const services = await listBookableServices(db, t, f.id);
  const service = i.service
    ? services.find((s) => s.name.toLowerCase() === i.service!.trim().toLowerCase() || s.id === i.service)
    : services.length === 1
      ? services[0]
      : null;
  if (f.kind === 'service' && !service) fail('INVALID_INPUT', 'Choose a published service.');
  if (!c.client_id) {
    await db.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,$3,'person')", [
      t,
      client,
      prop.displayName
    ]);
    await db.query('INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,$4)', [
      t,
      contact,
      client,
      prop.displayName
    ]);
    await db.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true),($1,$2,'phone',$4,true)",
      [t, contact, prop.email, c.remote_address]
    );
    await db.query(
      'INSERT INTO properties(tenant_id,id,client_id,address_line,city,postal_code,country_code,location) VALUES($1,$2,$3,$4,$5,$6,$7,ST_SetSRID(ST_MakePoint($8,$9),4326)::geography)',
      [t, prop.id, client, line, prop.city, postal, prop.country, prop.longitude, prop.latitude]
    );
  }
  await db.query(
    `INSERT INTO requests(tenant_id,id,client_id,property_id,form_id,form_version,origin,status,summary,answers,submission_key,submitted_contact_id) VALUES($1,$2,$3,$4,$5,$6,'receptionist','new',$7,$8,$9,$10)`,
    [t, requestId, client, prop.id, f.id, f.version, i.summary, answers, 'agent:' + c.id, contact]
  );
  for (const [position, image] of attachments.entries()) {
    const asset = randomUUID();
    await db.query(
      "INSERT INTO media_assets(tenant_id,id,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,$4,$5,$6,$7,'ready')",
      [t, asset, 'intake/' + asset, image.bytes.length, image.mimeType, image.name, image.sha256]
    );
    await db.query('INSERT INTO intake_image_content(tenant_id,id,content) VALUES($1,$2,$3)', [
      t,
      asset,
      image.bytes
    ]);
    await db.query(
      'INSERT INTO request_uploads(tenant_id,request_id,asset_id,slot,mime_type,byte_count,question_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [t, requestId, asset, position + 1, image.mimeType, image.bytes.length, image.questionId]
    );
  }
  if (service)
    await db.query(
      'INSERT INTO requested_services(tenant_id,request_id,service_id,quantity,unit_duration_minutes,unit_price_minor,currency,service_name) VALUES($1,$2,$3,1,$4,$5,$6,$7)',
      [
        t,
        requestId,
        service.id,
        service.durationMinutes,
        service.unitPriceMinor,
        service.currency,
        service.name
      ]
    );
  await db.query(
    'UPDATE receptionist_conversations SET client_id=$3,recognized_contact=$4,caller_verified=true,intake_request_id=$5 WHERE tenant_id=$1 AND id=$2',
    [t, c.id, client, contact, requestId]
  );
  await db.query(
    "INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id) VALUES($1,'request.submitted','request',$2,1,$3,$4)",
    [t, requestId, { source: 'receptionist', propertyId: prop.id }, c.id]
  );
  return { requestId };
}
async function slot(db: PoolClient, t: string, c: Binding) {
  await agentPolicy(db, t, c.id, 'AP-074', c.state);
  if (!c.caller_verified || !c.intake_request_id) fail('FORBIDDEN', 'Complete the service request first.');
  const f = await loadAgentForm(db, t, c);
  const info = (
    await db.query<{ latitude: number; longitude: number; postal_code:string|null; day: string }>(
      `SELECT p.postal_code,ST_Y(p.location::geometry) latitude,ST_X(p.location::geometry) longitude,to_char(now() AT TIME ZONE $3,'YYYY-MM-DD') AS day FROM requests r JOIN properties p ON(p.tenant_id,p.id)=(r.tenant_id,r.property_id) WHERE r.tenant_id=$1 AND r.id=$2`,
      [t, c.intake_request_id, f.timezone]
    )
  ).rows[0];
  const services = (
    await db.query<{ serviceId: string; quantity: number }>(
      'SELECT service_id AS "serviceId",quantity FROM requested_services WHERE tenant_id=$1 AND request_id=$2',
      [t, c.intake_request_id]
    )
  ).rows;
  const picks = await bookingSlots(db, t, {
    formId: f.id,
    postalCode: info.postal_code,
    fromDay: info.day,
    days: 7,
    latitude: info.latitude,
    longitude: info.longitude,
    services
  });
  const next = picks[0];
  await db.query('UPDATE receptionist_conversations SET offered_slot=$3 WHERE tenant_id=$1 AND id=$2', [
    t,
    c.id,
    next ?? null
  ]);
  return next ? { available: true, startsAt: next.startsAt, timezone: f.timezone } : { available: false };
}
async function book(db: PoolClient, t: string, c: Binding) {
  await agentPolicy(db, t, c.id, 'AP-074', c.state);
  if (!c.caller_verified || !c.intake_request_id) fail('FORBIDDEN', 'Complete the service request first.');
  if (c.booking_visit_id) return { visitId: c.booking_visit_id };
  const row = (
    await db.query<{ offered_slot: { startsAt: string; memberId: string } | null }>(
      'SELECT offered_slot FROM receptionist_conversations WHERE tenant_id=$1 AND id=$2',
      [t, c.id]
    )
  ).rows[0];
  if (!row.offered_slot) fail('CONFLICT', 'Offer a current appointment first.');
  const recent = (
    await db.query<{ speaker: string; transcript_ciphertext: Buffer }>(
      "SELECT speaker,transcript_ciphertext FROM receptionist_turns WHERE tenant_id=$1 AND conversation_id=$2 AND speaker IN ('caller','tool') ORDER BY sequence DESC LIMIT 1",
      [t, c.id]
    )
  ).rows[0];
  const words =
    recent?.speaker === 'caller' ? (await reveal(db, t, c.id, recent.transcript_ciphertext)).trim() : '';
  if (
    !/\b(yes|confirm|book it|book that|reserve it|please book)\b/i.test(words) ||
    /\b(no|not|cancel|don't)\b/i.test(words)
  )
    fail('CONFLICT', 'Ask the caller to confirm the offered time.');
  const booked = await submitBooking(db, t, {
    requestId: c.intake_request_id,
    ...row.offered_slot,
    commandId: c.id
  });
  await db.query('UPDATE receptionist_conversations SET booking_visit_id=$3 WHERE tenant_id=$1 AND id=$2', [
    t,
    c.id,
    booked.visitId
  ]);
  return {
    visitId: booked.visitId,
    assessmentId: booked.assessmentId,
    status: booked.status,
    startsAt: booked.startsAt
  };
}
export async function callback(
  db: PoolClient,
  t: string,
  c: Binding,
  reason: string,
  recipient?: string,
  ruleId?: string
) {
  await agentPolicy(db, t, c.id, 'AP-077', c.state);
  const s = await configuration(db, t);
  const member = (
    await db.query<{ id: string }>(
      "SELECT id FROM members WHERE tenant_id=$1 AND state='active' AND (id=$2 OR role_key IN('owner','admin')) ORDER BY (id=$2) DESC NULLS LAST,id LIMIT 1",
      [t, recipient ?? s.callback_owner]
    )
  ).rows[0];
  if (!member) fail('CONFLICT', 'No active callback recipient.');
  const task = (
    await db.query<{ id: string; member_id: string }>(
      "INSERT INTO receptionist_callbacks(tenant_id,conversation_id,member_id,reason,state,due_at) VALUES($1,$2,$3,$4,'open',now()+interval '1 hour') ON CONFLICT(tenant_id,conversation_id) DO UPDATE SET member_id=CASE WHEN $5 THEN excluded.member_id ELSE receptionist_callbacks.member_id END,reason=CASE WHEN $5 THEN excluded.reason ELSE receptionist_callbacks.reason END,state=CASE WHEN $5 THEN 'open' ELSE receptionist_callbacks.state END,completed_at=CASE WHEN $5 THEN NULL ELSE receptionist_callbacks.completed_at END,due_at=CASE WHEN $5 THEN excluded.due_at ELSE receptionist_callbacks.due_at END RETURNING id,member_id",
      [t, c.id, member.id, reason, !!recipient]
    )
  ).rows[0];
  const staffPhone = (
    await db.query<{ callback_e164: string }>(
      'SELECT callback_e164 FROM notice_staff_phones WHERE tenant_id=$1 AND member_id=$2',
      [t, task.member_id]
    )
  ).rows[0];
  if (staffPhone)
    await message(db, t, {
      number: c.number_id,
      remote: staffPhone.callback_e164,
      source: 'receptionist',
      direction: 'outbound',
      alertMemberId: task.member_id,
      key: 'agent-staff:' + task.id + ':' + (ruleId ?? 'callback') + ':' + task.member_id,
      body: ruleId
        ? 'An urgent Receptionist conversation needs your attention. Open your assigned callbacks in Customer communications.'
        : 'The Receptionist assigned you a callback. Open your assigned callbacks in Customer communications.'
    });
  return { callbackId: task.id };
}
export async function transferResult(db: PoolClient, t: string, id: string, answered: boolean) {
  const c = await conv(db, t, id);
  const updated = await db.query(
    "UPDATE receptionist_transfers SET state=$3 WHERE tenant_id=$1 AND conversation_id=$2 AND state IN('pending','submitted','uncertain') RETURNING destination",
    [t, id, answered ? 'answered' : 'unavailable']
  );
  if (!updated.rowCount) return;
  if (!answered) await callback(db, t, c, 'The transfer destination did not answer.');
  await appendTurn(
    db,
    t,
    id,
    'transfer-result',
    'tool',
    answered ? 'Transferred to a team member.' : 'No one answered the transfer. A callback was assigned.'
  );
  await db.query('UPDATE receptionist_conversations SET outcome=$3 WHERE tenant_id=$1 AND id=$2', [
    t,
    id,
    answered ? 'transferred' : 'callback_requested'
  ]);
}
export async function agentTool(
  db: PoolClient,
  t: string,
  id: string,
  key: string,
  kind: AgentCommand,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const c = await conv(db, t, id);
  const hash = digest({ kind, input });
  const prior = (
    await db.query<{ input_hash: Buffer; result: Record<string, unknown> }>(
      'SELECT input_hash,result FROM receptionist_tool_results WHERE tenant_id=$1 AND conversation_id=$2 AND event_key=$3',
      [t, id, key]
    )
  ).rows[0];
  if (prior) {
    if (!prior.input_hash.equals(hash)) fail('CONFLICT', 'This tool invocation already completed.');
    return prior.result;
  }
  await engage(db, t, c);
  let result: Record<string, unknown>;
  switch (kind) {
    case 'verify_caller':
      result = await issueCallerChallenge(db, t, c);
      break;
    case 'list_appointments':
      result = await appointmentsForCaller(db, t, c);
      break;
    case 'replacement_options':
      result = await replacementOptions(db, t, c, input);
      break;
    case 'change_appointment':
      result = await changeCallerAppointment(db, t, c, input);
      break;
    case 'create_request':
      result = await intake(db, t, c, input as unknown as IntakeArgs);
      break;
    case 'find_appointment':
      result = await slot(db, t, c);
      break;
    case 'book_appointment':
      result = await book(db, t, c);
      break;
    case 'callback':
      result = await callback(db, t, c, text(input.reason, 400, 'callback reason'));
      break;
    case 'knowledge': {
      await agentPolicy(db, t, id, 'AP-072', c.state);
      const search = text(input.question, 512, 'question');
      const r = await db.query<{ body: string }>(
        `WITH words AS (SELECT DISTINCT w FROM regexp_split_to_table(lower($2),'[^[:alnum:]]+') w WHERE length(w)>2 AND w NOT IN ('what','how','who','what','does','you','your','have','are','the','please','can','for','there','does','tell','about','offer')), matches AS (SELECT k.body,k.revision,k.id,(SELECT count(*) FROM words WHERE to_tsvector('english',k.body) @@ plainto_tsquery('english',w) AND numnode(plainto_tsquery('english',w))>0) AS score FROM receptionist_call_knowledge ck JOIN receptionist_knowledge k ON(k.tenant_id,k.id)=(ck.tenant_id,ck.knowledge_id) WHERE ck.tenant_id=$1 AND ck.conversation_id=$3 AND k.approved_by IS NOT NULL) SELECT body FROM matches WHERE score>0 ORDER BY score DESC,revision DESC,id LIMIT 3`,
        [t, search, id]
      );
      result = { references: r.rows.map((x) => x.body.slice(0, 3200)) };
      break;
    }
    case 'escalate': {
      await agentPolicy(db, t, id, 'AP-076', c.state);
      const words = text(input.reason, c.channel === 'sms' ? 1600 : 400, 'escalation reason');
      const rule = (
        await db.query<{ id: string; action: string; destination: string; member_id: string }>(
          `SELECT id,action,member_id,forward_to_e164 destination FROM receptionist_rules WHERE tenant_id=$1 AND position(lower(keyword) in lower($2))>0 ORDER BY length(keyword) DESC,id LIMIT 1`,
          [t, words]
        )
      ).rows[0];
      if (!rule || rule.action !== 'transfer_call' || c.channel !== 'voice') {
        result = await callback(
          db,
          t,
          c,
          c.channel === 'sms' && input.callbackContext
            ? text(input.callbackContext, 400, 'callback details')
            : words.slice(0, 400),
          rule?.member_id,
          rule?.action === 'alert_staff' ? rule.id + ':' + key : undefined
        );
        break;
      }
      phone(rule.destination);
      const inserted = await db.query(
        "INSERT INTO receptionist_transfers(tenant_id,conversation_id,rule_id,destination,state) VALUES($1,$2,$3,$4,'pending') ON CONFLICT DO NOTHING",
        [t, id, rule.id, rule.destination]
      );
      result = { transferRequested: true, newTransfer: !!inserted.rowCount };
      break;
    }
    default:
      fail('INVALID_INPUT', 'Unsupported receptionist tool.');
  }
  await db.query(
    'INSERT INTO receptionist_tool_results(tenant_id,conversation_id,event_key,kind,input_hash,result) VALUES($1,$2,$3,$4,$5,$6)',
    [t, id, key, kind, hash, result]
  );
  await appendTurn(db, t, id, 'tool:' + key, 'tool', kind + ' ' + JSON.stringify(result));
  return result;
}
