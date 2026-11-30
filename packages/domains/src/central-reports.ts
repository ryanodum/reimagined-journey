import type { PoolClient } from 'pg';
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
export type NetworkScope = { from?: string | null; until?: string | null; unitIds?: string[] | null };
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
export async function centralNetworkReport(
  db: PoolClient,
  c: CentralContext,
  kind: ReportKind,
  input: NetworkScope,
) {
  if (!Object.hasOwn(reportSections, kind))
    throw new WorkError('INVALID_INPUT', 'Unknown network report.');
  const h = await head(db, c);
  const today = (
    await db.query(
      'SELECT ((statement_timestamp() AT TIME ZONE timezone)::date+1)::text tomorrow,((statement_timestamp() AT TIME ZONE timezone)::date-89)::text start FROM tenants WHERE id=$1',
      [c.actor.tenantId],
    )
  ).rows[0];
  const from = day(input.from ?? today.start),
    until = day(input.until ?? today.tomorrow);
  if (from >= until) throw new WorkError('INVALID_INPUT', 'End date must follow the start date.');
  const units: ReportUnit[] = [];
  for (const uid of new Set(
    input.unitIds ?? h.locations.filter((l) => l.state === 'accepted').map((l) => l.id),
  )) {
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
  return { from, until, units };
}
export async function exportCentralNetworkReport(
  db: PoolClient,
  c: CentralContext,
  input: { commandId: string; kind: ReportKind; scope: NetworkScope; email?: boolean },
) {
  // Read scopes and current location licenses even on a command retry.
  const data = await centralNetworkReport(db, c, input.kind, input.scope);
  const command = { ...input, authorizedUnits: data.units.map((u) => [u.unitId, u.eligible]) };
  return financialCommand(db, c, 'central.report.export', command, async () => {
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
