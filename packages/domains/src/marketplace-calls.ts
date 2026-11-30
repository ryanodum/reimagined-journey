import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { capability, installation, credentials, forbidden, type Installed } from './partner-installs.ts';
import { id, bad, lost, type WorkContext } from './workforce-access.ts';
import { applyLead } from './partner-callbacks.ts';
import { LocalQuo, LiveQuo, type QuoEvent } from '../../connectors/src/quo-calls.ts';
import { PartnerSimulator } from '../../connectors/src/partner-simulator.ts';
import { grantedScope } from '../../policy/src/facts.ts';
import { clientPolicyTarget } from './crm.ts';
import { authorize } from '../../policy/src/index.ts';
export async function applyQuo(db: PoolClient, c: WorkContext, x: Installed, e: QuoEvent) {
  const t = c.actor.tenantId;
  capability(db, c, x, 'lead:ingest', { resource: 'requests', action: 'create', id: x.id });
  if (e.phoneId && x.external_account !== e.phoneId)
    return forbidden('The Quo number does not belong to this installation.');
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/' + x.id + '/' + e.callId]);
  let record = (
    await db.query(
      `INSERT INTO partner_calls(tenant_id,connection_id,call_ref,from_phone,to_phone,direction,summary,transcript) VALUES($1,$2,$3,$4,$5,$6,coalesce($7,''),coalesce($8,'')) ON CONFLICT(tenant_id,connection_id,call_ref) DO UPDATE SET from_phone=coalesce(EXCLUDED.from_phone,partner_calls.from_phone),to_phone=coalesce(EXCLUDED.to_phone,partner_calls.to_phone),direction=coalesce(EXCLUDED.direction,partner_calls.direction),summary=coalesce($7,partner_calls.summary),transcript=coalesce($8,partner_calls.transcript) RETURNING *`,
      [t, x.id, e.callId, e.from, e.to, e.direction, e.summary, e.transcript],
    )
  ).rows[0];
  if (!record.request_id && record.direction === 'incoming' && record.from_phone) {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      t + '/quo-phone/' + record.from_phone,
    ]);
    const known = (
      await db.query(
        `SELECT DISTINCT cl.id FROM contacts ct JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(ct.tenant_id,ct.id) JOIN clients cl ON(cl.tenant_id,cl.id)=(ct.tenant_id,ct.client_id) WHERE ct.tenant_id=$1 AND cl.archived_at IS NULL AND cl.merged_into IS NULL AND m.kind='phone' AND m.normalized_value=$2`,
        [t, record.from_phone],
      )
    ).rows;
    const open =
      known.length === 1
        ? (
            await db.query(
              "SELECT id FROM requests WHERE tenant_id=$1 AND client_id=$2 AND status IN('new','pending_assessment','scheduled','assessed') ORDER BY created_at DESC,id LIMIT 1",
              [t, known[0].id],
            )
          ).rows[0]
        : null;
    const added = open
      ? { requestId: open.id, clientId: known[0].id }
      : await applyLead(db, c, x, {
          id: e.callId,
          name: 'Quo caller ' + record.from_phone,
          phone: record.from_phone,
          description: record.summary || 'Inbound Quo call ' + record.from_phone,
        });
    if (added.requestId) {
      record = (
        await db.query(
          `UPDATE partner_calls pc SET request_id=r.id,client_id=r.client_id FROM requests r WHERE pc.tenant_id=$1 AND pc.connection_id=$2 AND pc.call_ref=$3 AND (r.tenant_id,r.id)=($1,$4) RETURNING pc.*`,
          [t, x.id, e.callId, added.requestId],
        )
      ).rows[0];
    } else return added;
  }
  if (record.request_id && (record.summary || record.transcript)) {
    if (grantedScope(c.policy.grants, 'notes', 'create') !== 'all')
      return forbidden('The authorizer cannot create call notes.');
    const text = [
      'Quo call ' + e.callId,
      record.summary ? 'Call summary\n' + record.summary : '',
      record.transcript ? 'Transcript\n' + record.transcript : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    if (!record.note_id) {
      const n = randomUUID();
      await db.query('INSERT INTO field_notes(tenant_id,id,author_id,body) VALUES($1,$2,$3,$4)', [
        t,
        n,
        c.actor.memberId,
        text,
      ]);
      await db.query(
        "INSERT INTO note_links(tenant_id,note_id,record_kind,record_id) VALUES($1,$2,'client',$3),($1,$2,'request',$4)",
        [t, n, record.client_id, record.request_id],
      );
      await db.query(
        'UPDATE partner_calls SET note_id=$4 WHERE tenant_id=$1 AND connection_id=$2 AND call_ref=$3',
        [t, x.id, e.callId, n],
      );
    } else
      await db.query(
        'UPDATE field_notes SET body=$3,version=version+1 WHERE tenant_id=$1 AND id=$2 AND body<>$3',
        [t, record.note_id, text],
      );
  }
  return { callId: e.callId, requestId: record.request_id, clientId: record.client_id };
}
export async function syncQuo(db: PoolClient, c: WorkContext, callId: string) {
  if (!/^[A-Za-z0-9_-]{1,150}$/.test(callId)) return bad('Choose a call reference.');
  const t = c.actor.tenantId,
    x = await installation(db, t, 'quo');
  capability(db, c, x, 'lead:ingest');
  const sim = new PartnerSimulator(db, t, x.id),
    port =
      x.mode === 'simulator' ? new LocalQuo((k) => sim.read(k)) : new LiveQuo(await credentials(db, t, x));
  let result: Awaited<ReturnType<typeof applyQuo>> | undefined;
  for (const e of await port.call(callId)) result = await applyQuo(db, c, x, e);
  return result ?? { callId };
}
export async function startQuoCall(
  db: PoolClient,
  c: WorkContext,
  i: { clientId: string; methodId: string },
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'quo'),
    clientId = id(i.clientId),
    target = { id: clientId, tenantId: t, ...(await clientPolicyTarget(db, c.actor, clientId)) },
    source = authorize(
      { ...c.policy, transaction: db },
      { featureId: 'OPS001', surface: 'api', operation: 'read', target },
    );
  capability(db, c, x, 'phone:dial', undefined, { feature: 'AP-117', sourceDecision: source });
  const r = (
    await db.query(
      `SELECT m.normalized_value phone,ct.display_name name FROM contacts ct JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(ct.tenant_id,ct.id) AND m.kind='phone' WHERE ct.tenant_id=$1 AND ct.client_id=$2 AND m.id=$3`,
      [t, clientId, id(i.methodId)],
    )
  ).rows[0];
  if (!r || !/^\+[1-9][0-9]{7,14}$/.test(r.phone))
    return lost('Choose a valid international customer number.');
  return { uri: 'tel:' + r.phone, name: r.name, simulator: x.mode === 'simulator' };
}
export async function recentQuo(db: PoolClient, c: WorkContext) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'quo');
  capability(db, c, x, 'lead:ingest', { resource: 'requests', action: 'read', id: x.id });
  return (
    await db.query(
      `SELECT call_ref "callId",from_phone "from",to_phone "to",direction,request_id "requestId",client_id "clientId",summary,transcript FROM partner_calls WHERE tenant_id=$1 AND connection_id=$2 ORDER BY received_at DESC LIMIT 50`,
      [t, x.id],
    )
  ).rows;
}

export async function simulatedQuoDial(
  db: PoolClient,
  c: WorkContext,
  i: { clientId: string; methodId: string; commandId: string },
) {
  const d = await startQuoCall(db, c, i);
  if (!d.simulator) return forbidden('This connection requires the Quo dialer.');
  const t = c.actor.tenantId,
    x = await installation(db, t, 'quo'),
    key = 'out/' + id(i.commandId);
  const dial = await db.query(
    "INSERT INTO partner_calls(tenant_id,connection_id,call_ref,client_id,to_phone,direction) VALUES($1,$2,$3,$4,$5,'outgoing') ON CONFLICT(tenant_id,connection_id,call_ref) DO UPDATE SET call_ref=EXCLUDED.call_ref WHERE partner_calls.client_id=EXCLUDED.client_id AND partner_calls.to_phone=EXCLUDED.to_phone RETURNING call_ref",
    [t, x.id, key, i.clientId, d.uri.slice(4)],
  );
  if (!dial.rowCount) return bad('The call command was already used for another number.');
  return { callId: key };
}
