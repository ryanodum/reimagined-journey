/** Each relation has a fixed grain. Identifiers and expressions are internal constants. */
export interface ReportDataset {
  key: string;
  label: string;
  feature: string;
  resources: string[];
  sql: string;
  clientSql?: string;
  hasVoidRows: boolean;
  dateBases: Record<string, string>;
  extras: string[];
  monetary: string[];
  costs: string[];
  aggregateColumns?: string[];
  aggregate?: 'source' | 'products' | 'aging' | 'tax' | 'team';
}
const fxDate = '(now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id=$1))::date';
const cutoff = 'coalesce($3::date,' + fxDate + ')';
// Build civil-day filters in the workspace's timezone. Native date columns already represent a civil day.
const tenantDate = (timestamp: string) =>
  `(${timestamp} AT TIME ZONE (SELECT timezone FROM tenants WHERE id=$1))::date`;
const jobIncome =
  'coalesce((SELECT sum(round(l.quantity*l.unit_price_minor)) FROM job_lines l WHERE l.tenant_id=j.tenant_id AND l.job_id=j.id),0)';
const jobClosed =
  `(SELECT ${tenantDate('max(recorded_at)')} FROM outbox_events WHERE tenant_id=j.tenant_id AND aggregate_id=j.id AND topic='job.closed')`;

const pieces = (
  label: string,
  source: string,
  feature: string,
  resources: string[],
  extras: string[] = [],
  monetary: string[] = [],
  dates: Record<string, string> = { date: 'event_date' },
  costs: string[] = []
): ReportDataset => ({
  key: label,
  hasVoidRows: label === 'invoices' || label === 'commissions',
  label: label
    .split('-')
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' '),
  feature,
  resources,
  sql: source,
  extras,
  monetary,
  costs,
  dateBases: dates
});
// The schema records converted_at both for converted leads and for customers created directly.
const clientDates = { date: 'event_date', converted: 'converted_date' };
const convertedDate = '(c.converted_at AT TIME ZONE t.timezone)::date AS converted_date';
const jobs = (recurring: boolean) =>
  pieces(
    recurring ? 'recurring-jobs' : 'one-off-jobs',
    `SELECT j.id,j.client_id,j.title label,j.status,${tenantDate('j.created_at')} event_date,j.starts_on service_date,${jobClosed} closed_date,j.currency,${recurring ? jobIncome : 'profit.revenue'} amount_minor,
 j.id "jobId",j.job_number::text "jobNumber",j.job_type "jobType",
 ${recurring ? `ARRAY(SELECT rrule FROM visit_patterns v WHERE v.tenant_id=j.tenant_id AND v.job_id=j.id AND retired_at IS NULL) "visitSchedules", b.rrule "billingSchedule",b.mode "billingMode"` : `(profit.material+profit.labor+profit.expenses)::text "costMinor",(profit.revenue-profit.material-profit.labor-profit.expenses)::text "profitMinor",profit.below "belowThreshold"`}
 FROM jobs j ${recurring ? '' : `CROSS JOIN LATERAL fsm.one_off_profit(j.tenant_id,j.id,${cutoff}) profit`} LEFT JOIN billing_schedules b ON b.tenant_id=j.tenant_id AND b.job_id=j.id AND b.stopped_at IS NULL WHERE j.tenant_id=$1 AND j.kind ${recurring ? "IN('recurring','as_needed')" : "='one_off'"}`,
    recurring ? 'OPS108' : 'OPS107',
    ['jobs', 'clients'],
    [
      'jobId',
      'jobNumber',
      'jobType',
      ...(recurring ? ['visitSchedules', 'billingSchedule', 'billingMode'] : ['costMinor', 'profitMinor','belowThreshold'])
    ],
    recurring ? [] : ['costMinor','profitMinor'],
    { created: 'event_date', scheduled: 'service_date', closed: 'closed_date' },
    recurring ? [] : ['costMinor', 'profitMinor','belowThreshold']
  );
const invoiceBase = `SELECT i.id,i.client_id,i.number label,i.state status,i.issued_on event_date,
 ${tenantDate('i.created_at')} created_date,i.due_on due_date,paid.day paid_date,
 i.currency,i.total_minor amount_minor,i.tax_minor::text "taxMinor",i.discount_minor::text "discountMinor",
 invoice_unallocated(i.tenant_id,i.id)::text "outstandingMinor",
 (SELECT CASE WHEN count(DISTINCT job_id)=1 THEN min(job_id::text)::uuid END FROM invoice_sources WHERE tenant_id=i.tenant_id AND invoice_id=i.id) "jobId",
 i.issued_on::text "issuedOn",i.due_on::text "dueOn",paid.day-i.issued_on "daysToPaid",
 ARRAY(SELECT DISTINCT coalesce(c.display_name,d.recipient_ref) FROM invoice_deliveries d LEFT JOIN contacts c ON c.tenant_id=d.tenant_id AND c.client_id=i.client_id
   AND (c.id=d.contact_id OR (d.contact_id IS NULL AND d.channel='portal' AND c.id::text=d.recipient_ref))
   WHERE d.tenant_id=i.tenant_id AND d.invoice_id=i.id AND d.state='sent' ORDER BY 1) contacts,
 ARRAY(SELECT DISTINCT d.recipient_ref FROM invoice_deliveries d WHERE d.tenant_id=i.tenant_id AND d.invoice_id=i.id
   AND d.channel IN('email','sms') AND d.state='sent' ORDER BY 1) "recipientAddresses",
 ARRAY(SELECT DISTINCT m.display_name FROM invoice_sources src JOIN visits v ON v.tenant_id=src.tenant_id AND v.job_id=src.job_id AND (src.visit_id IS NULL OR v.id=src.visit_id)
   JOIN schedule_assignments sa ON(sa.tenant_id,sa.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
   JOIN members m ON(m.tenant_id,m.id)=(sa.tenant_id,sa.member_id) WHERE src.tenant_id=i.tenant_id AND src.invoice_id=i.id ORDER BY 1) "visitAssignees",
 (SELECT coalesce(sum(a.amount_minor),0)::text FROM credit_applications a JOIN client_credits cr ON(cr.tenant_id,cr.id)=(a.tenant_id,a.credit_id)
    WHERE a.tenant_id=i.tenant_id AND a.invoice_id=i.id AND a.release_entry_id IS NULL AND cr.kind='deposit') "depositMinor",
 (SELECT coalesce(sum(allocated.share),0)::text FROM payment_allocations a JOIN payments p ON(p.tenant_id,p.id)=(a.tenant_id,a.payment_id)
    CROSS JOIN LATERAL(SELECT p.tip_minor-coalesce(sum(r.tip_minor),0) net FROM refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.state='settled') tips
    CROSS JOIN LATERAL(SELECT (round(tips.net * (sum(allocation.amount_minor::numeric) FILTER(WHERE allocation.invoice_id<=i.id)) / sum(allocation.amount_minor)) -
       round(tips.net * coalesce(sum(allocation.amount_minor::numeric) FILTER(WHERE allocation.invoice_id<i.id),0) / sum(allocation.amount_minor))) AS share
      FROM payment_allocations allocation WHERE allocation.tenant_id=p.tenant_id AND allocation.payment_id=p.id) allocated
    WHERE a.tenant_id=i.tenant_id AND a.invoice_id=i.id) "tipMinor",
 EXISTS(SELECT FROM invoice_hub_views h WHERE h.tenant_id=i.tenant_id AND h.invoice_id=i.id) "hubViewed"
 FROM invoices i LEFT JOIN LATERAL(SELECT max(e.effective_on) AS day FROM invoice_changes c JOIN journal_entries e ON(e.tenant_id,e.id)=(c.tenant_id,c.entry_id)
     WHERE c.tenant_id=i.tenant_id AND c.invoice_id=i.id AND c.new_state='paid' AND i.state='paid') paid ON true
 WHERE i.tenant_id=$1 AND i.state NOT IN ('draft','reverted')`;
// Aggregate independent journal streams before combining them. Joining the raw streams
// would count an allocation more than once when an invoice also has credits or refunds.
const agingLedger = `latest_state AS (
  SELECT DISTINCT ON (c.invoice_id) c.invoice_id, c.new_state
  FROM invoice_changes c JOIN journal_entries e ON (e.tenant_id,e.id)=(c.tenant_id,c.entry_id)
  WHERE c.tenant_id=$1 AND e.posted AND e.effective_on <= (SELECT day FROM report_date)
  ORDER BY c.invoice_id, c.revision DESC
), movements AS (
  SELECT a.invoice_id, -sum(a.amount_minor) AS delta
  FROM payment_allocations a JOIN journal_entries e ON (e.tenant_id,e.id)=(a.tenant_id,a.entry_id)
  WHERE a.tenant_id=$1 AND e.posted AND e.effective_on <= (SELECT day FROM report_date)
  GROUP BY a.invoice_id
  UNION ALL
  SELECT a.invoice_id, -sum(a.amount_minor)
  FROM credit_applications a JOIN journal_entries e ON (e.tenant_id,e.id)=(a.tenant_id,a.entry_id)
  LEFT JOIN journal_entries released ON (released.tenant_id,released.id)=(a.tenant_id,a.release_entry_id)
  WHERE a.tenant_id=$1 AND e.posted AND e.effective_on <= (SELECT day FROM report_date)
    AND (released.effective_on IS NULL OR released.effective_on > (SELECT day FROM report_date))
  GROUP BY a.invoice_id
  UNION ALL
  SELECT a.invoice_id, sum(r.principal_minor)
  FROM refunds r JOIN payment_allocations a ON (a.tenant_id,a.id)=(r.tenant_id,r.allocation_id)
  JOIN journal_entries e ON (e.tenant_id,e.id)=(r.tenant_id,r.entry_id)
  WHERE r.tenant_id=$1 AND e.posted AND e.effective_on <= (SELECT day FROM report_date)
  GROUP BY a.invoice_id
  UNION ALL
  SELECT r.invoice_id, -sum(r.amount_minor)
  FROM referral_redemptions r JOIN journal_entries e ON (e.tenant_id,e.id)=(r.tenant_id,r.journal_id)
  LEFT JOIN journal_entries reversed ON (reversed.tenant_id,reversed.id)=(r.tenant_id,r.reversal_journal_id)
  WHERE r.tenant_id=$1 AND e.posted AND e.effective_on <= (SELECT day FROM report_date)
    AND (reversed.effective_on IS NULL OR reversed.effective_on > (SELECT day FROM report_date))
  GROUP BY r.invoice_id
), balances AS (
  SELECT invoice_id, sum(delta) AS delta FROM movements GROUP BY invoice_id
)`;

function agingRows(singleClient: boolean): string {
  const amount = singleClient ? 'b.amount' : 'i.total_minor + coalesce(b.delta, 0)';
  const joins = singleClient
    ? 'CROSS JOIN LATERAL (SELECT fsm.report_invoice_balance(i.tenant_id, i.id, d.day) AS amount) b'
    : 'LEFT JOIN latest_state s ON s.invoice_id=i.id LEFT JOIN balances b ON b.invoice_id=i.id';
  const state = singleClient ? '' : "AND coalesce(s.new_state,'issued') NOT IN ('void','written_off','reverted')";
  return `WITH report_date AS (SELECT ${cutoff} AS day)${singleClient ? '' : ', ' + agingLedger}
    SELECT i.id, i.client_id, i.number AS label,
      CASE WHEN i.due_on >= d.day THEN 'current' WHEN d.day-i.due_on <= 30 THEN '1-30'
        WHEN d.day-i.due_on <= 60 THEN '31-60' WHEN d.day-i.due_on <= 90 THEN '61-90' ELSE '91+' END AS status,
      d.day AS event_date, i.currency, ${amount} AS amount_minor, i.due_on::text AS "dueOn", d.day-i.due_on AS "daysOverdue"
    FROM invoices i CROSS JOIN report_date d ${joins}
    WHERE i.tenant_id=$1 AND $1=fsm.tenant_id() AND i.issued_on <= d.day ${state} AND (${amount}) > 0`;
}

const aging = (forecast: boolean) => ({
  ...pieces(
    forecast ? 'projected-income' : 'aged-receivables',
    agingRows(false),
    'OPS-SUP05',
    ['invoices', 'clients', 'ledger'],
    ['dueOn', 'daysOverdue']
  ),
  // Selective reads can use the invoice index without aggregating the entire account.
  clientSql: agingRows(true),
  aggregate: 'aging' as const
});
export const reportDatasets: ReportDataset[] = [
  jobs(false),
  jobs(true),
  pieces(
    'visits',
    `SELECT v.id,j.client_id,s.title label,s.state status,s.local_day event_date,j.currency,
 coalesce(e.revenue_minor,0) amount_minor,j.id "jobId",s.duration_minutes "durationMinutes",v.completed_at "completedAt",
 ARRAY(SELECT DISTINCT m.display_name FROM schedule_assignments a JOIN members m ON(m.tenant_id,m.id)=(a.tenant_id,a.member_id) WHERE a.tenant_id=s.tenant_id AND a.schedule_item_id=s.id ORDER BY m.display_name) assignees
 FROM visits v JOIN jobs j ON (j.tenant_id,j.id)=(v.tenant_id,v.job_id) JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
 LEFT JOIN job_visit_earnings e ON(e.tenant_id,e.visit_id)=(v.tenant_id,v.id) WHERE v.tenant_id=$1`,
    'OPS109',
    ['jobs', 'schedule', 'clients'],
    ['jobId', 'durationMinutes', 'completedAt', 'assignees'],
  ),
  pieces(
    'requests',
    `SELECT r.id,r.client_id,r.summary label,r.status,${tenantDate('r.created_at')} event_date,NULL::text currency,NULL::numeric amount_minor,r.origin,
 (SELECT min(q.created_at) FROM quotes q WHERE q.tenant_id=r.tenant_id AND q.request_id=r.id) "quotedAt",
 (SELECT min(j.created_at) FROM jobs j LEFT JOIN quotes q ON(q.tenant_id,q.id)=(j.tenant_id,j.quote_id) WHERE j.tenant_id=r.tenant_id AND (j.request_id=r.id OR q.request_id=r.id)) "convertedAt" FROM requests r WHERE r.tenant_id=$1`,
    'OPS110',
    ['requests', 'clients', 'jobs', 'quotes'],
    ['origin', 'quotedAt', 'convertedAt'],
  ),
  pieces(
    'clients',
    `SELECT c.id,c.id client_id,c.display_name label,c.lifecycle status,${tenantDate('c.created_at')} event_date,${convertedDate},t.currency,
 (SELECT coalesce(sum(total_minor),0) FROM invoices WHERE tenant_id=c.tenant_id AND client_id=c.id AND currency=t.currency AND state IN('issued','paid','written_off')) amount_minor,
 a.utm_campaign "utmCampaign",a.utm_source "utmSource",a.utm_medium "utmMedium",c.converted_at "convertedAt",
 (SELECT count(*) FROM quotes WHERE tenant_id=c.tenant_id AND client_id=c.id)::int quotes,(SELECT count(*) FROM jobs WHERE tenant_id=c.tenant_id AND client_id=c.id)::int jobs
 FROM clients c JOIN tenants t ON t.id=c.tenant_id LEFT JOIN LATERAL(SELECT * FROM client_attributions WHERE tenant_id=c.tenant_id AND client_id=c.id ORDER BY captured_at,id LIMIT 1)a ON true WHERE c.tenant_id=$1 AND c.merged_into IS NULL`,
    'OPS111',
    ['clients', 'invoices', 'jobs', 'quotes'],
    ['utmCampaign', 'utmSource', 'utmMedium', 'convertedAt', 'quotes', 'jobs'],
    [],
    clientDates,
  ),
  {
    ...pieces(
      'lead-sources',
      `SELECT c.id,c.id client_id,coalesce(s.name,'Unattributed') label,c.lifecycle status,${tenantDate('c.created_at')} event_date,${convertedDate},coalesce(i.currency,t.currency) currency,coalesce(i.total_minor,0) amount_minor,1::int "leadCount",0::int "trackedCalls" FROM clients c JOIN tenants t ON t.id=c.tenant_id LEFT JOIN lead_sources s ON(s.tenant_id,s.id)=(c.tenant_id,c.lead_source_id) LEFT JOIN LATERAL(SELECT currency,total_minor FROM invoices WHERE tenant_id=c.tenant_id AND client_id=c.id AND state IN('issued','paid','written_off') ORDER BY issued_on,id LIMIT 1)i ON true WHERE c.tenant_id=$1 AND c.merged_into IS NULL
       UNION ALL SELECT v.id,v.client_id,coalesce(nullif(s.lead_source,''),s.name),'call',${tenantDate('v.started_at')},NULL::date,t.currency,0,0,1
       FROM voip_calls v JOIN call_tracking_sources s ON(s.tenant_id,s.id)=(v.tenant_id,v.call_tracking_source_id)
       JOIN tenants t ON t.id=v.tenant_id WHERE v.tenant_id=$1 AND v.direction='inbound'`,
      'OPS112',
      ['clients', 'invoices'],
      ['leadCount', 'trackedCalls'],
      [],
      clientDates,
    ),
    aggregate: 'source',
  },
  pieces(
    'reengagement',
    `SELECT c.id,c.id client_id,c.display_name label,CASE WHEN EXISTS(SELECT FROM jobs WHERE tenant_id=c.tenant_id AND client_id=c.id AND kind='recurring' AND status NOT IN('closed','archived')) THEN 'active_recurring' ELSE 'inactive' END status,${cutoff} event_date,NULL::text currency,NULL::numeric amount_minor,closed.last_date::text "lastClosedOn" FROM clients c LEFT JOIN LATERAL(SELECT max(${jobClosed}) last_date FROM jobs j WHERE j.tenant_id=c.tenant_id AND j.client_id=c.id AND j.status='closed') closed ON true WHERE c.tenant_id=$1 AND c.lifecycle='client' AND c.archived_at IS NULL AND (closed.last_date IS NULL OR closed.last_date<${cutoff}-interval '12 months')`,
    'OPS113',
    ['clients', 'jobs'],
    ['lastClosedOn'],
  ),
  pieces(
    'checklist-responses',
    `SELECT x.id,j.client_id,s.title label,'saved' status,${tenantDate('x.saved_at')} event_date,NULL::text currency,NULL::numeric amount_minor,v.template_id "templateId",x.version_id "templateVersion",x.job_id "jobId",coalesce((SELECT jsonb_object_agg(question_id,value) FROM checklist_answers WHERE tenant_id=x.tenant_id AND instance_id=x.id),'{}') answers FROM checklist_instances x JOIN checklist_versions v ON(v.tenant_id,v.id)=(x.tenant_id,x.version_id) JOIN schedule_items s ON(s.tenant_id,s.id)=(x.tenant_id,x.schedule_item_id) LEFT JOIN jobs j ON(j.tenant_id,j.id)=(x.tenant_id,x.job_id) WHERE x.tenant_id=$1 AND x.saved_at IS NOT NULL`,
    'OPS114',
    ['checklists', 'schedule'],
    ['templateId', 'templateVersion', 'jobId', 'answers'],
  ),
  pieces(
    'timesheets',
    `SELECT e.id,j.client_id,m.display_name label,CASE WHEN e.paid_at IS NOT NULL THEN 'paid' WHEN e.approved_at IS NOT NULL THEN 'approved' WHEN e.ended_at IS NOT NULL THEN 'stopped' ELSE 'running' END status,(e.started_at AT TIME ZONE t.timezone)::date event_date,e.currency,NULL::numeric amount_minor,e.member_id "workerId",e.job_id "jobId",e.label_snapshot activity,e.source,round(extract(epoch FROM e.ended_at-e.started_at))::int seconds,e.is_payable payable FROM time_entries e JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.member_id) JOIN tenants t ON t.id=e.tenant_id LEFT JOIN jobs j ON(j.tenant_id,j.id)=(e.tenant_id,e.job_id) WHERE e.tenant_id=$1`,
    'OPS115',
    ['timesheets'],
    ['workerId', 'jobId', 'activity', 'source', 'seconds', 'payable'],
  ),
  {
    ...pieces(
      'waypoints',
      `SELECT w.id,j.client_id,m.display_name label,w.kind status,(w.observed_at AT TIME ZONE t.timezone)::date event_date,NULL::text currency,NULL::numeric amount_minor,ST_Y(w.point) latitude,ST_X(w.point) longitude,w.member_id "workerId",w.accuracy_m::text "accuracyMeters",w.observed_at "observedAt" FROM field_waypoints w JOIN tenants t ON t.id=w.tenant_id JOIN members m ON(m.tenant_id,m.id)=(w.tenant_id,w.member_id) LEFT JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(w.tenant_id,w.schedule_item_id) LEFT JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) WHERE w.tenant_id=$1`,
      'OPS115',
      ['waypoints'],
      ['workerId', 'latitude', 'longitude', 'accuracyMeters', 'observedAt'],
    ),
  },
  pieces(
    'quote-conversion',
    `SELECT q.id,q.client_id,q.quote_number label,q.status,${tenantDate('q.issued_at')} event_date,q.currency,r.grand_total_minor amount_minor,q.revision,q.issued_at "sentAt",q.converted_at "convertedAt",${tenantDate('q.converted_at')} converted_date,q.approved_at "approvedAt",${tenantDate('q.created_at')} created_date,
 ARRAY(SELECT DISTINCT c.display_name FROM quote_deliveries d JOIN contacts c ON(c.tenant_id,c.id)=(d.tenant_id,d.contact_id) WHERE d.tenant_id=q.tenant_id AND d.quote_id=q.id ORDER BY c.display_name) recipients,
 ARRAY(SELECT l.name FROM quote_lines l WHERE l.tenant_id=q.tenant_id AND l.quote_id=q.id AND l.is_selected ORDER BY l.position,l.id) "lineItems" ,coalesce(acc.deposit_minor::text,r.render_input->>'depositMinor',CASE q.deposit_mode WHEN 'percent' THEN round(r.grand_total_minor::numeric*q.deposit_bps/10000)::text WHEN 'fixed' THEN least(q.deposit_amount_minor,r.grand_total_minor)::text ELSE '0' END) "depositMinor",
 ARRAY(SELECT DISTINCT m.display_name FROM quote_deliveries d JOIN members m ON(m.tenant_id,m.id)=(d.tenant_id,d.requested_by) WHERE d.tenant_id=q.tenant_id AND d.quote_id=q.id AND d.sent_at IS NOT NULL ORDER BY 1) senders FROM quotes q LEFT JOIN quote_revisions r ON(r.tenant_id,r.quote_id,r.revision)=(q.tenant_id,q.id,q.revision) LEFT JOIN quote_acceptances acc ON(acc.tenant_id,acc.quote_id,acc.revision)=(q.tenant_id,q.id,q.revision) WHERE q.tenant_id=$1 AND (q.issued_at IS NOT NULL OR q.converted_at IS NOT NULL)`,
    'OPS-SUP01',
    ['quotes', 'clients', 'pricing'],
    ['revision', 'sentAt', 'convertedAt', 'approvedAt', 'depositMinor', 'recipients', 'lineItems', 'senders'],
    ['depositMinor'],
    { sent: 'event_date', created: 'created_date', converted: 'converted_date' },
  ),
  pieces(
    'invoices',
    invoiceBase,
    'OPS-SUP03',
    ['invoices', 'clients', 'properties', 'pricing'],
    [
      'jobId',
      'taxMinor',
      'discountMinor',
      'outstandingMinor',
      'issuedOn',
      'dueOn',
      'contacts',
      'recipientAddresses',
      'visitAssignees',
      'daysToPaid',
      'depositMinor',
      'tipMinor',
      'hubViewed',
    ],
    ['taxMinor', 'discountMinor', 'outstandingMinor', 'depositMinor', 'tipMinor'],
    { issued: 'event_date', created: 'created_date', due: 'due_date', paid: 'paid_date' },
  ),
  aging(false),
  aging(true),
];

const tax = (cash: boolean): ReportDataset => ({
  ...pieces(
    cash ? 'cash-taxation' : 'accrual-taxation',
    cash
      ? `WITH receipts AS (SELECT a.id,a.invoice_id,${tenantDate('p.received_at')} dt,a.amount_minor principal FROM payment_allocations a JOIN payments p ON(p.tenant_id,p.id)=(a.tenant_id,a.payment_id) WHERE a.tenant_id=$1
 UNION ALL SELECT r.id,a.invoice_id,e.effective_on,-r.principal_minor FROM refunds r JOIN payment_allocations a ON(a.tenant_id,a.id)=(r.tenant_id,r.allocation_id) JOIN journal_entries e ON(e.tenant_id,e.id)=(r.tenant_id,r.entry_id) WHERE r.tenant_id=$1 AND r.state='settled'
 UNION ALL SELECT a.id,a.invoice_id,e.effective_on,CASE WHEN x.released THEN -a.amount_minor ELSE a.amount_minor END
   FROM credit_applications a JOIN client_credits c ON(c.tenant_id,c.id)=(a.tenant_id,a.credit_id) AND c.payment_id IS NOT NULL
   CROSS JOIN LATERAL(VALUES(a.entry_id,false),(a.release_entry_id,true)) x(entry_id,released)
   JOIN journal_entries e ON(e.tenant_id,e.id)=(a.tenant_id,x.entry_id) WHERE a.tenant_id=$1),
 unallocated AS(
   SELECT c.id,c.client_id,c.currency,e.effective_on, c.original_minor amount FROM client_credits c JOIN journal_entries e ON(e.tenant_id,e.id)=(c.tenant_id,c.entry_id) WHERE c.tenant_id=$1 AND c.payment_id IS NOT NULL
   UNION ALL SELECT a.id,c.client_id,c.currency,e.effective_on,CASE WHEN x.released THEN a.amount_minor ELSE -a.amount_minor END
     FROM credit_applications a JOIN client_credits c ON(c.tenant_id,c.id)=(a.tenant_id,a.credit_id) AND c.payment_id IS NOT NULL
     CROSS JOIN LATERAL(VALUES(a.entry_id,false),(a.release_entry_id,true)) x(entry_id,released)
     JOIN journal_entries e ON(e.tenant_id,e.id)=(a.tenant_id,x.entry_id) WHERE a.tenant_id=$1
   UNION ALL SELECT r.id,c.client_id,c.currency,e.effective_on,-r.principal_minor FROM refunds r JOIN client_credits c ON(c.tenant_id,c.id)=(r.tenant_id,r.credit_id) AND c.payment_id IS NOT NULL
     JOIN journal_entries e ON(e.tenant_id,e.id)=(r.tenant_id,r.entry_id) WHERE r.tenant_id=$1 AND r.state='settled' AND r.principal_minor>0),
 cumulative AS (SELECT *,sum(principal) OVER(PARTITION BY invoice_id ORDER BY dt,id,principal DESC ROWS UNBOUNDED PRECEDING) paid FROM receipts)
 SELECT x.id,i.client_id,x.label,'cash' status,p.dt event_date,i.currency,
 round(x.tax_minor*p.paid/nullif(i.total_minor,0))-round(x.tax_minor*(p.paid-p.principal)/nullif(i.total_minor,0)) amount_minor,
 (round(x.tax_base_minor*p.paid/nullif(i.total_minor,0))-round(x.tax_base_minor*(p.paid-p.principal)/nullif(i.total_minor,0)))::text "taxableMinor", '0'::text "unallocatedMinor" FROM cumulative p JOIN invoices i ON i.tenant_id=$1 AND i.id=p.invoice_id JOIN invoice_tax_lines x ON(x.tenant_id,x.invoice_id)=(i.tenant_id,i.id)
 UNION ALL SELECT id,client_id,'Unallocated revenue','unallocated',effective_on,currency,0,'0',amount::text FROM unallocated`
      : `SELECT x.id,i.client_id,x.label,i.state status,i.issued_on event_date,i.currency,x.tax_minor amount_minor,x.tax_base_minor::text "taxableMinor",'0'::text "unallocatedMinor" FROM invoice_tax_lines x JOIN invoices i ON(i.tenant_id,i.id)=(x.tenant_id,x.invoice_id) WHERE x.tenant_id=$1 AND i.state IN('issued','paid','written_off')`,
    'OPS-SUP04',
    ['invoices', 'ledger', 'pricing'],
    ['taxableMinor','unallocatedMinor'],
    ['taxableMinor','unallocatedMinor']
  ),
  aggregate: 'tax'
});
reportDatasets.push(
  tax(false),
  tax(true),
  {
    ...pieces(
      'products-services',
      `SELECT l.id,q.client_id,l.name label,'quoted' status,${tenantDate('q.issued_at')} event_date,q.currency,round(l.unit_price_minor*l.quantity) amount_minor,l.quantity::text quantity FROM quote_lines l JOIN quotes q ON(q.tenant_id,q.id)=(l.tenant_id,l.quote_id) WHERE l.tenant_id=$1 AND q.issued_at IS NOT NULL AND l.is_selected
 UNION ALL SELECT l.id,j.client_id,l.description,'scheduled',j.starts_on,j.currency,round(l.unit_price_minor*l.quantity),l.quantity::text FROM job_lines l JOIN jobs j ON(j.tenant_id,j.id)=(l.tenant_id,l.job_id) WHERE l.tenant_id=$1 AND EXISTS(SELECT FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) WHERE v.tenant_id=j.tenant_id AND v.job_id=j.id AND s.local_day IS NOT NULL)
 UNION ALL SELECT l.id,i.client_id,l.description,'invoiced',i.issued_on,i.currency,l.net_minor,l.quantity::text FROM invoice_lines l JOIN invoices i ON(i.tenant_id,i.id)=(l.tenant_id,l.invoice_id) WHERE l.tenant_id=$1 AND i.state IN('issued','paid','written_off')`,
      'OPS-SUP02',
      ['quotes', 'jobs', 'invoices', 'pricing'],
      ['quantity']
    ),
    aggregate: 'products'
  },
  pieces(
    'client-balances',
    `SELECT c.id,c.id client_id,c.display_name label,'posted' status,${cutoff} event_date,e.currency,sum(l.debit_minor-l.credit_minor) amount_minor,
 sum(l.debit_minor)::text "debitsMinor",sum(l.credit_minor)::text "creditsMinor",
 coalesce(sum(l.debit_minor-l.credit_minor) FILTER (WHERE a.control_role='accounts_receivable'),0)::text "receivableMinor",
 coalesce(sum(l.credit_minor-l.debit_minor) FILTER (WHERE a.control_role='client_credit_liability'),0)::text "availableCreditMinor",
 coalesce(sum(l.debit_minor-l.credit_minor) FILTER (WHERE a.control_role='accounts_receivable' AND (e.event_type='invoice.issued' OR orig.event_type='invoice.issued')),0)::text "totalInvoicedMinor",
 ((SELECT coalesce(sum(p.principal_minor),0) FROM payments p WHERE p.tenant_id=c.tenant_id AND p.client_id=c.id AND p.currency=e.currency AND ${tenantDate('p.received_at')}<=${cutoff})-
  (SELECT coalesce(sum(r.principal_minor),0) FROM refunds r JOIN payments p ON(p.tenant_id,p.id)=(r.tenant_id,r.payment_id) JOIN journal_entries re ON(re.tenant_id,re.id)=(r.tenant_id,r.entry_id)
   WHERE r.tenant_id=c.tenant_id AND p.client_id=c.id AND p.currency=e.currency AND r.state='settled' AND re.effective_on<=${cutoff}))::text "paidToDateMinor" FROM journal_entries e
 LEFT JOIN journal_entries orig ON(orig.tenant_id,orig.id)=(e.tenant_id,e.reversal_of) JOIN journal_lines l ON(l.tenant_id,l.entry_id)=(e.tenant_id,e.id) JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id) JOIN clients c ON(c.tenant_id,c.id)=(l.tenant_id,l.client_id) WHERE e.tenant_id=$1 AND e.posted AND e.effective_on<=${cutoff} AND a.control_role IN('accounts_receivable','client_credit_liability') GROUP BY c.tenant_id,c.id,e.currency`,
    'OPS-SUP06',
    ['ledger', 'clients', 'pricing'],
    ['debitsMinor', 'creditsMinor', 'receivableMinor', 'availableCreditMinor','totalInvoicedMinor','paidToDateMinor'],
    ['debitsMinor', 'creditsMinor', 'receivableMinor', 'availableCreditMinor','totalInvoicedMinor','paidToDateMinor']
  ),
  pieces(
    'communications',
    `SELECT coalesce(r.id,m.id) id,t.client_id,coalesce(r.address,t.remote_address) label,coalesce(last.event_type,'queued') status,${tenantDate('coalesce(m.sent_at,m.scheduled_at,t.latest_activity_at)')} event_date,NULL::text currency,NULL::numeric amount_minor,m.channel,m.subject,m.id "messageId",last.reason_code "failureReason",
 (SELECT count(*)::int FROM message_delivery_events WHERE tenant_id=m.tenant_id AND message_id=m.id AND (recipient_id IS NULL OR recipient_id=r.id) AND event_type='opened') "openCount",
 CASE WHEN m.channel='email' THEN (SELECT max(occurred_at) FROM message_delivery_events WHERE tenant_id=m.tenant_id AND message_id=m.id AND (recipient_id IS NULL OR recipient_id=r.id) AND event_type='opened') END "lastOpenedAt",m.sent_document_asset_id "attachmentId"
 FROM communication_messages m JOIN communication_threads t ON(t.tenant_id,t.id)=(m.tenant_id,m.thread_id) LEFT JOIN message_recipients r ON r.tenant_id=m.tenant_id AND r.message_id=m.id LEFT JOIN LATERAL(SELECT event_type,reason_code FROM message_delivery_events WHERE tenant_id=m.tenant_id AND message_id=m.id AND (recipient_id IS NULL OR recipient_id=r.id) ORDER BY occurred_at DESC,id DESC LIMIT 1)last ON true WHERE m.tenant_id=$1 AND m.direction='outbound' AND m.alert_member_id IS NULL`,
    'OPS-SUP07',
    ['comms'],
    ['channel', 'subject', 'messageId', 'failureReason', 'openCount', 'lastOpenedAt', 'attachmentId']
  ),
  {
    ...pieces(
      'team-productivity',
      `WITH time_and_assignments AS (
   SELECT schedule_item_id,member_id,0::numeric seconds FROM schedule_assignments WHERE tenant_id=$1
   UNION ALL
   SELECT schedule_item_id,member_id,extract(epoch FROM ended_at-started_at) FROM time_entries
     WHERE tenant_id=$1 AND schedule_item_id IS NOT NULL AND ended_at IS NOT NULL
 ), participants AS (
   SELECT schedule_item_id,member_id,sum(seconds) seconds FROM time_and_assignments GROUP BY schedule_item_id,member_id
 ), workers AS (
   SELECT v.id visit,v.job_id,s.local_day,p.member_id,coalesce(e.revenue_minor,0) value,p.seconds
   FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
   JOIN participants p ON p.schedule_item_id=s.id
   LEFT JOIN job_visit_earnings e ON(e.tenant_id,e.visit_id)=(v.tenant_id,v.id) WHERE v.tenant_id=$1),
 shares AS(SELECT *,sum(seconds) OVER(PARTITION BY visit) total,count(*) OVER(PARTITION BY visit) count FROM workers),
 weights AS(SELECT *,CASE WHEN total>0 THEN seconds/total ELSE 1::numeric/count END weight FROM shares),
 totals AS(SELECT *,sum(weight) OVER(PARTITION BY visit ORDER BY member_id) running FROM weights)
 SELECT w.member_id id,j.client_id,m.display_name label,'visits' status,w.local_day event_date,j.currency,(round(value*running)-round(value*(running-weight))) amount_minor,w.seconds::text seconds,1 visits FROM totals w JOIN members m ON m.tenant_id=$1 AND m.id=w.member_id JOIN jobs j ON j.tenant_id=$1 AND j.id=w.job_id
 UNION ALL SELECT e.member_id,j.client_id,m.display_name,CASE WHEN e.job_id IS NULL THEN 'general_time' ELSE 'manual_job_time' END,${tenantDate('e.started_at')},e.currency,0,extract(epoch FROM e.ended_at-e.started_at)::text,0
 FROM time_entries e JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.member_id)
 LEFT JOIN jobs j ON(j.tenant_id,j.id)=(e.tenant_id,e.job_id)
 WHERE e.tenant_id=$1 AND e.ended_at IS NOT NULL
 AND NOT EXISTS(SELECT FROM visits v WHERE v.tenant_id=e.tenant_id AND v.schedule_item_id=e.schedule_item_id)`,
      'OPS-SUP09',
      ['jobs', 'timesheets', 'pricing'],
      ['seconds', 'visits']
    ),
    aggregate: 'team',
    aggregateColumns: ['jobSeconds','generalSeconds','revenuePerJobHourMinor','revenuePerTotalHourMinor'],
    monetary: ['revenuePerJobHourMinor','revenuePerTotalHourMinor']
  },
  {
    ...pieces(
      'job-followups',
      `SELECT s.id,s.client_id,j.title label,CASE WHEN s.responded_at IS NULL THEN 'sent' ELSE 'responded' END status,${tenantDate('m.sent_at')} event_date,NULL::text currency,NULL::numeric amount_minor,s.job_id "jobId",s.score,s.responded_at "respondedAt" FROM satisfaction_surveys s JOIN jobs j ON(j.tenant_id,j.id)=(s.tenant_id,s.job_id) JOIN communication_messages m ON(m.tenant_id,m.id)=(s.tenant_id,s.message_id) WHERE s.tenant_id=$1`,
      'OPS105',
      ['jobs', 'comms'],
      ['jobId', 'score', 'respondedAt']
    )
  },
  pieces(
    'expenses',
    `SELECT e.id,j.client_id,e.title label,c.name status,e.expense_on event_date,e.currency,e.amount_minor,
      e.job_id "jobId",j.title "jobName",e.worker_id "workerId",m.display_name "workerName",
      c.code "categoryCode",account.code "accountingCode",e.supplier,e.reimbursable
     FROM expenses e JOIN expense_categories c ON(c.tenant_id,c.id)=(e.tenant_id,e.category_id)
     JOIN chart_accounts account ON(account.tenant_id,account.id)=(c.tenant_id,c.account_id)
     LEFT JOIN jobs j ON(j.tenant_id,j.id)=(e.tenant_id,e.job_id)
     LEFT JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.worker_id) WHERE e.tenant_id=$1`,
    'OPS100',
    ['expenses', 'ledger', 'jobs', 'clients'],
    ['jobId', 'jobName', 'workerId', 'workerName', 'categoryCode', 'accountingCode', 'supplier', 'reimbursable']
  ),
  pieces(
    'payment-transactions',
    `SELECT p.id,p.client_id,p.method label,'payment' status,${tenantDate('p.received_at')} event_date,p.currency,p.principal_minor amount_minor,p.tip_minor::text "tipMinor",p.fee_minor::text "feeMinor" FROM payments p WHERE p.tenant_id=$1
 UNION ALL SELECT r.id,p.client_id,p.method,'refund',j.effective_on,p.currency,-r.principal_minor,(-r.tip_minor)::text,(-r.fee_returned_minor)::text FROM refunds r JOIN payments p ON(p.tenant_id,p.id)=(r.tenant_id,r.payment_id) JOIN journal_entries j ON(j.tenant_id,j.id)=(r.tenant_id,r.entry_id) WHERE r.tenant_id=$1 AND r.state='settled'`,
    'OPS105',
    ['ledger', 'pricing'],
    ['tipMinor', 'feeMinor'],
    ['tipMinor', 'feeMinor']
  ),
  pieces(
    'payouts',
    `SELECT p.id,NULL::uuid client_id,p.provider_ref label,p.state status,p.arrival_on event_date,p.currency,p.net_minor amount_minor,p.speed,p.instant_fee_minor::text "instantFeeMinor",coalesce((SELECT jsonb_agg(jsonb_build_object('type',kind,'minor',amount_minor::text) ORDER BY id) FROM payout_components WHERE tenant_id=p.tenant_id AND payout_id=p.id),'[]') components FROM payouts p WHERE p.tenant_id=$1`,
    'OPS105',
    ['ledger', 'pricing'],
    ['speed', 'instantFeeMinor', 'components'],
    ['instantFeeMinor', 'components']
  ),
  pieces('commissions',
    `SELECT e.id,coalesce(j.client_id,i.client_id) client_id,m.display_name label,e.status,e.earned_on event_date,
     e.currency,e.commission_amount_minor amount_minor,e.rule_id "ruleId",e.member_id "memberId",e.job_id "jobId",e.invoice_id "invoiceId"
     FROM commission_entries e JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.member_id)
     LEFT JOIN jobs j ON(j.tenant_id,j.id)=(e.tenant_id,e.job_id)
     LEFT JOIN invoices i ON(i.tenant_id,i.id)=(e.tenant_id,e.invoice_id) WHERE e.tenant_id=$1`,
    'OPS105',['commissions','pricing'],['ruleId','memberId','jobId','invoiceId']),
  pieces('memberships',
    `SELECT m.id,m.client_id,o.name label,m.state status,m.starts_on event_date,o.currency,o.fee_minor amount_minor,
     m.offer_id "offerId",m.renews_on::text "renewsOn",m.auto_renew "autoRenew"
     FROM service_memberships m JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id) WHERE m.tenant_id=$1`,
    'OPS105',['clients','memberships','pricing'],['offerId','renewsOn','autoRenew']),
  pieces(
    'deletions',
    `SELECT d.id,NULL::uuid client_id,d.deleted_label label,a.object_type status,${tenantDate('a.happened_at')} event_date,NULL::text currency,NULL::numeric amount_minor,a.object_id "objectId",a.actor_id "actorId",a.event_type "eventType" FROM deletion_events d JOIN audit_events a ON(a.tenant_id,a.id)=(d.tenant_id,d.audit_id) WHERE d.tenant_id=$1`,
    'OPS105',
    ['audit_deletions'],
    ['objectId', 'actorId', 'eventType']
  )
);
