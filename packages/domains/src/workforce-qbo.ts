import { grantedScope } from '../../policy/src/facts.ts';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { getConn, readyRail, checkAuthorization, type Conn } from './accounting-access.ts';
import { recurringTransaction } from './recurring-transaction.ts';
import { qboBase } from '../../connectors/src/accounting.ts';
import {
  access,
  bad,
  command,
  conflict,
  id,
  lost,
  tenantTarget,
  type WorkContext,
} from './workforce-access.ts';
import { period } from './workforce-payroll.ts';
interface Activity {
  date: string;
  employee: string;
  seconds: number;
  note: string;
}
interface PayrollRail {
  post(commandId: string, activity: Activity): Promise<string>;
}
function timeActivity(a: Activity) {
  const minutes = Math.round(a.seconds / 60);
  return {
    TxnDate: a.date,
    NameOf: 'Employee',
    EmployeeRef: { value: a.employee },
    Hours: Math.floor(minutes / 60),
    Minutes: minutes % 60,
    Description: a.note,
    BillableStatus: 'NotBillable',
  };
}
type QboConnection = { id: string; account_ref: string; credential_ref: string; country: string };
function payrollRail(db: PoolClient, t: string, conn: QboConnection, prepared?: { connection: Conn; access: string }): PayrollRail {
  if (['simulator:qbo-payroll', 'simulator:books'].includes(conn.credential_ref))
    return {
      async post(key, activity) {
        if (conn.credential_ref === 'simulator:books') {
          await getConn(db, t, conn.id);
        }
        const external = 'time_' + key.replaceAll('-', '');
        await db.query(
          'INSERT INTO qbo_payroll_simulator(tenant_id,id,connection_id,external_id,payload) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
          [t, key, conn.id, external, JSON.stringify({ ...activity, request: timeActivity(activity) })]
        );
        return external;
      },
    };
  return {
    async post(key, a) {
      const name = /^env:(FSM_QBO_ACCESS_TOKEN(?:_[A-Z0-9_]+)?)$/.exec(conn.credential_ref)?.[1],
        configured = name && process.env[name];
      let token = configured;
      if (conn.credential_ref === 'vault:oauth') {
        const active = await getConn(db, t, conn.id);
        if (!prepared || active.provider !== 'qbo') throw Error('QuickBooks connection unavailable.');
        checkAuthorization(active, prepared.connection);
        token = prepared.access;
      }
      if (!token || !/^\d+$/.test(conn.account_ref)) throw Error('QBO Payroll reauthorization is required.');
      const url = new URL(qboBase(conn.account_ref) + 'timeactivity');
      url.searchParams.set('requestid', key);
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(timeActivity(a)),
      });
      if (!response.ok) throw Error('QBO Payroll activity could not be posted.');
      const payload = (await response.json()) as { TimeActivity?: { Id?: string } };
      if (!payload.TimeActivity?.Id) throw Error('QBO Payroll acknowledgment is missing.');
      return payload.TimeActivity.Id;
    },
  };
}
export async function exportQboPayroll(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; periodId: string; connectionId: string }
) {
  const t = c.actor.tenantId,
    key = id(i.connectionId),
    r = (
      await db.query<QboConnection>(
        "SELECT id,account_ref,credential_ref,country FROM accounting_connections WHERE tenant_id=$1 AND id=$2 AND provider='qbo' AND active AND payroll_enabled",
        [t, key]
      )
    ).rows[0];
  if (!r) return lost('Active QuickBooks Payroll connection unavailable.');
  const target = tenantTarget(c),
    context = {
      ...c,
      policy: {
        ...c.policy,
        transaction: db,
        account: {
          ...c.policy.account,
          connections: [
            ...(c.policy.account.connections ?? []),
            { provider: 'qbo', state: 'authorized' as const, authorizerActive: true },
            { provider: 'qbo_payroll', state: 'authorized' as const, authorizerActive: true },
          ],
        },
      },
    };
  const approved = access(context, 'OPS085', target);
  access(context, 'FIN-086', target, 'write', undefined, {
    requiredChecks: [{ kind: 'connector', featureId: 'OPS085', targetId: t }],
    nestedChecks: [{ kind: 'connector', decision: approved }],
  });
  return command(db, c, 'payroll.qbo', i, async () => {
    const p = await period(db, t, i.periodId);
    if (p.status === 'open') return conflict('Prepare and approve the payroll period first.');
    const elig = (
      await db.query(
        `SELECT e.id,e.note,to_char(coalesce(b.local_day,(e.started_at AT TIME ZONE a.timezone)::date),'YYYY-MM-DD') date,
    floor(extract(epoch from e.ended_at-e.started_at))::int seconds,m.display_name,mp.external_id,mp.verified_employee_name
    FROM time_entries e JOIN tenants a ON a.id=e.tenant_id JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.member_id)
    LEFT JOIN overtime_buckets b ON(b.tenant_id,b.time_entry_id)=(e.tenant_id,e.id)
    LEFT JOIN accounting_mappings mp ON(mp.tenant_id,mp.local_id)=(e.tenant_id,e.member_id) AND mp.connection_id=$3 AND mp.entity_type='employee'
    WHERE e.tenant_id=$1 AND e.pay_period_id=$2 AND e.is_payable AND e.approved_at IS NOT NULL AND e.ended_at IS NOT NULL ORDER BY e.started_at,e.id`,
        [t, p.id, key]
      )
    ).rows;
    const commissions=(await db.query(`SELECT e.source_id "entryId",m.display_name,e.earned_on::text "earnedOn",e.amount_minor::text "amountMinor",
 e.currency,mp.external_id,mp.verified_employee_name FROM payroll_extras e JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.member_id)
 LEFT JOIN accounting_mappings mp ON(mp.tenant_id,mp.local_id)=(e.tenant_id,e.member_id) AND mp.connection_id=$3 AND mp.entity_type='employee'
 WHERE e.tenant_id=$1 AND e.pay_period_id=$2 AND e.kind='commission' ORDER BY m.display_name,e.source_id`,[t,p.id,key])).rows;
    const missing = [...elig,...commissions].filter(
      (e) =>
        !e.external_id || e.verified_employee_name?.trim().toLowerCase() !== e.display_name.trim().toLowerCase()
    );
    if (missing.length)
      return conflict('Match every employee to the same name in QuickBooks Payroll before exporting.');
    let queued = 0;
    for (const e of elig) {
      if (
        (
          await db.query(
            'SELECT id FROM payroll_exports WHERE tenant_id=$1 AND connection_id=$2 AND entry_id=$3 AND local_date=$4',
            [t, key, e.id, e.date]
          )
        ).rowCount
      )
        continue;
      if (p.status === 'paid')
        return conflict('Paid hours cannot be newly exported. Use the original export receipt.');
      const sid = randomUUID(),
        eid = randomUUID();
      await db.query(
        `INSERT INTO accounting_sync_items(tenant_id,id,connection_id,entity_type,local_id,local_version,direction,state) VALUES($1,$2,$3,'payroll_time',$4,$5,'outbound','queued')`,
        [t, sid, key, e.id, e.date]
      );
      await db.query(
        `INSERT INTO payroll_exports(tenant_id,id,connection_id,entry_id,local_date,employee_external_ref,approved_minutes,approved_seconds,note,approved_note,sync_item_id,requested_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11)`,
        [
          t,
          eid,
          key,
          e.id,
          e.date,
          e.external_id,
          Math.round(e.seconds / 60),
          e.seconds,
          e.note,
          sid,
          c.actor.memberId,
        ]
      );
      queued++;
    }
    // QBO TimeActivity accepts hours only. Return mapped wage items for the matching payroll run.
    return { periodId:p.id,eligible:elig.length,queued,commissions:commissions.map(e=>({
      employeeRef:e.external_id,employee:e.display_name,sourceId:e.entryId,earnedOn:e.earnedOn,currency:e.currency,amountMinor:e.amountMinor
    })) };
  });
}
async function nextPayroll(db: PoolClient, t: string, jobId?: string) {
  return (
    await db.query(
      `SELECT p.id,p.connection_id,p.approved_seconds,p.approved_note,to_char(p.local_date,'YYYY-MM-DD') AS local_day,p.employee_external_ref,p.sync_item_id,
   c.account_ref,c.credential_ref,c.country,COALESCE((SELECT jsonb_agg(to_jsonb(g)) FROM (
     SELECT capability resource,action,scope,'allow' effect,'preset' source FROM role_capabilities rc WHERE rc.role_key=authorizer.role_key
     UNION ALL SELECT capability,action,scope,effect,'override' FROM member_permissions mp WHERE (mp.tenant_id,mp.member_id)=(p.tenant_id,p.requested_by)) g),'[]') grants
   FROM payroll_exports p JOIN accounting_connections c ON(c.tenant_id,c.id)=(p.tenant_id,p.connection_id)
   JOIN accounting_sync_items s ON(s.tenant_id,s.id)=(p.tenant_id,p.sync_item_id) JOIN time_entries e ON(e.tenant_id,e.id)=(p.tenant_id,p.entry_id)
   JOIN accounting_mappings mp ON(mp.tenant_id,mp.local_id,mp.connection_id,mp.external_id)=(e.tenant_id,e.member_id,c.id,p.employee_external_ref) AND mp.entity_type='employee'
   JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.member_id)
   JOIN members authorizer ON(authorizer.tenant_id,authorizer.id)=(p.tenant_id,p.requested_by) AND authorizer.state='active' AND authorizer.role_key IN('owner','admin')
   JOIN tenants ta ON ta.id=p.tenant_id AND ta.access_state='open' AND ta.country IN('US','CA')
   JOIN subscriptions subs ON subs.tenant_id=p.tenant_id AND subs.valid_during @> statement_timestamp() AND subs.state IN('paid','trial')
    AND (subs.plan IN('Solo','Crew','Connect','Grow','Plus') OR subs.plan='Custom' AND subs.signed_contract_ref IS NOT NULL AND subs.custom_base_plan IN ('Connect','Grow','Plus'))
   WHERE p.tenant_id=$1 AND ($2::uuid IS NULL OR p.id=$2) AND c.active AND c.payroll_enabled AND c.provider='qbo'
   AND lower(trim(mp.verified_employee_name))=lower(trim(m.display_name)) AND e.approved_at IS NOT NULL AND p.status IN('queued','retry') AND coalesce(s.retry_at,now())<=now()
   ORDER BY p.local_date,p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED`,
      [t, jobId]
    )
  ).rows[0];
}
export async function drainPayrollWithCredentials(pool: Pool, t: string) {
  const next = await recurringTransaction(pool, t, async (db) => {
    const job = await nextPayroll(db, t);
    if (!job) return null;
    const needsToken =
      job.credential_ref === 'vault:oauth' &&
      grantedScope(job.grants, 'timesheets', 'approve') === 'all' &&
      grantedScope(job.grants, 'accounting', 'sync') === 'all';
    return { id: job.id, connection: needsToken ? await getConn(db, t, job.connection_id) : null };
  });
  if (!next) return false;
  const prepared = next.connection
    ? { connection: next.connection, access: (await readyRail(pool, next.connection)).access }
    : undefined;
  return recurringTransaction(pool, t, (db) => drainQboPayroll(db, t, next.id, prepared));
}
export async function drainQboPayroll(db: PoolClient, t: string, jobId?: string, prepared?: {connection: Conn; access: string}) {
  const r = await nextPayroll(db,t,jobId);
  if (!r) return false;
  if (
    grantedScope(r.grants, 'timesheets', 'approve') !== 'all' ||
    grantedScope(r.grants, 'accounting', 'sync') !== 'all'
  ) {
    await db.query(
      "UPDATE accounting_sync_items SET state='retry',error_code='payroll_authorization_changed',retry_at=now()+interval '1 hour' WHERE tenant_id=$1 AND id=$2",
      [t, r.sync_item_id]
    );
    return false;
  }
  try {
    const external = await payrollRail(db, t, {
      id: r.connection_id,
      account_ref: r.account_ref,
      credential_ref: r.credential_ref,
      country: r.country,
    }, prepared).post(r.id, {
      date: r.local_day,
      employee: r.employee_external_ref,
      seconds: r.approved_seconds,
      note: r.approved_note,
    });
    await db.query("UPDATE payroll_exports SET status='sent',external_id=$3 WHERE tenant_id=$1 AND id=$2", [
      t,
      r.id,
      external,
    ]);
    await db.query(
      "UPDATE accounting_sync_items SET state='sent',external_ref=$3,attempt_count=attempt_count+1,updated_at=now() WHERE tenant_id=$1 AND id=$2",
      [t, r.sync_item_id, external]
    );
    return true;
  } catch (e) {
    if (e instanceof Error && 'code' in e) throw e;
    await db.query("UPDATE payroll_exports SET status='retry' WHERE tenant_id=$1 AND id=$2", [t, r.id]);
    await db.query(
      "UPDATE accounting_sync_items SET state='retry',error_code='qbo_payroll_unavailable',attempt_count=attempt_count+1,retry_at=now()+interval '5 minutes',updated_at=now() WHERE tenant_id=$1 AND id=$2",
      [t, r.sync_item_id]
    );
    return false;
  }
}
