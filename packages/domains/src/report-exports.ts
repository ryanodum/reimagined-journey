import { financePdf } from './financial-exports.ts';
import { exportScope, originalRecordsStillVisible } from './report-export-scope.ts';
import { scheduledDeliveryAllowed } from './report-schedule-scope.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { type TrustedPolicyContext } from '../../policy/src/index.ts';
import { buildScopedReportSource, type ReportInput } from './reporting.ts';
import { TeamError } from './team.ts';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from './member-policy.ts';
import { recurringTransaction } from './recurring-transaction.ts';
import {
  type DeliveryResult,
  ProductionQuoteMessenger,
  simulatedMessagingFailure,
  quoteSenderAvailable
} from '../../connectors/src/quote-messenger.ts';
function csvCell(v: unknown) {
  let text = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (typeof v === 'string' && /^[\s]*[=+@-]/.test(text) && !/^[-+]?\d+(\.\d+)?$/.test(text))
    text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}
export async function createReportExport(db: PoolClient, p: TrustedPolicyContext, input: ReportInput, captureProvenance = false, externalRecipientId?:string) {
  const format=input.format ?? 'csv';
  if(!['csv','pdf'].includes(format)) throw new TeamError('INVALID_INPUT','Choose CSV or PDF.');
  const pdfRows:string[][]=[];
  const source = await exportScope(db, p, input);
  const row = (
    await db.query('SELECT policy_epoch,fsm.report_recipient(id,$2) recipient FROM tenants WHERE id=$1', [
      p.account.id,
      p.principal.memberId
    ])
  ).rows[0];
  if(externalRecipientId) {
    if(p.principal.role!=='owner') throw new TeamError('FORBIDDEN','Owner authorization is required for external delivery.');
    if(!row) throw new TeamError('FORBIDDEN','Report workspace unavailable.');
    row.recipient=(await db.query('SELECT email FROM report_external_recipients WHERE tenant_id=$1 AND id=$2 AND authorized_by=$3 AND revoked_at IS NULL',[p.account.id,externalRecipientId,p.principal.memberId])).rows[0]?.email;
  }
  if (!row?.recipient) throw new TeamError('FORBIDDEN', 'A verified staff mailbox is required.');
  const captured: string[] | null = source.recordScoped || captureProvenance ? [] : null;
  const query = captured && !source.columns.includes('id')
    ? await buildScopedReportSource(db, p, { ...input, columns: [...source.columns, 'id'] })
    : source;
  await db.query('DECLARE report_rows NO SCROLL CURSOR FOR ' + query.sql, query.values);
  const questions=source.columns.includes('answers') ? source.questionColumns : [];
  const ordinary=source.columns.filter(k=>k!=='answers' || !questions.length);
  const headings=[...ordinary.map(k=>source.customFields.find(f=>f.key===k)?.heading ?? k),...questions.map(q=>q.heading)];
  const parts = [Buffer.from('\uFEFF' + headings.map(csvCell).join(',') + '\r\n')];
  let bytes = parts[0].length,
    count = 0;
  try {
    while (true) {
      const next = await db.query('FETCH FORWARD 1000 FROM report_rows');
      if (!next.rowCount) break;
      if (captured) captured.push(...next.rows.map(row => row.id));
      const values=next.rows.map(r=>[...ordinary.map(k=>r[k]),...questions.map(q=>r.answers?.[q.id])]);
      if(format==='pdf') for(const cells of values) pdfRows.push(cells.map(v=>v==null?'':typeof v==='object'?JSON.stringify(v):String(v)));
      const block = Buffer.from(values.map(cells=>cells.map(csvCell).join(',')+'\r\n').join(''));
      bytes += block.length;
      count += next.rowCount;
      if (bytes > 18_000_000)
        throw new TeamError(
          'INVALID_INPUT',
          'The file exceeds the email attachment limit. Narrow the date range.'
        );
      if(format==='csv') parts.push(block);
    }
  } finally {
    await db.query('CLOSE report_rows');
  }
  const id = randomUUID(),
    body = format==='csv'?Buffer.concat(parts):await financePdf(input.dataset,doc=>{
      doc.fontSize(18).text(input.dataset[0].toUpperCase()+input.dataset.slice(1)).moveDown();
      pdfRows.forEach(cells=>{
        if(doc.y>650) doc.addPage();
        cells.forEach((value,n)=>doc.fontSize(10).text(headings[n]+': '+value));
        doc.moveDown();
      });
    });
  if(body.length>18_000_000) throw new TeamError('INVALID_INPUT','Narrow the date range to fit the attachment limit.');
  await db.query(
    "INSERT INTO report_exports(tenant_id,id,requested_by,report_key,selection,format,destination,status,expires_at) VALUES($1,$2,$3,$4,$5,$7,$6,'queued',now()+interval '7 days')",
    [p.account.id, id, p.principal.memberId, input.dataset, input, row.recipient,format]
  );
  await db.query(
    'INSERT INTO report_export_files(tenant_id,id,body,sha256,row_count,policy_epoch,authorized_record_ids) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [p.account.id, id, body, createHash('sha256').update(body).digest(), count, row.policy_epoch, captured]
  );
  return { id, format, rows: count, destination: row.recipient, status: 'queued' };
}
export async function reportFile(db: PoolClient, p: TrustedPolicyContext, id: string) {
  const r = (
    await db.query(
      `SELECT f.body,f.authorized_record_ids,e.format,e.report_key,e.selection FROM report_exports e JOIN report_export_files f ON(f.tenant_id,f.id)=(e.tenant_id,e.id) JOIN tenants t ON t.id=e.tenant_id WHERE e.tenant_id=$1 AND e.id=$2 AND e.requested_by=$3 AND f.policy_epoch=t.policy_epoch AND e.expires_at>now()`,
      [p.account.id, id, p.principal.memberId]
    )
  ).rows[0];
  if (!r) throw new TeamError('NOT_FOUND', 'This report is unavailable.');
  if (!(await originalRecordsStillVisible(db, p, r.selection, r.authorized_record_ids)) || !(await scheduledDeliveryAllowed(db,p.account.id,id,r.selection,r.authorized_record_ids)))
    throw new TeamError('NOT_FOUND', 'This report is unavailable.');
  return { bytes: r.body as Buffer, name: r.report_key + '.'+r.format, mime:r.format==='pdf'?'application/pdf':'text/csv; charset=utf-8' };
}
export async function drainReportExport(pool: Pool, t: string) {
  return recurringTransaction(pool, t, async (db) => {
    // Configuration, revocation and membership writes acquire the tenant lock first.
    const pending=await db.query("SELECT id FROM tenants WHERE id=$1 AND EXISTS(SELECT FROM report_exports e JOIN report_export_files f ON(f.tenant_id,f.id)=(e.tenant_id,e.id) WHERE e.tenant_id=$1 AND e.status='queued' AND f.retry_at<=now()) FOR SHARE",[t]);
    if(!pending.rowCount) return false;
    const row = (
      await db.query(
        `SELECT e.id,e.requested_by,e.format,e.report_key,e.selection,e.destination,e.expires_at>now() unexpired,f.body,f.attempts,f.policy_epoch,f.authorized_record_ids FROM report_exports e JOIN report_export_files f ON(f.tenant_id,f.id)=(e.tenant_id,e.id) WHERE e.tenant_id=$1 AND e.status='queued' AND f.retry_at<=now() ORDER BY f.retry_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`,
        [t]
      )
    ).rows[0];
    if (!row) return false;
    const member = (
      await db.query<LiveRow>(
        `SELECT statement_timestamp() AS "asOf",now()+interval '5 minutes' AS "expiresAt",${memberPolicyColumns} FROM members m JOIN tenants t ON t.id=m.tenant_id WHERE t.id=$1 AND m.id=$2 AND m.state='active' AND (fsm.report_recipient(t.id,m.id)=$3 OR (m.role_key='owner' AND EXISTS(SELECT FROM report_schedule_runs r JOIN report_external_recipients x ON(x.tenant_id,x.id)=(r.tenant_id,r.external_recipient_id) WHERE r.tenant_id=t.id AND r.export_id=$4 AND x.authorized_by=m.id AND x.revoked_at IS NULL AND x.email=$3)))`,
        [t, row.requested_by, row.destination,row.id]
      )
    ).rows[0];
    let allowed = !!member && row.unexpired && String(member.epoch) === String(row.policy_epoch);
    if (allowed) {
      try {
        allowed = await originalRecordsStillVisible(
          db,
          policyFromMemberRow(member, t, row.requested_by, 'authenticated_service', true),
          row.selection, row.authorized_record_ids
        );
      } catch (err) {
        if (!(err instanceof TeamError)) throw err;
        allowed = false;
      }
    }
    if(allowed) allowed=await scheduledDeliveryAllowed(db,t,row.id,row.selection,row.authorized_record_ids);
    if (!allowed) {
      await db.query(
        "UPDATE report_exports SET status='expired',error_message='permission_or_expiry' WHERE tenant_id=$1 AND id=$2",
        [t, row.id]
      );
      return true;
    }
    const m = {
      tenantId: t,
      id: row.id,
      channel: 'email' as const,
      recipient: row.destination,
      subject: 'Your ' + row.report_key + ' report',
      body: 'Your requested '+row.format.toUpperCase()+' report is attached.',
      files: [{ name: row.report_key + '.'+row.format, mime: row.format==='pdf'?'application/pdf':'text/csv', bytes: row.body as Buffer }]
    };
    const local =
      (process.env.FSM_QUOTE_MESSAGES_MODE ?? 'simulator') === 'simulator' &&
      process.env.NODE_ENV !== 'production';
    let result: DeliveryResult;
    if (!quoteSenderAvailable(t, 'email')) {
      result = { state: 'retryable', code: 'sender_unavailable' };
    } else if (local) {
      result = (await simulatedMessagingFailure(db, m)) ?? {
        state: 'sent' as const,
        providerRef: 'local-report-' + row.id
      };
    } else {
      result = await new ProductionQuoteMessenger().send(db, m);
    }
    if(local && result.state==='sent') await db.query('INSERT INTO report_mailbox(tenant_id,export_id,recipient) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[t,row.id,row.destination]);
    await db.query(
      'UPDATE report_export_files SET attempts=attempts+1,retry_at=now()+make_interval(secs=>least(3600,30*2^attempts)::int) WHERE tenant_id=$1 AND id=$2',
      [t, row.id]
    );
    await db.query(
      'UPDATE report_exports SET status=$3,delivery_id=$4,error_message=$5 WHERE tenant_id=$1 AND id=$2',
      [
        t,
        row.id,
        result.state === 'sent'
          ? 'delivered'
          : result.state === 'retryable' && row.attempts < 7
            ? 'queued'
            : 'failed',
        result.state === 'sent' ? result.providerRef : null,
        result.state === 'sent' ? null : result.code
      ]
    );
    return true;
  });
}
