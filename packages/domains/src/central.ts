import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, type Evidence, type Grant, type TrustedPolicyContext } from '../../policy/src/index.ts';
import type { IdentityPrincipal } from './identity.ts';
import { enqueueEncryptedMail } from './client-hub-mail.ts';
import { day, id, WorkError } from './workforce-access.ts';
import { financialCommand } from './financial-ledger.ts';
export type CentralContext = { actor: IdentityPrincipal; policy: TrustedPolicyContext };
export type Basis = 'issued_invoices' | 'payments' | 'paid_invoices';
const deny = (): never => {
  throw new WorkError('FORBIDDEN', 'Head-office access is unavailable for this location.');
};
const bad = (s: string): never => {
  throw new WorkError('INVALID_INPUT', s);
};
const title = (s: string) =>
  typeof s === 'string' && s.trim().length > 0 && s.trim().length <= 120
    ? s.trim()
    : bad('Enter a name between 1 and 120 characters.');
const hash = (s: string) => createHash('sha256').update(s).digest();
export async function contracts(db: PoolClient, t: string) {
  const rows = (
    await db.query<{ capability: 'central' | 'linked_accounts' }>(
      "SELECT capability FROM policy_grant_scopes WHERE tenant_id=$1 AND capability IN('central','linked_accounts') AND effective_during @> statement_timestamp()",
      [t],
    )
  ).rows;
  return rows.map((r) => r.capability);
}
export async function linkedAccounts(db: PoolClient, c: CentralContext) {
  const rows = (
    await db.query<{ id: string; name: string; member_id: string; role: string }>(
      'SELECT * FROM fsm.switchable_locations($1)',
      [c.actor.sessionId],
    )
  ).rows;
  const p = {
    ...c.policy,
    evidence: {
      ...c.policy.evidence,
      transition: { current: 'active', expected: 'active', permitted: true },
    },
    account: { ...c.policy.account, contracts: await contracts(db, c.actor.tenantId) },
    principal: { ...c.policy.principal, locationIds: rows.map((r) => r.id) },
  };
  return rows.filter(
    (r) =>
      authorize(p, {
        featureId: 'FR-01',
        operation: 'write',
        surface: 'api',
        target: { tenantId: c.actor.tenantId, id: r.id, locationId: r.id, ownerId: c.actor.memberId },
      }).allowed,
  );
}
export async function head(db: PoolClient, c: CentralContext, bootstrap = false) {
  const t = c.actor.tenantId,
    products = await contracts(db, t);
  if (!products.includes('central')) deny();
  if (bootstrap && c.actor.roleKey === 'owner')
    await db.query(
      "INSERT INTO central_memberships(tenant_id,member_id,invited_by,state,can_manage_units,can_view_finances) VALUES($1,$2,$2,'active',true,true) ON CONFLICT DO NOTHING",
      [t, c.actor.memberId],
    );
  const m =
    (
      await db.query<{ id: string; manage: boolean; financial: boolean }>(
        "SELECT id,can_manage_units manage,can_view_finances financial FROM central_memberships WHERE tenant_id=$1 AND member_id=$2 AND state='active'",
        [t, c.actor.memberId],
      )
    ).rows[0] ?? deny();
  const locations = (
    await db.query<{ id: string; locationId: string; name: string; state: string }>(
      `SELECT u.id,u.location_id AS "locationId",u.name,CASE WHEN u.revoked_at IS NOT NULL THEN 'revoked' WHEN u.accepted_at IS NULL THEN 'pending' ELSE 'accepted' END state FROM central_units u JOIN central_member_units a ON(a.tenant_id,a.unit_id)=(u.tenant_id,u.id)
 WHERE u.tenant_id=$1 AND a.membership_id=$2 ORDER BY u.name,u.id`,
      [t, m.id],
    )
  ).rows;
  const kind = m.manage ? ('central_admin' as const) : ('central_analyst' as const);
  const grants = (
    await db.query<Grant>(
      "SELECT capability resource,action,'all' scope,'allow' effect FROM principal_capabilities WHERE principal=$1",
      [kind],
    )
  ).rows;
  const p: TrustedPolicyContext = {
    ...c.policy,
    account: { ...c.policy.account, contracts: products },
    principal: {
      ...c.policy.principal,
      kind,
      id: c.actor.memberId,
      featureScopes: [
        'JC-01',
        ...(m.manage ? ['JC-02', 'JC-03', 'FR-02'] : []),
        ...(m.financial
          ? [
              'JC-04',
              'JC-05',
              'JC-06',
              'JC-07',
              'JC-08',
              'JC-09',
              'JC-10',
              'JC-11',
              'JC-12',
              'JC-13',
              'FR-03',
            ]
          : []),
        ...(m.manage && m.financial ? ['JC-14'] : []),
      ],
      locationIds: [t, ...locations.filter((l) => l.state === 'accepted').map((l) => l.locationId)],
    },
    grants,
  };
  function permit(featureId: string, locationId: string, write = false, extra: Evidence = {}) {
    const target = { id: locationId, locationId, tenantId: t };
    let evidence = { ...p.evidence, ...extra };
    if (featureId === 'FR-03' || featureId==='JC-08') {
      const prerequisite=featureId==='FR-03'?'JC-04':'JC-07';
      const nested = authorize(p, { featureId: prerequisite, operation: 'read', surface: 'api', target });
      evidence = {
        ...evidence,
        requiredChecks: [{ kind: 'export', featureId: prerequisite, targetId: locationId }],
        nestedChecks: [{ kind: 'export', decision: nested }],
      };
    }
    if (
      !authorize(
        { ...p, evidence },
        { featureId, surface: 'api', operation: write ? 'write' : 'read', target },
      ).allowed
    )
      deny();
  }
  function accepted(uid: string, financial = true) {
    const loc = locations.find((l) => l.id === id(uid) && l.state === 'accepted');
    if (!loc || (financial && !m.financial)) return deny();
    return loc;
  }
  return { t, m, locations, permit, accepted };
}
export async function headOffice(db: PoolClient, c: CentralContext) {
  const h = await head(db, c, true);
  h.permit('JC-01', h.t);
  const {centralDates}=await import('./central-reports.ts');
  const dates=await centralDates(db,h.t);
  return { defaultFrom:dates.from,defaultUntil:dates.until,tenantId: h.t, canManage: h.m.manage, canViewFinances: h.m.financial, locations: h.locations };
}
export async function inviteUnit(
  db: PoolClient,
  c: CentralContext,
  i: { commandId: string; locationId: string; name: string; email: string },
) {
  const h = await head(db, c, true);
  h.permit('JC-02', h.t, true);
  const loc = id(i.locationId),
    name = title(i.name),
    email = i.email?.trim().toLowerCase();
  if (loc === h.t || !email || !/^\S+@[^\s@]+\.\S+$/.test(email) || email.length > 320)
    bad('Choose another location and enter its administrator email.');
  return financialCommand(db, c, 'central.invited', i, async () => {
    const token = randomBytes(32).toString('base64url');
    const u = (
      await db.query(
        `INSERT INTO central_units(tenant_id,location_id,inviter_id,invitation_digest,invite_expires_at,name)
    VALUES($1,$2,$3,$4,now()+interval '7 days',$5) ON CONFLICT(tenant_id,location_id) DO UPDATE SET
      name=excluded.name,inviter_id=excluded.inviter_id,invitation_digest=excluded.invitation_digest,
      invite_expires_at=excluded.invite_expires_at,revoked_at=NULL,accepted_at=NULL,consented_by=NULL
    WHERE central_units.accepted_at IS NULL OR central_units.revoked_at IS NOT NULL RETURNING id`,
        [h.t, loc, c.actor.memberId, hash(token), name],
      )
    ).rows[0];
    if (!u) return bad('This unit has already consented.');
    await db.query(
      'INSERT INTO central_member_units(tenant_id,membership_id,unit_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
      [h.t, h.m.id, u.id],
    );
    const uri = new URL('/join', process.env.FSM_CENTRAL_ORIGIN ?? 'http://localhost:3103');
    if (process.env.NODE_ENV === 'production' && uri.protocol !== 'https:')
      bad('Configure an HTTPS Central origin.');
    uri.hash = h.t + '.' + u.id + '.' + token;
    const msg = {
      recipient: email,
      subject: 'Invitation to join Fieldwork Central',
      body:
        'An administrator of ' +
        name +
        ' can accept this invitation within seven days. Sign in to the invited location to consent to head-office access.\n\n' +
        uri,
    };
    if (process.env.FSM_HUB_MAIL_MODE === 'production') await enqueueEncryptedMail(db, h.t, msg);
    else if (process.env.NODE_ENV === 'production') bad('Configure production email delivery.');
    else
      await db.query(
        'INSERT INTO fsm_hub_mail.local_central_mailbox(tenant_id,id,recipient,subject,body_text,unit_id) VALUES($1,$2,$3,$4,$5,$6)',
        [h.t, randomUUID(), email, msg.subject, msg.body, u.id],
      );
    return { id: u.id, state: 'pending' };
  });
}
export async function acceptUnit(
  db: PoolClient,
  c: CentralContext,
  i: { headId: string; unitId: string; token: string },
) {
  if (!['owner', 'admin'].includes(c.actor.roleKey) || !i.token || !/^[A-Za-z0-9_-]{43}$/.test(i.token))
    deny();
  const own = c.actor.tenantId,
    hq = id(i.headId);
  await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [hq]);
  const allowed = (await contracts(db, hq)).includes('central');
  const u = allowed
    ? (
        await db.query(
          `UPDATE central_units SET accepted_at=coalesce(accepted_at,now()),consented_by=coalesce(consented_by,$5)
   WHERE tenant_id=$1 AND id=$2 AND location_id=$3 AND invitation_digest=$4 AND revoked_at IS NULL AND invite_expires_at>now()
   AND (consented_by IS NULL OR consented_by=$5) RETURNING id`,
          [hq, id(i.unitId), own, hash(i.token), c.actor.identityId],
        )
      ).rows[0]
    : null;
  await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [own]);
  if (!u) deny();
  return { id: u.id, state: 'accepted' };
}
export async function centralMemberDirectory(db:PoolClient,c:CentralContext,search:string,after:string|null,limit:number) {
  const h=await head(db,c);
  h.permit('JC-03',h.t);
  if(search.length>150 || !Number.isInteger(limit) || limit<1 || limit>100) bad('Invalid member search.');
  const locations=h.locations.filter(u=>u.state==='accepted').map(u=>u.id);
  const members=(await db.query(`SELECT m.id,m.display_name AS name,coalesce(cm.state,'eligible') state,
    coalesce(cm.can_manage_units,false) AS "canManage",coalesce(cm.can_view_finances,false) AS "canViewFinances",
    (SELECT max(s.authenticated_at)::text FROM access_sessions s WHERE s.tenant_id=m.tenant_id AND s.member_id=m.id) AS "lastLogin",
    ARRAY(SELECT u.unit_id FROM central_member_units u WHERE u.tenant_id=m.tenant_id AND u.membership_id=cm.id AND u.unit_id=ANY($5::uuid[]) ORDER BY u.unit_id) AS "unitIds", m.id=$6 AS self
    FROM members m LEFT JOIN central_memberships cm ON(cm.tenant_id,cm.member_id)=(m.tenant_id,m.id)
    WHERE m.tenant_id=$1 AND m.state='active' AND strpos(lower(m.display_name),lower($2))>0
    AND NOT EXISTS(SELECT FROM central_member_units u JOIN central_units l ON(l.tenant_id,l.id)=(u.tenant_id,u.unit_id)
      WHERE u.tenant_id=m.tenant_id AND u.membership_id=cm.id AND l.revoked_at IS NULL AND l.accepted_at IS NOT NULL AND NOT u.unit_id=ANY($5))
    AND ($3::uuid IS NULL OR (lower(m.display_name),m.id)>(SELECT lower(x.display_name),x.id FROM members x WHERE x.tenant_id=$1 AND x.id=$3))
    ORDER BY lower(m.display_name),m.id LIMIT $4`,[h.t,search.trim(),after?id(after):null,limit+1,locations,c.actor.memberId])).rows;
  return {members:members.slice(0,limit),next:members.length>limit?members[limit-1].id:null};
}
export async function changeCentralAccess(
  db: PoolClient,
  c: CentralContext,
  i: {
    commandId: string;
    memberId: string;
    unitIds: string[];
    canManage: boolean;
    canViewFinances: boolean;
    active: boolean;
  },
) {
  const h = await head(db, c, true);
  h.permit('JC-03', h.t, true);
  const units = [...new Set(i.unitIds.map(id))];
  if (units.some((u) => !h.locations.some((l) => l.id === u && l.state === 'accepted'))) deny();
  return financialCommand(db, c, 'central.member.changed', i, async () => {
    const member =
      (
        await db.query("SELECT id FROM members WHERE tenant_id=$1 AND id=$2 AND state='active'", [
          h.t,
          id(i.memberId),
        ])
      ).rows[0] ?? deny();
    const hidden=await db.query(`SELECT FROM central_memberships cm JOIN central_member_units a ON(a.tenant_id,a.membership_id)=(cm.tenant_id,cm.id)
      JOIN central_units u ON(u.tenant_id,u.id)=(a.tenant_id,a.unit_id) WHERE cm.tenant_id=$1 AND cm.member_id=$2 AND u.accepted_at IS NOT NULL AND u.revoked_at IS NULL
      AND NOT u.id=ANY($3::uuid[]) LIMIT 1`, [h.t,member.id,h.locations.filter(u=>u.state==='accepted').map(u=>u.id)]);
    if (hidden.rowCount) deny();
    if (member.id === c.actor.memberId && (!i.canManage || !i.active))
      bad('Another active manager must change your own management access.');
    const m = (
      await db.query(
        `INSERT INTO central_memberships(tenant_id,member_id,invited_by,state,can_manage_units,can_view_finances) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,member_id) DO UPDATE SET state=excluded.state,can_manage_units=excluded.can_manage_units,can_view_finances=excluded.can_view_finances RETURNING id`,
        [
          h.t,
          member.id,
          c.actor.memberId,
          i.active ? 'active' : 'deactivated',
          i.canManage,
          i.canViewFinances,
        ],
      )
    ).rows[0];
    await db.query('DELETE FROM central_member_units a USING central_units u WHERE (a.tenant_id,a.unit_id)=(u.tenant_id,u.id) AND a.tenant_id=$1 AND a.membership_id=$2 AND u.accepted_at IS NOT NULL AND u.revoked_at IS NULL', [h.t,m.id]);
    await db.query(
      'INSERT INTO central_member_units(tenant_id,membership_id,unit_id) SELECT $1,$2,unnest($3::uuid[])',
      [h.t, m.id, units],
    );
    return { id: m.id, state: i.active ? 'active' : 'deactivated' };
  });
}
export type FinancialScope = { unitIds?: string[]; from: string; until: string };
function period(i: FinancialScope) {
  const from = day(i.from),
    until = day(i.until);
  if (until <= from) bad('End date must follow the start date.');
  return { from, until };
}
export async function centralFinancials(
  db: PoolClient,
  c: CentralContext,
  i: FinancialScope,
  feature = 'JC-04',
) {
  const h = await head(db, c),
    dates = period(i),
    units = i.unitIds ?? h.locations.filter((l) => l.state === 'accepted').map((l) => l.id);
  const out = [];
  for (const uid of new Set(units)) {
    const loc = h.accepted(uid);
    h.permit(
      feature,
      loc.locationId,
      feature === 'FR-03',
      feature === 'FR-03'
        ? {
            exportTicket: {
              targetId: loc.locationId,
              requesterId: c.actor.memberId,
              expiresAt: new Date(Date.now() + 60000).toISOString(),
            },
          }
        : {},
    );
    const rows = (
      await db.query(
        `SELECT currency,basis,sum(pretax_minor)::text "pretaxMinor",sum(tax_minor)::text "taxMinor",count(*)::int count
   FROM fsm.central_financial_basis($1,$2) WHERE business_date>=$3 AND business_date<$4 GROUP BY currency,basis ORDER BY currency,basis`,
        [c.actor.sessionId, uid, dates.from, dates.until],
      )
    ).rows;
    out.push({ unitId: uid, name: loc.name, totals: rows });
  }
  return out;
}
const bases = new Set<Basis>(['issued_invoices', 'paid_invoices', 'payments']);
export async function assignRoyalty(
  db: PoolClient,
  c: CentralContext,
  i: {
    commandId: string;
    unitIds: string[];
    name: string;
    basis: Basis;
    rateBps: number;
    effectiveFrom: string;
    effectiveUntil?: string | null;
  },
) {
  const h = await head(db, c),
    from = day(i.effectiveFrom),
    until = i.effectiveUntil ? day(i.effectiveUntil) : null;
  if (
    !bases.has(i.basis) ||
    !Number.isInteger(i.rateBps) ||
    i.rateBps < 0 ||
    i.rateBps > 10000 ||
    !i.unitIds?.length ||
    (until && until <= from)
  )
    bad('Enter valid rule dates, rate and location assignments.');
  const units = [...new Set(i.unitIds.map(id))];
  for (const uid of units) {
    const l = h.accepted(uid);
    h.permit('JC-14', l.locationId, true, {
      royalty: { preTax: true, basis: i.basis, locationId: l.locationId },
    });
  }
  return financialCommand(db, c, 'central.royalty.rule', i, async () => {
    const name = title(i.name);
    const prior = (
      await db.query(
        'SELECT id,revision,effective_from::text,effective_until::text FROM royalty_rules WHERE tenant_id=$1 AND name=$2 ORDER BY revision DESC LIMIT 1',
        [h.t, name],
      )
    ).rows[0];
    const overlap = await db.query(
      'SELECT FROM royalty_rules r JOIN royalty_assignments a ON(a.tenant_id,a.rule_id)=(r.tenant_id,r.id) WHERE r.tenant_id=$1 AND r.name=$2 AND a.unit_id=ANY($3::uuid[]) AND r.effective_from >= $4 LIMIT 1',
      [h.t,name,units,from],
    );
    if (overlap.rowCount) bad('New revisions must start after the previous revision for each assigned location.');
    const row = (
      await db.query(
        'INSERT INTO royalty_rules(tenant_id,name,revision,basis,rate,effective_from,effective_until,changed_by) VALUES($1,$2,$3,$4,$5::numeric/10000,$6,$7,$8) RETURNING id',
        [h.t, name, 1 + (prior?.revision ?? 0), i.basis, i.rateBps, from, until, c.actor.memberId],
      )
    ).rows[0];
    await db.query(
      'INSERT INTO royalty_assignments(tenant_id,rule_id,unit_id) SELECT $1,$2,unnest($3::uuid[])',
      [h.t, row.id, units],
    );
    return { id: row.id, state: 'active' };
  });
}
export async function royaltyStatement(
  db: PoolClient,
  c: CentralContext,
  i: { commandId: string; unitId: string; from: string; until: string; currency: string },
) {
  const h = await head(db, c),
    loc = h.accepted(i.unitId),
    dates = period(i),
    currency = i.currency;
  if (!/^[A-Z]{3}$/.test(currency)) bad('Use a three-letter currency.');
  h.permit('JC-13', loc.locationId, true, {
    royalty: { preTax: true, basis: 'payments', locationId: loc.locationId },
  });
  return financialCommand(db, c, 'central.royalty.statement', i, async () => {
    // Re-evaluate each business date and append signed differences, leaving issued statements intact.
    const facts=(await db.query(`
      WITH live AS (
        SELECT * FROM fsm.central_financial_basis($1,$2) WHERE business_date >= $3 AND business_date < $4 AND currency=$5
      ), recorded AS (
        SELECT coalesce(e.logical_key,e.recognition_key) source_key,e.basis,e.recognized_on business_date,
           (array_agg(f.source_record ORDER BY f.source_version DESC))[1] source_id,
           sum(e.pretax_minor) net,sum(f.tax_minor) tax,count(*) n,
           max(f.occurred_at) occurred_at
        FROM royalty_basis_events e JOIN central_facts f ON(f.tenant_id,f.id)=(e.tenant_id,e.fact_id)
        WHERE e.tenant_id=$6 AND e.unit_id=$2 AND e.recognized_on>=$3 AND e.recognized_on<$4 AND e.currency=$5
        GROUP BY coalesce(e.logical_key,e.recognition_key),e.basis,e.recognized_on
      )
      SELECT coalesce(l.source_id,r.source_id) source_id,source_key,basis,business_date::text AS day,
        coalesce(l.occurred_at,r.occurred_at) occurred_at,l.state,coalesce(r.n,0)::int previous,
        (coalesce(l.pretax_minor,0)-coalesce(r.net,0))::text pretax_minor,
        (coalesce(l.tax_minor,0)-coalesce(r.tax,0))::text tax_minor
      FROM live l FULL JOIN recorded r USING(source_key,basis,business_date)
      WHERE r.n IS NULL OR coalesce(l.pretax_minor,0)<>r.net OR coalesce(l.tax_minor,0)<>r.tax
      ORDER BY business_date,source_key`,[c.actor.sessionId,loc.id,dates.from,dates.until,currency,h.t])).rows;
    for(const f of facts){
      const negative= BigInt(f.pretax_minor)<0n || (BigInt(f.pretax_minor)===0n && BigInt(f.tax_minor)<0n);
      const kind=f.basis==='payments'?(negative?'refund':'payment'):'invoice';
      const status=f.basis==='paid_invoices'?(negative?'reopened':'paid'):f.state??'reversed';
      const fact=(await db.query(`INSERT INTO central_facts(tenant_id,unit_id,source_event,fact_kind,source_record,source_version,occurred_at,business_date,currency,pretax_minor,tax_minor,status,dimensions)
        SELECT $1,$2,$3,$4,$5,coalesce(max(source_version),0)+1,$6,$7,$8,$9,$10,$11,'{}' FROM central_facts
        WHERE tenant_id=$1 AND unit_id=$2 AND fact_kind=$4 AND source_record=$5 RETURNING id`,
        [h.t,loc.id,randomUUID(),kind,f.source_id,f.occurred_at,f.day,currency,f.pretax_minor,f.tax_minor,status])).rows[0];
      const key = f.previous===0 && !(await db.query('SELECT FROM royalty_basis_events WHERE tenant_id=$1 AND unit_id=$2 AND basis=$3 AND recognition_key=$4',[h.t,loc.id,f.basis,f.source_key])).rowCount
        ? f.source_key : f.source_key+'/adjustment/'+fact.id;
      await db.query('INSERT INTO royalty_basis_events(tenant_id,fact_id,unit_id,basis,recognition_key,logical_key,recognized_on,currency,pretax_minor) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [h.t,fact.id,loc.id,f.basis,key,f.source_key,f.day,currency,f.pretax_minor]);
    }
    const s = (
      await db.query(
        `INSERT INTO royalty_statements(tenant_id,unit_id,period_from,period_to,calculated_at,currency,as_of_event,calculation_version) SELECT $1,$2,$3,$4,now(),$5,clock_timestamp(),coalesce(max(calculation_version),0)+1 FROM royalty_statements WHERE tenant_id=$1 AND unit_id=$2 AND period_from=$3 AND period_to=$4 AND currency=$5 RETURNING id`,
        [h.t, loc.id, dates.from, dates.until, currency],
      )
    ).rows[0];
    await db.query(
      `INSERT INTO royalty_lines(tenant_id,statement_id,assignment_id,fact_id,basis_event_id,basis_minor,royalty_minor) SELECT $1,$2,a.id,e.fact_id,e.id,e.pretax_minor,0 FROM royalty_basis_events e JOIN royalty_assignments a ON(a.tenant_id,a.unit_id)=(e.tenant_id,e.unit_id) JOIN royalty_rules r ON(r.tenant_id,r.id)=(a.tenant_id,a.rule_id) AND r.basis=e.basis WHERE e.tenant_id=$1 AND e.unit_id=$3 AND e.recognized_on>=$4 AND e.recognized_on<$5 AND e.currency=$6 AND e.recognized_on>=r.effective_from AND (r.effective_until IS NULL OR e.recognized_on<r.effective_until) AND NOT EXISTS(SELECT FROM royalty_rules later JOIN royalty_assignments successor ON (successor.tenant_id,successor.rule_id,successor.unit_id)=(later.tenant_id,later.id,e.unit_id) WHERE later.tenant_id=r.tenant_id AND later.name=r.name AND later.revision>r.revision AND later.effective_from<=e.recognized_on)`,
      [h.t, s.id, loc.id, dates.from, dates.until, currency],
    );
    const lines = (
      await db.query(
        `SELECT l.id,r.name,e.basis,e.recognition_key AS "sourceKey",e.recognized_on::text AS "businessDate",l.basis_minor::text AS "basisMinor",l.royalty_minor::text AS "royaltyMinor" FROM royalty_lines l JOIN royalty_assignments a ON(a.tenant_id,a.id)=(l.tenant_id,l.assignment_id) JOIN royalty_rules r ON(r.tenant_id,r.id)=(a.tenant_id,a.rule_id) JOIN royalty_basis_events e ON(e.tenant_id,e.id)=(l.tenant_id,l.basis_event_id) WHERE l.tenant_id=$1 AND l.statement_id=$2 ORDER BY r.name,e.recognized_on,e.recognition_key`,
        [h.t, s.id],
      )
    ).rows;
    return {
      id: s.id,
      unitId: loc.id, location:loc.name, from:dates.from,until:dates.until,
      currency,
      lines,
      royaltyMinor: lines.reduce((n, l) => n + BigInt(l.royaltyMinor), 0n).toString(),
    };
  });
}

export async function disconnectUnit(db:PoolClient,c:CentralContext,i:{commandId:string;unitId:string}){
 const h=await head(db,c),loc=h.locations.find(u=>u.id===id(i.unitId));
 if(!h.m.manage||!loc)deny();
 h.permit('JC-02',h.t,true);
 return financialCommand(db,c,'central.unit.disconnect',i,async()=>{
   const row=(await db.query('UPDATE central_units SET revoked_at=coalesce(revoked_at,now()),invitation_digest=NULL WHERE tenant_id=$1 AND id=$2 RETURNING id',[h.t,i.unitId])).rows[0];
   return {id:row.id,state:'revoked'};
 });
}

export async function royaltySource(db:PoolClient,c:CentralContext,statementId:string,lineId:string) {
  const h=await head(db,c);
  const row=(await db.query(`SELECT s.unit_id,r.name,e.basis,e.logical_key,e.recognition_key source,e.recognized_on::text AS day,
    s.currency,l.basis_minor::text AS "basisMinor",l.royalty_minor::text AS "royaltyMinor",s.calculation_version AS version
    FROM royalty_statements s JOIN royalty_lines l ON(l.tenant_id,l.statement_id)=(s.tenant_id,s.id)
    JOIN royalty_assignments a ON(a.tenant_id,a.id)=(l.tenant_id,l.assignment_id)
    JOIN royalty_rules r ON(r.tenant_id,r.id)=(a.tenant_id,a.rule_id)
    JOIN royalty_basis_events e ON(e.tenant_id,e.id)=(l.tenant_id,l.basis_event_id)
    WHERE s.tenant_id=$1 AND s.id=$2 AND l.id=$3`,[h.t,id(statementId),id(lineId)])).rows[0];
  if(!row) deny();
  const loc=h.accepted(row.unit_id);
  // Historical source inspection uses the financial and invoice read grants for this accepted unit.
  h.permit('JC-04',loc.locationId);
  h.permit('JC-10',loc.locationId);
  const document=(await db.query('SELECT id,number,issued_on::text AS issued,currency,total_minor::text AS "totalMinor",state FROM fsm.central_royalty_invoice($1,$2,$3)',[c.actor.sessionId,loc.id,row.logical_key??row.source])).rows[0]??null;
  return {...row,location:loc.name,document};
}
