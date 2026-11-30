import { randomUUID, createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { bookCheck, bookCommand, type BookContext } from './bookkeeping-access.ts';
import { financePdf } from './financial-exports.ts';
import { formatMinor } from './quote-pdf.ts';
import { bad, day, id, lost, conflict, deny, note } from './workforce-access.ts';
const kinds = ['profit_loss', 'balance_sheet', 'cash_flow', 'trial_balance', 'income', 'expense'] as const;
type Kind = (typeof kinds)[number];
export interface BookReportInput {
  kind: Kind;
  period: 'custom' | 'month' | 'quarter' | 'year';
  anchor?: string;
  from?: string;
  to?: string;
  grouping?: 'account' | 'kind';
  collapsed?: boolean;
}
interface BookLine {
  group: string;
  label: string;
  amountMinor: string;
  debitMinor?: string;
  creditMinor?: string;
}
async function range(db: PoolClient, i: BookReportInput) {
  if (i.period === 'custom') {
    const from = day(i.from),
      to = day(i.to);
    if (from > to) return bad('The report dates are reversed.');
    return { from, to };
  }
  if (!['month', 'quarter', 'year'].includes(i.period)) return bad('Unknown reporting interval.');
  const r = (
    await db.query(
      `SELECT to_char(date_trunc($1,$2::timestamp),'YYYY-MM-DD') AS "from",to_char(date_trunc($1,$2::timestamp)+CASE $1 WHEN 'month' THEN interval '1 month' WHEN 'quarter' THEN interval '3 months' ELSE interval '1 year' END-interval '1 day','YYYY-MM-DD') AS "to"`,
      [i.period, day(i.anchor)]
    )
  ).rows[0];
  return { from: r.from as string, to: r.to as string };
}
export async function bookReport(db: PoolClient, c: BookContext, i: BookReportInput) {
  bookCheck(c, 'BK-07');
  if (!kinds.includes(i.kind)) return bad('Unsupported bookkeeping report.');
  const { from, to } = await range(db, i),
    t = c.tenant,
    currency = (await db.query('SELECT currency FROM tenants WHERE id=$1', [t])).rows[0].currency as string;
  const accounts = (
    await db.query(
      `SELECT a.id,a.code,a.name,a.kind,CASE WHEN a.control_role IN('cash_receipts','settlement_bank') THEN 'cash' ELSE a.cash_flow_category END AS cash_flow_category,coalesce(b.opening,0)::text opening,coalesce(b.activity,0)::text activity,
  (coalesce(b.opening,0)+coalesce(b.activity,0))::text closing FROM chart_accounts a LEFT JOIN LATERAL (
  SELECT sum(l.debit_minor-l.credit_minor) FILTER(WHERE j.effective_on<$2::date) opening,sum(l.debit_minor-l.credit_minor) FILTER(WHERE j.effective_on>=$2::date) activity FROM journal_lines l
  JOIN journal_entries j ON(j.tenant_id,j.id)=(l.tenant_id,l.entry_id) WHERE l.tenant_id=a.tenant_id AND l.account_id=a.id AND j.posted AND j.currency=$4 AND j.effective_on<=$3
  ) b ON true WHERE a.tenant_id=$1 ORDER BY a.kind,a.code`,
      [t, from, to, currency]
    )
  ).rows;
  let lines: BookLine[] = [];
  const gross = (kind: string, column: 'opening' | 'activity' | 'closing') =>
    accounts.filter((a) => a.kind === kind).reduce((a, b) => a + BigInt(b[column]), 0n);
  const metrics: Record<string, string> = {};
  if (['profit_loss', 'income', 'expense'].includes(i.kind)) {
    for (const a of accounts.filter(
      (x) => ['income', 'expense'].includes(x.kind) && (i.kind === 'profit_loss' || i.kind === x.kind)
    ))
      lines.push({
        group: a.kind,
        label: a.name,
        amountMinor: (BigInt(a.activity) * (a.kind === 'income' ? -1n : 1n)).toString(),
      });
    metrics.incomeMinor = (-gross('income', 'activity')).toString();
    metrics.expenseMinor = gross('expense', 'activity').toString();
    metrics.profitMinor = (-gross('income', 'activity') - gross('expense', 'activity')).toString();
  } else if (i.kind === 'balance_sheet') {
    for (const a of accounts.filter((a) => ['asset', 'liability', 'equity'].includes(a.kind)))
      lines.push({
        group: a.kind,
        label: a.name,
        amountMinor: (BigInt(a.closing) * (a.kind === 'asset' ? 1n : -1n)).toString(),
      });
    const earnings = -gross('income', 'closing') - gross('expense', 'closing');
    lines.push({ group: 'equity', label: 'Cumulative earnings', amountMinor: earnings.toString() });
    metrics.assetsMinor = gross('asset', 'closing').toString();
    metrics.liabilitiesMinor = (-gross('liability', 'closing')).toString();
    metrics.equityMinor = (-gross('equity', 'closing') + earnings).toString();
  } else if (i.kind === 'trial_balance') {
    let debits = 0n,
      credits = 0n;
    for (const a of accounts) {
      const n = BigInt(a.closing),
        debit = n > 0n ? n : 0n,
        credit = n < 0n ? -n : 0n;
      debits += debit;
      credits += credit;
      lines.push({
        group: a.kind,
        label: a.code + ' · ' + a.name,
        amountMinor: n.toString(),
        debitMinor: debit.toString(),
        creditMinor: credit.toString(),
      });
    }
    metrics.debitsMinor = debits.toString();
    metrics.creditsMinor = credits.toString();
  } else {
    const parts = (
      await db.query(
        `SELECT coalesce(a.cash_flow_category,'operating') AS category,sum(l.credit_minor-l.debit_minor)::text amt FROM journal_lines l JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id) JOIN journal_entries j ON(j.tenant_id,j.id)=(l.tenant_id,l.entry_id) WHERE l.tenant_id=$1 AND j.posted AND j.currency=$4 AND j.effective_on BETWEEN $2 AND $3 AND a.cash_flow_category IS DISTINCT FROM 'cash' AND coalesce(a.control_role,'') NOT IN ('cash_receipts','settlement_bank')
 AND EXISTS(SELECT FROM journal_lines z JOIN chart_accounts cash ON(cash.tenant_id,cash.id)=(z.tenant_id,z.account_id) WHERE(z.tenant_id,z.entry_id)=(j.tenant_id,j.id) AND (cash.cash_flow_category='cash' OR cash.control_role IN('cash_receipts','settlement_bank'))) GROUP BY 1 ORDER BY 1`,
        [t, from, to, currency]
      )
    ).rows;
    lines = parts.map((x) => ({ group: x.category, label: x.category, amountMinor: x.amt }));
    const cash = accounts.filter((x) => x.cash_flow_category === 'cash');
    metrics.openingCashMinor = cash.reduce((a, x) => a + BigInt(x.opening), 0n).toString();
    metrics.closingCashMinor = cash.reduce((a, x) => a + BigInt(x.closing), 0n).toString();
    metrics.netCashFlowMinor = parts.reduce((a, x) => a + BigInt(x.amt), 0n).toString();
  }
  if (i.grouping === 'kind' || i.collapsed) {
    const grouped = new Map<string, { net: bigint; debit: bigint; credit: bigint }>();
    for (const x of lines) {
      const g = grouped.get(x.group) ?? { net: 0n, debit: 0n, credit: 0n };
      g.net += BigInt(x.amountMinor);
      g.debit += BigInt(x.debitMinor ?? 0);
      g.credit += BigInt(x.creditMinor ?? 0);
      grouped.set(x.group, g);
    }
    lines = [...grouped].map(([group, x]) => ({
      group,
      label: group,
      amountMinor: x.net.toString(),
      ...(i.kind === 'trial_balance'
        ? { debitMinor: x.debit.toString(), creditMinor: x.credit.toString() }
        : {}),
    }));
  }
  return { kind: i.kind, from, to, currency, metrics, lines };
}
export async function exportBookReport(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; report: BookReportInput; format: 'pdf' | 'csv'; taxPacket?: boolean }
) {
  bookCheck(c, i.taxPacket ? 'BK-10' : 'BK-08', true, true);
  if (!['pdf', 'csv'].includes(i.format) || (i.taxPacket && (i.format !== 'pdf' || i.report.period !== 'year')))
    return bad('Annual tax packets are full-year PDFs.');
  const outcome = await bookCommand(db, c, 'report.export', i, async () => {
    const reports: Awaited<ReturnType<typeof bookReport>>[] = [];
    for (const kind of i.taxPacket ? kinds : [i.report.kind])
      reports.push(await bookReport(db, c, { ...i.report, kind }));
    const first = reports[0],
      kind = i.taxPacket ? 'tax_packet' : first.kind,
      filename =
        (i.taxPacket ? 'Annual tax packet' : kind.replaceAll('_', ' ')) +
        ' ' +
        first.from +
        ' to ' +
        first.to +
        '.' +
        i.format;
    const business = (await db.query('SELECT display_name FROM tenants WHERE id=$1', [c.tenant])).rows[0]
      .display_name as string;
    const quote = (v: string) => '"' + v.replaceAll('"', '""') + '"';
    let bytes: Buffer;
    if (i.format === 'csv') {
      const report = first;
      bytes = Buffer.from(
        [
          [
            'Report',
            'From',
            'Through',
            'Group',
            'Account',
            'Currency',
            'Amount (minor units)',
            'Debit (minor units)',
            'Credit (minor units)',
          ],
          ...report.lines.map((x) => [
            report.kind,
            first.from,
            first.to,
            x.group,
            x.label,
            first.currency,
            x.amountMinor,
            x.debitMinor ?? '',
            x.creditMinor ?? '',
          ]),
          ...Object.entries(report.metrics).map(([k, v]) => [
            report.kind,
            first.from,
            first.to,
            'total',
            k,
            first.currency,
            v,
            '',
            '',
          ]),
        ]
          .map((row) =>
            row.map((val) => quote(/^[=+@\t\r]/.test(String(val)) ? "'" + val : String(val))).join(',')
          )
          .join('\r\n') + '\r\n'
      );
    } else
      bytes = await financePdf(filename, (doc) => {
        for (const [index, r] of reports.entries()) {
          if (index) doc.addPage();
          doc.font('Helvetica-Bold').fontSize(14).fillColor('#245341').text(business);
          doc.moveDown(0.2).fontSize(20).fillColor('#1b2a21').text(r.kind.replaceAll('_', ' '));
          doc
            .font('Helvetica')
            .fontSize(10)
            .text(first.from + ' to ' + first.to + ' · ' + first.currency)
            .moveDown();
          for (const x of r.lines) {
            if (doc.y > 650) doc.addPage();
            doc.text(
              x.label +
                '  ·  ' +
                (x.debitMinor === undefined
                  ? formatMinor(x.amountMinor, first.currency)
                  : 'Debit ' +
                    formatMinor(x.debitMinor, first.currency) +
                    '   Credit ' +
                    formatMinor(x.creditMinor!, first.currency))
            );
          }
          doc.moveDown().font('Helvetica-Bold');
          for (const [k, v] of Object.entries(r.metrics))
            doc.text(
              k.replace(/Minor$/, '').replace(/[A-Z]/g, (c) => ' ' + c.toLowerCase()) +
                '   ' +
                formatMinor(v, first.currency)
            );
        }
      });
    const asset = randomUUID(),
      exp = randomUUID(),
      mime = i.format === 'pdf' ? 'application/pdf' : 'text/csv';
    await db.query(
      "INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'ready')",
      [
        c.tenant,
        asset,
        c.member,
        'book-reports/' + exp,
        bytes.length,
        mime,
        filename,
        createHash('sha256').update(bytes).digest(),
      ]
    );
    await db.query(
      'INSERT INTO statement_exports(tenant_id,id,period_from,period_to,kind,requested_by,requested_operator,layout,asset_id,as_of) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now())',
      [
        c.tenant,
        exp,
        first.from,
        first.to,
        kind,
        c.member,
        c.operator,
        JSON.stringify({
          format: i.format,
          grouping: i.report.grouping ?? 'account',
          engagement: c.engagement,
          metrics: first.metrics,
        }),
        asset,
      ]
    );
    await db.query('INSERT INTO book_report_files(tenant_id,id,asset_id,bytes) VALUES($1,$2,$3,$4)', [
      c.tenant,
      exp,
      asset,
      bytes,
    ]);
    return { id: exp, filename, mime };
  });
  const f = (
    await db.query<{ bytes: Buffer }>('SELECT bytes FROM book_report_files WHERE tenant_id=$1 AND id=$2', [
      c.tenant,
      outcome.id,
    ])
  ).rows[0];
  return { ...outcome, base64: f.bytes.toString('base64') };
}
export async function catchup(
  db: PoolClient,
  c: BookContext,
  i: {
    commandId: string;
    action: 'quote' | 'approve' | 'start' | 'complete';
    id?: string;
    firstMonth?: string;
    months?: number;
    quoteRef?: string;
  }
) {
  bookCheck(c, i.action === 'quote' ? 'BK-01' : i.action === 'approve' ? 'BK-02' : 'BK-11', true);
  return bookCommand(db, c, 'catchup.' + i.action, i, async () => {
    if (i.action === 'quote') {
      if (
        !c.operator ||
        !Number.isInteger(i.months) ||
        i.months! < 1 ||
        i.months! > 24 ||
        !note(i.quoteRef, 200)
      )
        return bad('A separate quote must cover one to 24 months.');
      const historical = (
        await db.query(
          "SELECT $1::date+$2::int*interval '1 month'<=date_trunc('month',now() AT TIME ZONE timezone) AS ok FROM tenants WHERE id=$3",
          [day(i.firstMonth + '-01'), i.months, c.tenant]
        )
      ).rows[0];
      if (!historical?.ok) return bad('Catch-up must cover completed calendar months.');
      return (
        await db.query(
          "INSERT INTO catchup_assignments(tenant_id,engagement_id,first_month,months,quote_ref,state) VALUES($1,$2,$3,$4,$5,'quoted') RETURNING id,state",
          [c.tenant, c.engagement, day(i.firstMonth + '-01'), i.months, i.quoteRef]
        )
      ).rows[0];
    }
    const r = (
      await db.query(
        'SELECT * FROM catchup_assignments WHERE tenant_id=$1 AND engagement_id=$2 AND id=$3 FOR UPDATE',
        [c.tenant, c.engagement, id(i.id)]
      )
    ).rows[0];
    if (!r) return lost('Catch-up engagement unavailable.');
    if (i.action === 'approve') {
      if (!c.member || r.state !== 'quoted' || i.quoteRef !== r.quote_ref)
        return conflict('Confirm the quoted catch-up agreement before starting.');
      await db.query(
        "UPDATE catchup_assignments SET state='approved',approved_by=$3 WHERE tenant_id=$1 AND id=$2",
        [c.tenant, r.id, c.member]
      );
      return { id: r.id, state: 'approved' };
    }
    if (!c.operator) return deny();
    if (i.action === 'start' && r.state === 'approved') {
      await db.query(
        `INSERT INTO book_periods(tenant_id,starts_on,ends_on,state,review_due_at) SELECT $1,mon::date,(mon+interval '1 month - 1 day')::date,'open',mon+interval '1 month 5 days' FROM generate_series($2::date,$2::date+($3::int-1)*interval '1 month',interval '1 month') mon
 WHERE NOT EXISTS(SELECT FROM book_periods p WHERE p.tenant_id=$1 AND p.starts_on=mon::date)`,
        [c.tenant, r.first_month, r.months]
      );
      await db.query("UPDATE catchup_assignments SET state='working' WHERE tenant_id=$1 AND id=$2", [
        c.tenant,
        r.id,
      ]);
      return { id: r.id, state: 'working' };
    }
    if (i.action === 'complete' && r.state === 'working') {
      const n = (
        await db.query(
          "SELECT count(*)::int n FROM book_periods WHERE tenant_id=$1 AND starts_on>=$2 AND starts_on<$2::date+$3::int*interval '1 month' AND state='closed'",
          [c.tenant, r.first_month, r.months]
        )
      ).rows[0].n;
      if (n !== r.months) return conflict('Each catch-up month must close before completion.');
      await db.query("UPDATE catchup_assignments SET state='complete' WHERE tenant_id=$1 AND id=$2", [
        c.tenant,
        r.id,
      ]);
      return { id: r.id, state: 'complete' };
    }
    return conflict('Catch-up agreement changed.');
  });
}
