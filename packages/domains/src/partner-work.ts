import type { CameraBatch } from './marketplace-camera.ts';
import { partnerCredentialContext } from './partner-credential-context.ts';
import { fetchMeasurement, publishBookingInventory } from './partner-properties.ts';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { id, bad, lost, conflict, type WorkContext } from './workforce-access.ts';
import {
  admin,
  installation,
  credentials,
  capability,
  delegated,
  forbidden,
  type Installed,
} from './partner-installs.ts';
import {
  DocuSign,
  Gusto,
  Azuga,
  hash,
  ProviderError,
  row,
  str,
  list,
  type Partner,
  type Wire,
  type PayrollInput,
  type PayrollEmployee,
} from '../../connectors/src/partner-rails.ts';
import { PartnerSimulator } from '../../connectors/src/partner-simulator.ts';
import { digest } from './intake-validation.ts';
const operations = {eagleview:[],responsibid:[],companycam:['camera.sync'],hatch:[],broadly:[],loyalas:[],zapier:[],mailchimp:['audience.sync'],quo:[],sendjim:[],nicejob:[],nicejob_sites:[],home_depot:[],ply:[],
  docusign: ['agreement.draft', 'agreement.send'],
  gusto: ['payroll.sync'],
  azuga: ['fleet.refresh'],fleetsharp:['fleet.refresh'],force:['fleet.refresh'],
  thumbtack: [],
  yelp: ['lead.subscribe'],
  angi: [],
  callrail: [],
  deep_lawn: ['property.measure'],
  google_local_services: ['booking.publish'],
} as const;
const scopeOf = {eagleview:'roof:order',responsibid:'bid:import',companycam:'photos:sync',hatch:"contact:sync",broadly:"reviews:request",loyalas:"lead:ingest",zapier:'events:read',mailchimp:'audience:write',quo:'lead:ingest',sendjim:"mail:send",nicejob:"reviews:enroll",nicejob_sites:"lead:ingest",home_depot:'materials:read',ply:'stock:reserve',
  docusign: 'agreement:write',
  gusto: 'payroll:export',
  azuga: 'fleet:read',fleetsharp:'fleet:read',force:'fleet:read',
  thumbtack: 'lead:ingest',
  yelp: 'lead:ingest',
  angi: 'lead:ingest',
  callrail: 'lead:ingest',
  deep_lawn: 'property:measure',
  google_local_services: 'booking:publish',
} as const;
const label = (v: unknown, max = 100) => {
  const x = str(v);
  if (!x || x.length > max) return bad('A valid label is required.');
  return x;
};
const source = (kind: unknown) =>
  kind === 'quote' ? 'quotes' : kind === 'job' ? 'jobs' : bad('Choose a quote or job.');
const docKind = (v: unknown) =>
  ['agreement', 'service_contract', 'change_order'].includes(str(v))
    ? str(v)
    : bad('Choose an agreement type.');
export async function configureRule(
  db: PoolClient,
  c: WorkContext,
  i: { topic: string; templateId: string; role: string; kind: string; details: boolean; active: boolean },
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'docusign');
  capability(db, c, x, 'agreement:write');
  if (!['quote.approved', 'job.created', 'job.updated'].includes(i.topic))
    return bad('Unknown agreement trigger.');
  if (i.details && x.configuration.businessPro !== true)
    return forbidden('Property and work tabs require DocuSign Business Pro.');
  const rule = (
    await db.query(
      `INSERT INTO agreement_rules(tenant_id,connection_id,trigger_topic,template_id,signer_role,document_kind,include_work_details,active,member_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,connection_id,trigger_topic,document_kind) DO UPDATE SET template_id=EXCLUDED.template_id,signer_role=EXCLUDED.signer_role,include_work_details=EXCLUDED.include_work_details,active=EXCLUDED.active,member_id=EXCLUDED.member_id RETURNING id`,
      [
        t,
        x.id,
        i.topic,
        id(i.templateId),
        label(i.role),
        docKind(i.kind),
        i.details,
        i.active,
        c.actor.memberId,
      ],
    )
  ).rows[0];
  return rule;
}
export async function memberLink(
  db: PoolClient,
  c: WorkContext,
  key: Partner,
  i: { memberId: string; externalKey: string; externalJob?: string },
) {
  if (!['azuga','fleetsharp','force','gusto'].includes(key)) return bad('This provider does not map team members.');
  const x = await installation(db, c.actor.tenantId, key);
  capability(db, c, x, scopeOf[key]);
  const ext = key === 'gusto' ? id(i.externalKey) : label(i.externalKey);
  const job = key === 'gusto' ? id(i.externalJob) : null;
  if (
    !(
      await db.query("SELECT FROM members WHERE tenant_id=$1 AND id=$2 AND state='active'", [
        c.actor.tenantId,
        id(i.memberId),
      ])
    ).rowCount
  )
    return lost('Active member unavailable.');
  await db.query(
    'INSERT INTO provider_member_links(tenant_id,connection_id,member_id,external_key,external_job) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,connection_id,member_id) DO UPDATE SET external_key=EXCLUDED.external_key,external_job=EXCLUDED.external_job',
    [c.actor.tenantId, x.id, i.memberId, ext, job],
  );
  return { memberId: i.memberId, externalKey: ext, externalJob: job };
}
function normalize(key: Partner, operation: string, data: Wire): Wire {
  if (!(operations[key] as readonly string[]).includes(operation)) return bad('Unknown provider operation.');
  if (operation === 'agreement.draft') {
    source(data.sourceKind);
    const revision = Number(data.revision);
    if (!Number.isInteger(revision) || revision < 1) return bad('A current source revision is required.');
    return {
      sourceKind: data.sourceKind,
      sourceId: id(data.sourceId),
      revision,
      documentKind: docKind(data.documentKind),
      templateId: id(data.templateId),
      signerRole: label(data.signerRole),
      includeWorkDetails: data.includeWorkDetails === true,
      ...(data.scopeMessage?{scopeMessage:label(data.scopeMessage,2000)}:{}),
      contactId: data.contactId ? id(data.contactId) : null,
    };
  }
  if(operation==='camera.sync')return {propertyId:id(data.propertyId)};
  if(operation==='audience.sync')return {audience:label(data.audience)};
  if (operation === 'property.measure') {
    if (!Number.isInteger(data.revision) || Number(data.revision) < 1)
      return bad('Supply the current property revision.');
    return { propertyId: id(data.propertyId), revision: Number(data.revision) };
  }
  if (operation === 'agreement.send') return { envelopeId: id(data.envelopeId) };
  if (operation === 'payroll.sync') return { periodId: id(data.periodId), payrollId: id(data.payrollId) };
  return {};
}
export async function enqueue(
  db: PoolClient,
  c: WorkContext,
  key: Partner,
  i: { commandId: string; operation: string; inputs: Wire },
) {
  const x = await installation(db, c.actor.tenantId, key),
    t = c.actor.tenantId,
    work = id(i.commandId);
  capability(db, c, x, scopeOf[key]);
  const validated = normalize(key, i.operation, row(i.inputs));
  if (validated.includeWorkDetails && x.configuration.businessPro !== true)
    return forbidden('Extended work fields require DocuSign Business Pro.');
  const fingerprint = digest({ operation: i.operation, values: validated });
  const prior = (
    await db.query(
      'SELECT p.member_id,p.input_hash,j.status FROM provider_operations p JOIN connector_jobs j USING(tenant_id,id) WHERE p.tenant_id=$1 AND p.id=$2 AND p.connection_id=$3',
      [t, work, x.id],
    )
  ).rows[0];
  if (prior) {
    if (prior.member_id !== c.actor.memberId || !prior.input_hash.equals(fingerprint))
      return conflict('Command ID was reused with different data.');
    return { id: work, status: prior.status };
  }
  await db.query(
    "INSERT INTO connector_jobs(tenant_id,id,connection_id,operation,idempotency_key,payload_ref,run_at,status) VALUES($1,$2::uuid,$3,$4,$2::uuid::text,$2::uuid::text,now(),'ready')",
    [t, work, x.id, i.operation],
  );
  await db.query(
    'INSERT INTO provider_operations(tenant_id,id,connection_id,member_id,inputs,input_hash) VALUES($1,$2,$3,$4,$5,$6)',
    [t, work, x.id, c.actor.memberId, validated, fingerprint],
  );
  return { id: work, status: 'ready' };
}
function money(v: string) {
  const amount = BigInt(v);
  const magnitude = amount < 0n ? -amount : amount;
  return (amount < 0n ? '-' : '') + magnitude / 100n + '.' + String(magnitude % 100n).padStart(2, '0');
}
export function payrollTips(extras: {kind: string; amount: string}[]) {
  const tips = extras.filter(row => row.kind === 'invoice_tip' || row.kind === 'tip_adjustment');
  return money(tips.reduce((sum, row) => sum + BigInt(row.amount), 0n).toString());
}
async function payroll(db: PoolClient, c: WorkContext, x: Installed, i: Wire): Promise<PayrollInput> {
  const t = c.actor.tenantId,
    p = (
      await db.query(
        "SELECT id,to_char(starts_on,'YYYY-MM-DD') AS start,to_char(ends_on,'YYYY-MM-DD') AS end FROM pay_periods WHERE tenant_id=$1 AND id=$2 AND status IN ('approved','paid')",
        [t, id(i.periodId)],
      )
    ).rows[0];
  if (!p) return lost('Use an approved payroll period.');
  const totals = (
    await db.query(
      `SELECT e.member_id,sum(coalesce(o.regular,extract(epoch from(e.ended_at-e.started_at))::bigint))::int regular,
 sum(coalesce(o.overtime,0))::int overtime,sum(coalesce(o.double,0))::int double FROM time_entries e
 LEFT JOIN LATERAL(SELECT sum(regular_seconds) regular,sum(overtime_seconds) overtime,sum(double_seconds) double FROM overtime_buckets b WHERE(b.tenant_id,b.time_entry_id)=(e.tenant_id,e.id)) o ON true
 WHERE e.tenant_id=$1 AND e.pay_period_id=$2 AND e.approved_at IS NOT NULL AND e.ended_at IS NOT NULL AND e.is_payable GROUP BY e.member_id`,
      [t, p.id],
    )
  ).rows;
  const extras = (
    await db.query(
      "SELECT member_id,kind,source_id,amount_minor::text AS amount FROM payroll_extras WHERE tenant_id=$1 AND pay_period_id=$2 AND currency='USD' ORDER BY source_id",
      [t, p.id],
    )
  ).rows;
  const people = new Set([...totals, ...extras].map((e) => str(e.member_id)));
  const mapped = (
    await db.query(
      'SELECT member_id,external_key,external_job FROM provider_member_links WHERE tenant_id=$1 AND connection_id=$2',
      [t, x.id],
    )
  ).rows;
  const employees: PayrollEmployee[] = [];
  for (const member of people) {
    const link = mapped.find((e) => e.member_id === member);
    if (!link) return bad('Map each employee with approved amounts before exporting.');
    const time = totals.find((e) => e.member_id === member),
      e = extras.filter((v) => v.member_id === member);
    employees.push({
      employeeId: link.external_key,
      jobId: link.external_job,
      hours: { regular: time?.regular ?? 0, overtime: time?.overtime ?? 0, double: time?.double ?? 0 },
      reimbursements: e
        .filter((v) => v.kind === 'expense_reimbursement')
        .map((v) => ({ id: v.source_id, amount: money(v.amount) })),
      commissions: money(e.filter(v=>v.kind==='commission').reduce((n,v)=>n+BigInt(v.amount),0n).toString()),
      tips: payrollTips(e),
    });
  }
  if (!employees.length) return bad('The selected period has no approved payable entries.');
  return { payrollId: id(i.payrollId), start: p.start, end: p.end, employees };
}
async function execute(
  db: PoolClient,
  c: WorkContext,
  x: Installed,
  work: { id: string; operation: string; inputs: Wire },
  pool:Pool, camera?:CameraBatch,
) {
  const i = work.inputs,
    t = c.actor.tenantId,
    sandbox = x.mode === 'simulator' ? new PartnerSimulator(db, t, x.id) : null;
  if(work.operation==='zap.deliver')return (await import('./marketplace-zaps.ts')).deliverZap(db,c,x,i);
  const sourceResource = (x.provider_key==='mailchimp'||x.provider_key==='companycam')?'clients':x.provider_key==='ply'?'jobs':work.operation.startsWith('agreement')
    ? i.sourceKind
      ? source(i.sourceKind)
      : 'clients'
    : x.provider_key === 'gusto'
      ? 'timesheets'
      : x.provider_key === 'deep_lawn'
        ? 'clients'
        : ['google_local_services', 'yelp'].includes(x.provider_key)
          ? 'requests'
          : 'schedule';
  capability(db, c, x, scopeOf[x.provider_key], {
    id: str(i.sourceId) || x.id,
    resource: sourceResource,
    action: 'read',
  });
  const owner = await delegated(db, t, x.member_id, x.grant_id);
  capability(db, owner, x, scopeOf[x.provider_key], {
    resource: sourceResource,
    action: 'read',
    id: str(i.sourceId) || x.id,
  });
  if(work.operation==='camera.sync')return (await import('./marketplace-camera.ts')).syncCamera(db,c,x,i,work.id,pool,camera);
  if(work.operation==='audience.sync')return (await import('./marketplace-audiences.ts')).audienceBatch(db,c,x,i,work.id);
  if(work.operation==='ply.reserve')return (await import('./supplier-materials.ts')).bookedReservation(db,c,x,id(i.reservationId));
  if (work.operation === 'agreement.draft') {
    const isQuote = i.sourceKind === 'quote';
    const subject = (
      await db.query(
        `SELECT s.id,s.client_id,s.property_id,s.${isQuote ? 'quote_number' : 'job_number'}::text number,s.${isQuote ? 'revision' : 'version'} revision,c.display_name,p.address_line,p.city,p.region,p.postal_code
 FROM ${isQuote ? 'quotes' : 'jobs'} s JOIN clients c ON(c.tenant_id,c.id)=(s.tenant_id,s.client_id) LEFT JOIN properties p ON(p.tenant_id,p.id)=(s.tenant_id,s.property_id) WHERE s.tenant_id=$1 AND s.id=$2`,
        [t, id(i.sourceId)],
      )
    ).rows[0];
    if (!subject || Number(subject.revision) !== Number(i.revision))
      return conflict('Source revision changed. Create a draft for the current scope.');
    if (i.includeWorkDetails && x.configuration.businessPro !== true)
      return forbidden('Extended work fields require DocuSign Business Pro.');
    if(i.documentKind==='service_contract'||i.documentKind==='change_order')capability(db,c,x,'agreement:write',undefined,{feature:i.documentKind==='service_contract'?'GAP-003':'GAP-004'});
    const existing = (
      await db.query(
        'SELECT id,snapshot FROM partner_envelopes WHERE tenant_id=$1 AND connection_id=$2 AND coalesce(quote_id,job_id)=$3 AND scope_revision=$4 AND document_kind=$5',
        [t, x.id, subject.id, subject.revision, i.documentKind],
      )
    ).rows[0];
    if(existing){if(i.scopeMessage && existing.snapshot.message!==i.scopeMessage)return conflict('This job revision already has a different change order. Update the job scope to start a new revision.');return {id:existing.id};}
    const contact = (
      await db.query(
        `SELECT c.display_name,m.normalized_value AS email FROM contacts c JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id) AND m.kind='email' WHERE c.tenant_id=$1 AND c.client_id=$2 AND ($3::uuid IS NULL OR c.id=$3) ORDER BY c.billing_contact DESC,m.is_primary DESC,c.id,m.id LIMIT 1`,
        [t, subject.client_id, i.contactId ?? null],
      )
    ).rows[0];
    if (!contact) return bad('The customer needs a signing contact with an email address.');
    const fields: Record<string, string> = {
      'Client Name': subject.display_name,
      'Client Email': contact.email,
    };
    if (i.includeWorkDetails) {
      fields[isQuote ? 'Quote Number' : 'Job Number'] = subject.number;
      fields['Property Address'] = [subject.address_line, subject.city, subject.region, subject.postal_code]
        .filter(Boolean)
        .join(', ');
      fields['Scope Revision'] = String(subject.revision);
    }
    const snapshot = {
      key: work.id,
      templateId: id(i.templateId),
      role: label(i.signerRole),
      name: contact.display_name,
      email: contact.email,
      fields,
      ...(i.scopeMessage?{message:label(i.scopeMessage,2000)}:{}),
    };
    const port = sandbox ?? new DocuSign(await credentials(db, t, x));
    const remote = await port.draft(snapshot);
    return (
      await db.query(
        `INSERT INTO partner_envelopes(tenant_id,connection_id,client_id,quote_id,job_id,external_envelope_id,document_kind,scope_revision,snapshot_sha256,snapshot,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'draft') RETURNING id,state`,
        [
          t,
          x.id,
          subject.client_id,
          isQuote ? subject.id : null,
          isQuote ? null : subject.id,
          remote,
          i.documentKind,
          subject.revision,
          digest(snapshot),
          snapshot,
        ],
      )
    ).rows[0];
  }
  if (work.operation === 'agreement.send') {
    const e = (
      await db.query(
        `SELECT e.id,e.external_envelope_id,e.document_kind,e.state,e.scope_revision,coalesce(j.version,q.revision) AS current_revision FROM partner_envelopes e LEFT JOIN jobs j ON(j.tenant_id,j.id)=(e.tenant_id,e.job_id) LEFT JOIN quotes q ON(q.tenant_id,q.id)=(e.tenant_id,e.quote_id) WHERE e.tenant_id=$1 AND e.connection_id=$2 AND e.id=$3 FOR UPDATE OF e`,
        [t, x.id, id(i.envelopeId)],
      )
    ).rows[0];
    if (!e) return lost('Agreement unavailable.');
    if(e.document_kind==='service_contract'||e.document_kind==='change_order')capability(db,c,x,'agreement:write',undefined,{feature:e.document_kind==='service_contract'?'GAP-003':'GAP-004'});
    if (e.state === 'draft') {
      if(Number(e.scope_revision)!==Number(e.current_revision))return conflict('The source scope changed after drafting. Create an envelope for the current revision.');
      const port = sandbox ?? new DocuSign(await credentials(db, t, x));
      await port.send(e.external_envelope_id);
      await db.query("UPDATE partner_envelopes SET state='sent' WHERE tenant_id=$1 AND id=$2", [t, e.id]);
    }
    return { id: e.id, state: e.state === 'draft' ? 'sent' : e.state };
  }
  if (work.operation === 'lead.subscribe') {
    const old = row(x.configuration.subscription);
    if (old.id && Date.parse(str(old.expiresAt)) > Date.now() + 3*3600000)
      return { id: old.id, expiresAt: old.expiresAt };
    let subscription: { id: string; expiresAt: string };
    if (sandbox) {
      subscription = { id: work.id, expiresAt: new Date(Date.now() + 14 * 86400000).toISOString() };
      await sandbox.write('subscription', subscription);
    } else {
      const port = await import('../../connectors/src/yelp-leads.ts'),
        auth = await credentials(db, t, x);
      const url = new URL(process.env.FSM_PUBLIC_API_ORIGIN ?? 'http://localhost');
      if (url.protocol !== 'https:') return bad('Publish an HTTPS webhook origin for Yelp.');
      subscription = await port.subscribeYelp(
        auth,
        url.origin + '/v1/partner-callbacks/' + t + '/yelp/' + x.id,
      );
      if (old.id) await port.unsubscribeYelp(auth, str(old.id));
    }
    await db.query(
      "UPDATE provider_settings SET configuration=jsonb_set(configuration,'{subscription}',$3::jsonb) WHERE tenant_id=$1 AND connection_id=$2",
      [t, x.id, JSON.stringify(subscription)],
    );
    const future = randomUUID();
    await db.query(
      "INSERT INTO connector_jobs(tenant_id,id,connection_id,operation,idempotency_key,payload_ref,run_at,status) VALUES($1,$2,$3,'lead.subscribe',$4,$2::uuid::text,$5::timestamptz-interval '2 hours','ready') ON CONFLICT(tenant_id,connection_id,operation,idempotency_key) DO NOTHING",
      [t, future, x.id, 'renew/' + subscription.id, subscription.expiresAt],
    );
    await db.query(
      'INSERT INTO provider_operations(tenant_id,id,connection_id,member_id,inputs,input_hash) SELECT $1,$2,$3,$4,jsonb_build_object(),$5 WHERE EXISTS(SELECT FROM connector_jobs WHERE tenant_id=$1 AND id=$2) ON CONFLICT DO NOTHING',
      [t, future, x.id, c.actor.memberId, digest({})],
    );
    return subscription;
  }
  if (work.operation === 'property.measure') return fetchMeasurement(db, c, x, i, work.id);
  if (work.operation === 'booking.publish') {
    const generation = (
      await db.query(
        'SELECT floor(extract(epoch from run_at))::int generation FROM connector_jobs WHERE tenant_id=$1 AND id=$2',
        [t, work.id],
      )
    ).rows[0].generation;
    return publishBookingInventory(db, c, x, work.id, generation);
  }
  if (work.operation === 'payroll.sync') {
    const input = await payroll(db, c, x, i),
      port = sandbox ?? new Gusto(await credentials(db, t, x));
    return { id: await port.syncApproved(input), employees: input.employees.length };
  }
  if (work.operation === 'fleet.refresh') {
    const port = sandbox ?? (x.provider_key==='fleetsharp'||x.provider_key==='force'?new (await import('../../connectors/src/licensed-fleet.ts')).LicensedFleet(x.provider_key,await credentials(db,t,x)):new Azuga(await credentials(db, t, x)));
    const points = await port.latest();
    for (const p of points)
      await db.query(
        `INSERT INTO fleet_positions(tenant_id,connection_id,vehicle_key,point,motion_state,observed_at,assigned_to) VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,$6,$7,(SELECT member_id FROM provider_member_links WHERE tenant_id=$1 AND connection_id=$2 AND external_key=$3)) ON CONFLICT(tenant_id,connection_id,vehicle_key,observed_at) DO NOTHING`,
        [t, x.id, p.vehicleId, p.longitude, p.latitude, p.motion, p.observedAt],
      );
    return { observations: points.length };
  }
  return bad('Unknown provider command.');
}
export async function tenantTransaction<T>(
  pool: Pool,
  t: string,
  fn: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [id(t)]);
    const out = await partnerCredentialContext.run(pool, () => fn(db));
    await db.query('COMMIT');
    return out;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export async function runPartnerWork(pool: Pool, tenantId: string) {
  const work = await tenantTransaction(
    pool,
    tenantId,
    async (db) =>
      (
        await db.query(
          `WITH due AS (SELECT j.id FROM connector_jobs j JOIN provider_operations p USING(tenant_id,id) WHERE j.tenant_id=$1 AND j.status IN('ready','retry','running') AND j.run_at<=now() AND (j.lease_until IS NULL OR j.lease_until<=now()) ORDER BY j.run_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
 UPDATE connector_jobs j SET status='running',attempts=j.attempts+1,lease_until=now()+interval '2 minutes' FROM due WHERE j.tenant_id=$1 AND j.id=due.id RETURNING j.id,j.attempts`,
          [tenantId],
        )
      ).rows[0],
  );
  if (!work) return false;
  try {
    const processJob = (camera?: CameraBatch) =>
      tenantTransaction(pool, tenantId, async (db) => {
        const j = (
          await db.query(
            `SELECT j.id,j.operation,c.provider_key,j.connection_id,p.member_id,p.inputs FROM connector_jobs j JOIN provider_operations p USING(tenant_id,id) JOIN connector_connections c ON(c.tenant_id,c.id)=(j.tenant_id,j.connection_id) WHERE j.tenant_id=$1 AND j.id=$2 AND j.status='running' AND j.attempts=$3 FOR UPDATE OF j`,
            [tenantId, work.id, work.attempts]
          )
        ).rows[0];
        if (!j) return;
        const x = await installation(db, tenantId, j.provider_key, j.connection_id);
        const authority = await delegated(db, tenantId, j.member_id, x.grant_id);
        const result = await execute(db, authority, x, j, pool, camera);
        if (typeof result === 'function') return result;
        await db.query(
          "UPDATE connector_jobs SET status='done',lease_until=NULL,last_error_detail=NULL WHERE tenant_id=$1 AND id=$2",
          [tenantId, j.id]
        );
        await db.query('UPDATE provider_operations SET result=$3 WHERE tenant_id=$1 AND id=$2', [
          tenantId,
          j.id,
          result
        ]);
        await db.query('UPDATE connector_connections SET last_sync_at=now() WHERE tenant_id=$1 AND id=$2', [
          tenantId,
          x.id
        ]);
      });
    const download = await processJob();
    if (download)
      await download(async (batch:CameraBatch) => {
        await processJob(batch);
      });
  } catch (e) {
    const code = (e as { code?: string }).code,
      known =
        e instanceof ProviderError ||
        ['CONFLICT', 'NOT_FOUND', 'INVALID_INPUT', 'FORBIDDEN'].includes(code ?? '');
    const retry = e instanceof ProviderError ? ['transient', 'conflict'].includes(e.category) : !known;
    await tenantTransaction(pool, tenantId, async (db) => {
      await db.query(
        `UPDATE connector_jobs SET status=$4,lease_until=NULL,last_error_class=$5,last_error_detail=$6,run_at=now()+interval '1 second'*least(600,5*power(2,least(attempts,8))) WHERE tenant_id=$1 AND id=$2 AND attempts=$3 AND status='running'`,
        [
          tenantId,
          work.id,
          work.attempts,
          retry && work.attempts < 8 ? 'retry' : 'dead',
          e instanceof ProviderError ? e.category : (code ?? 'internal'),
          known && e instanceof Error ? e.message : 'Provider operation could not finish.',
        ],
      );
    });
    if (!known) throw e;
  }
  return true;
}
