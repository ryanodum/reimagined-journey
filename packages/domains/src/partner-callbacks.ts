import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { verifyYelp, YelpLeads, mapYelpLead } from '../../connectors/src/yelp-leads.ts';
import { AngiLeads, CallRailCalls } from '../../connectors/src/partner-leads.ts';
import { PartnerSimulator } from '../../connectors/src/partner-simulator.ts';
import {
  DocuSign,
  Thumbtack,
  hash,
  hmac,
  equal,
  row,
  str,
  type Partner,
  type PartnerLead,
  type Wire,
} from '../../connectors/src/partner-rails.ts';
import {
  installation,
  credentials,
  delegated,
  capability,
  forbidden,
  keyOf,
  admin,
  type Installed,
} from './partner-installs.ts';
import { tenantTransaction } from './partner-work.ts';
import { bad, conflict, id, lost, type WorkContext } from './workforce-access.ts';
import { grantedScope } from '../../policy/src/facts.ts';
const mail = (v?: string) => {
  const s = v?.toLowerCase().trim();
  return s && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
};
const phone = (v?: string) => {
  if (!v) return null;
  const n = v.replace(/[^\d]/g, '');
  if (n.length < 10 || n.length > 15) return null;
  return n.length === 10 ? '+1' + n : '+' + n;
};
export async function applyLead(db: PoolClient, c: WorkContext, x: Installed, lead: PartnerLead, matched?: string) {
  const t = c.actor.tenantId;
  capability(db, c, x, 'lead:ingest', { resource: 'requests', action: 'create', id: x.id });
  const email = mail(lead.email),
    tel = phone(lead.phone);
  if (!lead.name || lead.name.length > 240 || lead.description.length > 8000 || lead.id.length > 170)
    return bad('Lead identity or description exceeds its permitted size.');
  const found = (
    await db.query(
      `SELECT DISTINCT cl.id FROM clients cl JOIN contacts p ON(p.tenant_id,p.client_id)=(cl.tenant_id,cl.id) JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(p.tenant_id,p.id)
 WHERE cl.tenant_id=$1 AND cl.archived_at IS NULL AND cl.merged_into IS NULL AND ((m.kind='email' AND m.normalized_value=$2) OR (m.kind='phone' AND m.normalized_value=$3)) ORDER BY cl.id LIMIT 101`,
      [t, email, tel],
    )
  ).rows.map((r) => String(r.id));
  if (found.length > 100)
    return conflict('More than 100 possible contacts. Correct duplicate contact records first.');
  if (matched && !found.includes(matched))
    return bad('The selected customer is outside the current match set.');
  const review = (
    await db.query(
      `INSERT INTO provider_lead_reviews(tenant_id,connection_id,remote_id,lead,candidate_ids) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,connection_id,remote_id) DO UPDATE SET candidate_ids=EXCLUDED.candidate_ids RETURNING id,request_id`,
      [t, x.id, lead.id, lead, found],
    )
  ).rows[0];
  if (review.request_id) return { requestId: review.request_id, reviewId: review.id };
  if (found.length > 1 && !matched) return { reviewId: review.id, candidates: found.length };
  let customer = matched ?? found[0];
  if (!customer) {
    if (grantedScope(c.policy.grants, 'clients', 'create') !== 'all')
      return forbidden('Missing client creation permission.');
    const id = randomUUID(),
      contact = randomUUID();
    await db.query(
      "INSERT INTO clients(tenant_id,id,display_name,kind,lifecycle,created_by) VALUES($1,$2,$3,'person','lead',$4)",
      [t, id, lead.name, c.actor.memberId],
    );
    await db.query('INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,$4)', [
      t,
      contact,
      id,
      lead.name,
    ]);
    for (const [k, v] of [
      ['email', email],
      ['phone', tel],
    ])
      if (v)
        await db.query(
          'INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,$3,$4,true)',
          [t, contact, k, v],
        );
    await db.query(
      'INSERT INTO client_attributions(tenant_id,client_id,utm_source,utm_medium,utm_campaign,utm_term) VALUES($1,$2,$3,$4,$5,$6)',
      [
        t,
        id,
        lead.attribution?.source || x.provider_key,
        lead.attribution?.medium || 'partner',
        lead.attribution?.campaign || lead.category || null,
        lead.attribution?.keyword || null,
      ],
    );
    customer = id;
  }
  const request = randomUUID();
  await db.query(
    `INSERT INTO requests(tenant_id,id,client_id,origin,status,summary,answers,submission_key,recorded_by) VALUES($1,$2,$3,'integration','new',$4,$5,$6,$7)`,
    [
      t,
      request,
      customer,
      lead.description,
      {
        provider: x.provider_key,
        category: lead.category,
        city: lead.city,
        postalCode: lead.postalCode,
        externalId: lead.id,
        recording: lead.recording,
        attribution: lead.attribution,
        addressLine: lead.addressLine,
        region: lead.region,
      },
      'provider/' + x.id + '/' + lead.id,
      c.actor.memberId,
    ],
  );
  await db.query(
    "INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id) VALUES($1,'request.submitted','request',$2,1,$3,$4)",
    [t, request, { requestId: request, clientId: customer, source: x.provider_key }, review.id],
  );
  await db.query('UPDATE provider_lead_reviews SET request_id=$3 WHERE tenant_id=$1 AND id=$2', [
    t,
    review.id,
    request,
  ]);
  return { requestId: request, clientId: customer, reviewId: review.id };
}
export async function resolveLead(
  db: PoolClient,
  c: WorkContext,
  key: Partner,
  reviewId: string,
  clientId: string,
) {
  const x = await installation(db, c.actor.tenantId, key),
    r = (
      await db.query(
        'SELECT lead FROM provider_lead_reviews WHERE tenant_id=$1 AND connection_id=$2 AND id=$3',
        [c.actor.tenantId, x.id, id(reviewId)],
      )
    ).rows[0];
  if (!r) return lost('Lead review unavailable.');
  return applyLead(db, c, x, r.lead, id(clientId));
}
export async function receivePartner(
  pool: Pool,
  t: string,
  key: Partner,
  connection: string,
  body: Buffer,
  headers: Record<string, string | string[] | undefined>,
) {
  return tenantTransaction(pool, t, async (db) => {
    const x = await installation(db, t, key, id(connection)),
      sim = x.mode === 'simulator',
      cred = sim ? null : await credentials(db, t, x, false);
    const header = (k: string) => (typeof headers[k] === 'string' ? (headers[k] as string) : '');
    if (sim) {
      if (!x.sim_hook_key || !equal(header('x-fieldwork-signature'), hmac(x.sim_hook_key, body)))
        return forbidden('Invalid simulator callback.');
    } else if (key === 'docusign') {
      const ok =
        cred?.secret &&
        Object.entries(headers).some(
          ([k, v]) =>
            k.startsWith('x-docusign-signature-') &&
            typeof v === 'string' &&
            equal(v, hmac(cred.secret!, body)),
        );
      if (!ok) return forbidden('Invalid DocuSign Connect signature.');
    } else if(key==='companycam'){if(!cred?.secret||!(await import('../../connectors/src/company-camera.ts')).cameraSignature(cred.secret,body,header('x-companycam-signature')))return forbidden('Invalid CompanyCam signature.');
    } else if(key==='quo'){if(!cred?.secret||!(await import('../../connectors/src/quo-calls.ts')).verifyQuo(cred.secret,body,header))return forbidden('Invalid Quo webhook signature.');
    } else if (key === 'yelp') {
      if (!(await verifyYelp(headers, body))) return forbidden('Invalid Yelp webhook signature.');
    } else if (key === 'callrail') {
      if (!cred?.secret || !new CallRailCalls().verify(cred.secret, body, header('signature')))
        return forbidden('Invalid CallRail signature.');
    } else if (key === 'thumbtack' || key === 'angi') {
      if (!cred?.secret || !equal(header(key === 'angi' ? 'x-api-key' : 'authorization'), cred.secret))
        return forbidden('Invalid lead webhook authorization.');
    } else return bad('This provider uses polling.');
    let input: Wire;
    try {
      input = row(JSON.parse(body.toString()));
    } catch {
      return bad('Invalid callback JSON.');
    }
    const authority = await delegated(db, t, x.member_id, x.grant_id);
    const simPort = sim ? new PartnerSimulator(db, t, x.id) : null;
    if(key==='companycam')return (await import('./marketplace-camera.ts')).cameraHook(db,authority,x,input);
    if(key==='quo'){
      const event=(await import('../../connectors/src/quo-calls.ts')).parseQuo(input);if(!event)return {ignored:true};
      const eventKey='quo/'+event.eventId;await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[t+'/'+x.id+'/'+eventKey]);
      const old=(await db.query('SELECT content_hash,applied_result FROM provider_callback_receipts WHERE tenant_id=$1 AND connection_id=$2 AND event_key=$3',[t,x.id,eventKey])).rows[0];if(old){if(!old.content_hash.equals(hash(body)))return conflict('Quo delivery ID was reused.');return old.applied_result;}
      const result=await(await import('./marketplace-calls.ts')).applyQuo(db,authority,x,event);await db.query('INSERT INTO provider_callback_receipts(tenant_id,connection_id,event_key,content_hash,applied_result) VALUES($1,$2,$3,$4,$5)',[t,x.id,eventKey,hash(body),result]);return result;
    }
    if (key === 'docusign') {
      const data = row(input.data),
        remote = str(data.envelopeId),
        event = str(input.event);
      if (str(data.accountId) !== x.external_account)
        return forbidden('The callback account does not match this installation.');
      if (
        !remote ||
        ![
          'envelope-completed',
          'envelope-declined',
          'envelope-voided',
          'envelope-sent',
          'envelope-delivered',
        ].includes(event)
      )
        return { ignored: true };
      capability(db, authority, x, 'agreement:write', { resource: 'clients', action: 'read', id: x.id });
      const e = (
        await db.query(
          'SELECT id,state FROM partner_envelopes WHERE tenant_id=$1 AND connection_id=$2 AND external_envelope_id=$3 FOR UPDATE',
          [t, x.id, remote],
        )
      ).rows[0];
      if (!e) return lost('Envelope not found on this connection.');
      const eventKey = remote + '/' + event,
        old = (
          await db.query(
            'SELECT applied_result FROM provider_callback_receipts WHERE tenant_id=$1 AND connection_id=$2 AND event_key=$3',
            [t, x.id, eventKey],
          )
        ).rows[0];
      if (old) return old.applied_result;
      const port = simPort ?? new DocuSign(await credentials(db, t, x)),
        state = await port.inspect(remote);
      if (['signed', 'declined', 'void'].includes(e.state) && e.state !== state)
        return conflict('A finalized agreement cannot be reopened.');
      if (state === 'signed') {
        const bytes = await port.signedDocument(remote);
        if (bytes.length > 25_000_000 || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-')))
          return bad('Invalid signed PDF.');
        await db.query(
          'INSERT INTO provider_signed_files(tenant_id,envelope_id,document_bytes,sha256) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [t, e.id, bytes, hash(bytes)],
        );
      }
      await db.query(
        "UPDATE partner_envelopes SET state=$3,completed_at=CASE WHEN $3='signed' THEN coalesce(completed_at,now()) ELSE completed_at END,signed_artifact_ref=CASE WHEN $3='signed' THEN 'document:'||id::text ELSE signed_artifact_ref END WHERE tenant_id=$1 AND id=$2",
        [t, e.id, state],
      );
      const result = { envelopeId: e.id, state };
      await db.query(
        'INSERT INTO provider_callback_receipts(tenant_id,connection_id,event_key,content_hash,applied_result) VALUES($1,$2,$3,$4,$5)',
        [t, x.id, eventKey, hash(body), result],
      );
      return result;
    }
    if (key === 'yelp') {
      const data = row(input.data);
      if (data.id !== x.external_account)
        return forbidden('The Yelp callback business is outside this grant.');
      const updates = Array.isArray(data.updates) ? data.updates.map(row) : [];
      if (updates.length > 100) return bad('Too many Yelp events in one webhook.');
      const results: Wire[] = [];
      for (const update of updates) {
        if (update.event_type !== 'NEW_EVENT') continue;
        const leadId = str(update.lead_id);
        if (!leadId) return bad('A Yelp callback requires a lead ID.');
        const eventKey = 'lead/' + leadId;
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          t + '/' + x.id + '/' + eventKey,
        ]);
        const old = (
          await db.query(
            'SELECT applied_result FROM provider_callback_receipts WHERE tenant_id=$1 AND connection_id=$2 AND event_key=$3',
            [t, x.id, eventKey],
          )
        ).rows[0];
        if (old) {
          results.push(old.applied_result);
          continue;
        }
        const lead = simPort
          ? mapYelpLead((await simPort.read('lead/' + leadId)) ?? {}, x.external_account, leadId)
          : await new YelpLeads(await credentials(db, t, x)).get(leadId);
        const result = await applyLead(db, authority, x, lead);
        await db.query(
          'INSERT INTO provider_callback_receipts(tenant_id,connection_id,event_key,content_hash,applied_result) VALUES($1,$2,$3,$4,$5)',
          [t, x.id, eventKey, hash(body), result],
        );
        results.push(result);
      }
      return { results };
    }
    if (key === 'thumbtack' || key === 'angi' || key === 'callrail') {
      const business = row(row(input.data).business),
        account =
          key === 'angi'
            ? String(input.spEntityId ?? '')
            : key === 'callrail'
              ? String(input.company_id ?? '')
              : str(business.businessID ?? row(input.data).businessID);
      if (account && account !== x.external_account)
        return forbidden('Lead business does not match its installation.');
      const lead = (
        key === 'angi' ? new AngiLeads() : key === 'callrail' ? new CallRailCalls() : new Thumbtack()
      ).decode(input);
      if (!lead) return { ignored: true };
      const eventKey = 'lead/' + lead.id;
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        t + '/' + x.id + '/' + eventKey,
      ]);
      const old = (
        await db.query(
          'SELECT applied_result FROM provider_callback_receipts WHERE tenant_id=$1 AND connection_id=$2 AND event_key=$3',
          [t, x.id, eventKey],
        )
      ).rows[0];
      if (old) return old.applied_result;
      const result = {
        ...(await applyLead(db, authority, x, lead)),
        ...(key === 'angi' ? { status: 'success', leadId: lead.id } : {}),
      };
      await db.query(
        'INSERT INTO provider_callback_receipts(tenant_id,connection_id,event_key,content_hash,applied_result) VALUES($1,$2,$3,$4,$5)',
        [t, x.id, eventKey, hash(body), result],
      );
      return result;
    }
    return bad('This provider uses polling.');
  });
}
export async function simulatedEvent(db: PoolClient, c: WorkContext, key: Partner, inputs: Wire) {
  admin(db, c, true);
  const x = await installation(db, c.actor.tenantId, key);
  if (x.mode !== 'simulator' || !x.sim_hook_key)
    return forbidden('The selected account is a live installation.');
  const sim = new PartnerSimulator(db, c.actor.tenantId, x.id);
  let payload: Wire;
  if(key==='companycam'){const project=str(inputs.project),key=str(inputs.photoId)||randomUUID(),lat=Number(inputs.latitude),lon=Number(inputs.longitude);if(!project||!/^[a-zA-Z0-9_-]{1,120}$/.test(key)||!Number.isFinite(lat)||!Number.isFinite(lon))return bad('Choose a project and valid photo metadata.');
    const cam=(await import('./marketplace-camera.ts')).localCamera(db,c.actor.tenantId,x.id),snap=await cam.add(project,{id:key,capturedAt:str(inputs.capturedAt)||new Date().toISOString(),description:str(inputs.caption),lat,lon,annotation:inputs.annotated===true});
    payload={event_type:'photo.created',payload:{...snap,company_id:x.external_account}};
  }else if(key==='quo'){const callId=str(inputs.callId)||randomUUID(),kind=str(inputs.kind)||'call.completed';if(!['call.completed','call.summary.completed','call.transcript.completed'].includes(kind))return bad('Choose a Quo call event.');
    const data=kind==='call.completed'?{id:callId,phoneNumberId:x.external_account,direction:'incoming',from:str(inputs.phone),to:'+12065550109'}:kind==='call.summary.completed'?{callId,summary:[str(inputs.text)]}:{callId,dialogue:[{identifier:'Customer',content:str(inputs.text)}]};
    payload={id:str(inputs.eventId)||callId+'/'+kind,type:kind,data:{object:data}};const old=await sim.read('quo/'+callId);const events=Array.isArray(old?.events)?old.events.map(row):[];await sim.write('quo/'+callId,{events:[...events.filter(e=>e.id!==payload.id),payload]});
  }else if (key === 'docusign') {
    const e = (
      await db.query(
        'SELECT external_envelope_id FROM partner_envelopes WHERE tenant_id=$1 AND connection_id=$2 AND id=$3',
        [c.actor.tenantId, x.id, id(inputs.envelopeId)],
      )
    ).rows[0];
    if (!e) return lost('Agreement unavailable.');
    const state = inputs.outcome === 'declined' ? 'declined' : inputs.outcome === 'void' ? 'void' : 'signed';
    await sim.transition(e.external_envelope_id, state);
    payload = {
      event: 'envelope-' + (state === 'signed' ? 'completed' : state === 'void' ? 'voided' : 'declined'),
      data: { accountId: x.external_account, envelopeId: e.external_envelope_id },
    };
  } else if (key === 'yelp') {
    const remote = str(inputs.externalId) || randomUUID();
    await sim.write('lead/' + remote, {
      id: remote,
      business_id: x.external_account,
      user: { display_name: str(inputs.name) },
      phone_number: str(inputs.phone),
      project: { survey_answers: [{ question_text: 'Project', answer_text: [str(inputs.description)] }] },
    });
    payload = {
      object: 'business',
      data: {
        id: x.external_account,
        updates: [{ event_type: 'NEW_EVENT', event_id: randomUUID(), lead_id: remote }],
      },
    };
  } else if (key === 'callrail') {
    payload = {
      id: str(inputs.externalId) || randomUUID(),
      company_id: x.external_account,
      tracking_phone_number: '+12065550127',
      start_time: new Date().toISOString(),
      duration: 90,
      customer_name: str(inputs.name),
      customer_phone_number: str(inputs.phone),
      call_summary: str(inputs.description),
      utm_campaign: str(inputs.campaign),
      utm_source: 'callrail',
      utm_term: str(inputs.keyword),
      recording_player: 'https://app.callrail.com/calls/sandbox/recording',
    };
  } else if (key === 'angi') {
    payload = {
      name: str(inputs.name),
      primaryPhone: str(inputs.phone),
      email: str(inputs.email),
      leadOid: str(inputs.externalId) || randomUUID(),
      spEntityId: x.external_account,
      taskName: str(inputs.category) || 'Service',
      comments: str(inputs.description),
      city: str(inputs.city),
    };
  } else if (key === 'thumbtack') {
    const name = str(inputs.name).trim(),
      phone = str(inputs.phone),
      description = str(inputs.description);
    if (!name || !description) return bad('Name and inquiry description are required.');
    const [firstName, ...surname] = name.split(' ');
    payload = {
      eventType: 'NegotiationCreatedV4',
      data: {
        negotiationID: str(inputs.externalId) || randomUUID(),
        business: { businessID: x.external_account },
        customer: { firstName, lastName: surname.join(' '), phoneNumber: phone, email: str(inputs.email) },
        request: { description, location: { city: str(inputs.city) } },
      },
    };
  } else if (['azuga','fleetsharp','force'].includes(key)) {
    const latitude = inputs.latitude,
      longitude = inputs.longitude,
      vehicleId = str(inputs.vehicle);
    if (
      typeof latitude !== 'number' ||
      typeof longitude !== 'number' ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180 ||
      !vehicleId
    )
      return bad('Enter a vehicle and valid coordinates.');
    const observedAt = new Date(
      typeof inputs.observedAt === 'string' ? inputs.observedAt : Date.now(),
    ).toISOString();
    const all = await sim.latest();
    await sim.write('vehicles', {
      positions: [
        ...all.filter((v) => v.vehicleId !== vehicleId),
        {
          vehicleId,
          name: vehicleId,
          latitude,
          longitude,
          observedAt,
          motion: str(inputs.motion) || 'stopped',
        },
      ],
    });
    return { saved: true as const };
  } else return bad('Use an approved pay period to exercise the Gusto simulator.');
  const body = JSON.stringify(payload);
  return {
    path: '/v1/partner-callbacks/' + c.actor.tenantId + '/' + key + '/' + x.id,
    body,
    signature: hmac(x.sim_hook_key, body),
  };
}
