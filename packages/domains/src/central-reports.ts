import { recurringTransaction } from './recurring-transaction.ts';
import type { Pool, PoolClient } from 'pg';
import { head, type CentralContext } from './central.ts';
import { csv } from './portability.ts';
import { day, WorkError } from './workforce-access.ts';
import { financialCommand } from './financial-ledger.ts';
import { enqueueEncryptedMail } from './client-hub-mail.ts';

export const reportSections = {
  performance: 'JC-05',
  funnel: 'JC-06',
  sources: 'JC-07',
  trends: 'JC-08',
  quotes: 'JC-09',
  invoices: 'JC-10',
  reviews: 'JC-11',
  campaigns: 'JC-12',
} as const;
export type ReportKind = keyof typeof reportSections;
export type NetworkScope = { from?: string | null; until?: string | null; unitIds?: string[] | null; after?: string | null; limit?:number | null };
interface ReportRow {
  [key: string]: string | number | null | Record<string, string>;
}
type ReportUnit = {
  unitId: string;
  name: string;
  eligible: boolean;
  records: ReportRow[];
  summary: ReportRow[];
};
const moneyColumns: Partial<Record<ReportKind, string[]>> = {
  performance: ['issuedMinor', 'jobValueMinor'],
  sources: ['estimatedMinor', 'revenueMinor'],
  trends: ['estimatedMinor', 'revenueMinor'],
  quotes: ['valueMinor'],
  invoices: ['subtotalMinor', 'discountMinor', 'taxMinor', 'totalMinor', 'balanceMinor'],
};
const countColumns: Partial<Record<ReportKind, string[]>> = {
  performance: ['closedJobs'],
  funnel: ['leads', 'quoted', 'booked'],
  sources: ['leads', 'converted'],
  trends: ['leads', 'converted'],
  campaigns: ['sent', 'delivered', 'opened', 'clicked', 'converted'],
};
function summarize(kind: ReportKind, rows: ReportRow[]) {
  if (kind === 'reviews') return rows;
  const groups = new Map<string, ReportRow>();
  for (const row of rows) {
    const currency = String(row.currency ?? ''),
      sum = groups.get(currency) ?? { currency, count: 0 };
    sum.count = Number(sum.count) + 1;
    for (const k of moneyColumns[kind] ?? [])
      sum[k] = (BigInt(String(sum[k] ?? 0)) + BigInt(String(row[k] ?? 0))).toString();
    for (const k of countColumns[kind] ?? []) sum[k] = Number(sum[k] ?? 0) + Number(row[k] ?? 0);
    if (kind === 'quotes')
      sum.converted = Number(sum.converted ?? 0) + (row.status === 'converted' ? 1 : 0);
    if (kind === 'campaigns') {
      const totals = (sum.attributedRevenue ?? {}) as Record<string, string>;
      for (const [iso, v] of Object.entries((row.attributedRevenue ?? {}) as Record<string, string>))
        totals[iso] = (BigInt(totals[iso] ?? 0) + BigInt(v)).toString();
      sum.attributedRevenue = totals;
    }
    groups.set(currency, sum);
  }
  for (const s of groups.values()) {
    if (kind === 'performance')
      s.averageJobMinor =
        Number(s.closedJobs) > 0
          ? (
              (BigInt(String(s.jobValueMinor)) + BigInt(Number(s.closedJobs)) / 2n) /
              BigInt(Number(s.closedJobs))
            ).toString()
          : null;
    if (kind === 'quotes')
      s.conversionRateBps = Math.round((10000 * Number(s.converted)) / Number(s.count));
  }
  return Array.from(groups.values());
}
function topSources(units: ReportUnit[]) {
  const totals = new Map<string, Map<string, bigint>>();
  for (const u of units)
    for (const r of u.records) {
      const iso = String(r.currency),
        name = String(r.source),
        sources = totals.get(iso) ?? new Map<string, bigint>();
      sources.set(name, (sources.get(name) ?? 0n) + BigInt(String(r.revenueMinor)));
      totals.set(iso, sources);
    }
  const chosen = new Map(
    Array.from(totals, ([currency, rows]) => [
      currency,
      new Set(
        Array.from(rows)
          .sort(([a, n], [b, m]) => (n === m ? a.localeCompare(b) : n > m ? -1 : 1))
          .slice(0, 5)
          .map(([source]) => source),
      ),
    ]),
  );
  for (const u of units)
    u.records = u.records.filter((r) => chosen.get(String(r.currency))?.has(String(r.source)));
}
export async function centralDates(db:PoolClient,t:string):Promise<{from:string;until:string}> {
  const row=await db.query<{from:string;until:string}>('SELECT ((statement_timestamp() AT TIME ZONE timezone)::date-89)::text AS "from",((statement_timestamp() AT TIME ZONE timezone)::date+1)::text AS until FROM tenants WHERE id=$1',[t]);
  return row.rows[0]!;
}
export async function centralNetworkReport(
  db: PoolClient,
  c: CentralContext,
  kind: ReportKind,
  input: NetworkScope,
) {
  if (!Object.hasOwn(reportSections, kind))
    throw new WorkError('INVALID_INPUT', 'Unknown network report.');
  const h = await head(db, c);
  const defaults = await centralDates(db,c.actor.tenantId);
  const from = day(input.from ?? defaults.from), until = day(input.until ?? defaults.until);
  const document = kind==='quotes' || kind==='invoices';
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit<1 || limit>500) throw new WorkError('INVALID_INPUT','Choose 1 to 500 records per page.');
  const cursor = input.after?.split('/');
  if (cursor && (!document || cursor.length!==2 || cursor.some(v=>!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)))) throw new WorkError('INVALID_INPUT','Invalid report cursor.');
  let remaining=limit, last:string|null=null, hasMore=false;
  if (from >= until) throw new WorkError('INVALID_INPUT', 'End date must follow the start date.');
  const units: ReportUnit[] = [];
  const scopeIds=[...new Set(input.unitIds ?? h.locations.filter(l=>l.state==='accepted').map(l=>l.id))].sort();
  if(cursor && !scopeIds.includes(cursor[0]!)) throw new WorkError('INVALID_INPUT','Cursor belongs to another location filter.');
  for (const uid of scopeIds) {
    const loc = h.accepted(uid);
    const marketing = kind === 'reviews' || kind === 'campaigns';
    const entitled =
      !marketing ||
      !!(
        await db.query('SELECT fsm.central_marketing_entitled($1,$2) entitled', [c.actor.sessionId, uid])
      ).rows[0].entitled;
    if (!entitled) {
      units.push({ unitId: uid, name: loc.name, eligible: false, records: [], summary: [] });
      continue;
    }
    h.permit(reportSections[kind], loc.locationId, kind === 'trends', {
      ...(marketing
        ? { locationProducts: [kind === 'reviews' ? ('reviews' as const) : ('campaigns' as const)] }
        : {}),
      ...(kind === 'trends'
        ? {
            transition: {
              current: loc.state,
              expected: 'accepted',
              permitted: loc.state === 'accepted',
            },
            exportTicket: {
              targetId: loc.locationId,
              requesterId: c.actor.memberId,
              expiresAt: new Date(Date.now() + 60000).toISOString(),
            },
          }
        : {}),
    });
    if(document) {
      const args=[c.actor.sessionId,uid,kind,from,until];
      const summary=(await db.query<{row:ReportRow}>('SELECT r AS row FROM fsm.central_document_totals($1,$2,$3,$4,$5) r',args)).rows.map(v=>v.row);
      const rows:ReportRow[] = hasMore || (cursor && uid<cursor[0]!) ? [] : (await db.query<{row:ReportRow}>(
        'SELECT r AS row FROM fsm.central_document_page($1,$2,$3,$4,$5,$6,$7) r',
        [...args,uid===cursor?.[0]?cursor[1]:null,remaining+1])).rows.map(r=>r.row);
      hasMore ||= rows.length>remaining;
      const records=rows.slice(0,remaining);
      remaining-=records.length;
      if(records.length) last=uid+'/'+records.at(-1)!.id;
      units.push({unitId:uid,name:loc.name,eligible:true,records,summary});
      continue;
    }
    const records = (
      await db.query<{ row: ReportRow }>(
        'SELECT r AS row FROM fsm.central_report_rows($1,$2,$3,$4,$5) r',
        [c.actor.sessionId, uid, kind, from, until],
      )
    ).rows.map((r) => r.row);
    units.push({
      unitId: uid,
      name: loc.name,
      eligible: true,
      records,
      summary: summarize(kind, records),
    });
  }
  if (kind === 'trends') topSources(units);
  return { from, until, units, nextCursor: hasMore ? last : null };
}
export async function exportCentralNetworkReport(
  db: PoolClient,
  c: CentralContext,
  input: { commandId: string; kind: ReportKind; scope: NetworkScope; email?: boolean },
) {
  // Read scopes and current location licenses even on a command retry.
  const data = await centralNetworkReport(db, c, input.kind, {...input.scope,after:null,limit:1});
  const command = { ...input, authorizedUnits: data.units.map((u) => [u.unitId, u.eligible]) };
  return financialCommand(db, c, 'central.report.export', command, async () => {
    if(input.kind==='quotes'||input.kind==='invoices') return persistDocuments(db,c,input,data);
    const rows = data.units
      .flatMap((u) => [
        ...u.records.map((r) => ({ location: u.name, unitId: u.unitId, rowType: 'detail', ...r })),
        ...u.summary.map((r) => ({ location: u.name, unitId: u.unitId, rowType: 'summary', ...r })),
      ])
      .map((r) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => [
            k,
            typeof v === 'object' && v !== null ? JSON.stringify(v) : v,
          ]),
        ),
      );
    const headers = [
      ...new Set(['location', 'unitId', 'rowType', ...rows.flatMap((r) => Object.keys(r))]),
    ];
    const filename = input.kind + '-' + data.from + '-' + data.until + '.csv',
      contentBase64 = csv(headers, rows).toString('base64');
    if (input.email) {
      const recipient = (
        await db.query('SELECT fsm.central_report_recipient($1) email', [c.actor.sessionId])
      ).rows[0]?.email;
      if (!recipient) throw new WorkError('FORBIDDEN', 'A verified reporting identity is required.');
      if (process.env.FSM_HUB_MAIL_MODE === 'production')
        await enqueueEncryptedMail(
          db,
          c.actor.tenantId,
          {
            recipient,
            subject: 'Fieldwork Central report',
            body: 'The attached report covers your selected locations and reporting period.',
            attachments: [{ filename, content: contentBase64 }],
          },
          input.commandId,
        );
      else {
        if (process.env.NODE_ENV === 'production')
          throw new Error('A production mail transport is required.');
        await db.query(
          'INSERT INTO fsm_hub_mail.central_report_mailbox(tenant_id,id,recipient,filename,content_base64) VALUES($1,$2,$3,$4,$5)',
          [c.actor.tenantId, input.commandId, recipient, filename, contentBase64],
        );
      }
    }
    return { filename, contentBase64 };
  });
}

// Capture detail and summary from the same cursor snapshot. PostgreSQL can spill its
// sort to disk; the application stores and transmits at most one result page at once.
async function persistDocuments(db:PoolClient,c:CentralContext,i:{commandId:string;kind:ReportKind;email?:boolean},data:Awaited<ReturnType<typeof centralNetworkReport>>) {
  const units=data.units.map(u=>u.unitId), t=c.actor.tenantId;
  const filename=i.kind+'-'+data.from+'-'+data.until+'.csv';
  await db.query('INSERT INTO central_csv_exports(tenant_id,id,requester,kind,starts_on,ends_on,units,filename) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[t,i.commandId,c.actor.memberId,i.kind,data.from,data.until,units,filename]);
  const headers=['location','unitId','rowType','id','number','client','status','assigned','currency',...(i.kind==='quotes'?['created','issued','approved','valueMinor','count','converted','conversionRateBps']:['issued','due','subtotalMinor','discountMinor','taxMinor','totalMinor','balanceMinor','count'])];
  const header=csv(headers,[]);
  let part=0, small:Buffer[]|null=[],bytes=0;
  async function save(buf:Buffer) {
    await db.query('INSERT INTO central_csv_parts(tenant_id,id,part,content) VALUES($1,$2,$3,$4)',[t,i.commandId,part++,buf]);
    bytes+=buf.length;
    if(bytes>128*1024) small=null; else small?.push(buf);
  }
  await save(header);
  await db.query('DECLARE central_documents NO SCROLL CURSOR FOR SELECT u.id AS unit,r FROM unnest($2::uuid[]) WITH ORDINALITY u(id,n) CROSS JOIN LATERAL fsm.central_report_rows($1,u.id,$3,$4,$5) r ORDER BY u.n,r->>\'id\'',[c.actor.sessionId,units,i.kind,data.from,data.until]);
  const summary=new Map<string,ReportRow>();
  const names=new Map(data.units.map(u=>[u.unitId,u.name]));
  try {
    for(;;) {
      const batch=await db.query('FETCH FORWARD 250 FROM central_documents');
      if(!batch.rowCount) break;
      const rows=batch.rows.map(({unit,r})=>{
        const k=unit+'/'+r.currency;
        const aggregate:ReportRow=summary.get(k)??{location:names.get(unit)!,unitId:unit,rowType:'summary',currency:r.currency,count:0};
        aggregate.count=Number(aggregate.count)+1;
        for(const col of moneyColumns[i.kind]??[]) aggregate[col]=(BigInt(String(aggregate[col]??0))+BigInt(r[col])).toString();
        if(i.kind==='quotes') aggregate.converted=Number(aggregate.converted??0)+Number(r.status==='converted');
        summary.set(k,aggregate);
        return {location:names.get(unit),unitId:unit,rowType:'detail',...r};
      });
      await save(csv(headers,rows).subarray(header.length));
    }
  } finally { await db.query('CLOSE central_documents'); }
  for(const row of summary.values()) {
    if(i.kind==='quotes') row.conversionRateBps=Math.round(10000*Number(row.converted)/Number(row.count));
    await save(csv(headers,[row]).subarray(header.length));
  }
  const inline=small?Buffer.concat(small).toString('base64'):'';
  if(i.email) {
    const recipient=(await db.query('SELECT fsm.central_report_recipient($1) AS email',[c.actor.sessionId])).rows[0]?.email;
    if(!recipient) throw new WorkError('FORBIDDEN','A verified reporting identity is required.');
    const href=new URL('/api/central/exports/'+i.commandId,process.env.FSM_CENTRAL_ORIGIN??'http://127.0.0.1:3103');
    if(process.env.FSM_HUB_MAIL_MODE==='production') {
      if(href.protocol!=='https:') throw new WorkError('INVALID_INPUT','Configure an HTTPS Central origin for report email.');
      await enqueueEncryptedMail(db,t,{recipient,subject:'Your Fieldwork Central report',body:'Sign in to Central to download your report within seven days. '+href.href},i.commandId);
    } else {
      if(process.env.NODE_ENV==='production') throw new Error('A production mail transport is required.');
      await db.query('INSERT INTO fsm_hub_mail.central_report_mailbox(tenant_id,id,recipient,filename,content_base64,download_url) VALUES($1,$2,$3,$4,$5,$6)',[t,i.commandId,recipient,filename,inline,href.href]);
    }
  }
  return {filename,contentBase64:inline,exportId:i.commandId};
}
export async function centralCsvPart(db:PoolClient,c:CentralContext,id:string,part:number) {
  const t=c.actor.tenantId;
  const exp=(await db.query('SELECT kind,units,filename FROM central_csv_exports WHERE tenant_id=$1 AND id=$2 AND requester=$3 AND expires_at>now()',[t,id,c.actor.memberId])).rows[0];
  if(!exp) throw new WorkError('NOT_FOUND','Report unavailable.');
  const h=await head(db,c);
  for(const unit of exp.units) {
    const loc=h.accepted(unit); h.permit(reportSections[exp.kind as ReportKind],loc.locationId);
  }
  const row=(await db.query('SELECT content FROM central_csv_parts WHERE tenant_id=$1 AND id=$2 AND part=$3',[t,id,part])).rows[0];
  return {filename:exp.filename as string,content:row?.content as Buffer|undefined};
}

export function pruneCentralExports(pool:Pool, tenantId:string):Promise<number> {
  return recurringTransaction(pool,tenantId, async db =>
    (await db.query<{removed:number}>('SELECT fsm.prune_central_csv_exports() AS removed')).rows[0]!.removed
  );
}
