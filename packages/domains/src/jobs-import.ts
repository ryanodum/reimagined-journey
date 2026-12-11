import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { CrmError, crmPermission, requireClientScope, crmMutation } from './crm.ts';
import { lockBulkImport } from './crm-files.ts';
import {
  type CsvIssue,
  parseTable,
  csvField,
  countryCode,
  csvIssue,
  csvDate,
  currencyMinor,
  detectSource,
  errorReportCsv,
  mapHeaders
} from './crm-file-formats.ts';
import { date, invalid, jobTarget, optionalText, str, newJobTarget, permit, uuid, type JobContext } from './jobs-access.ts';
import { insertJob, type CreateInput } from './jobs.ts';
import { insertVisit, type PatternInput } from './jobs-schedules.ts';

const headers = [
  'title',
  'kind',
  'clientId',
  'propertyId',
  'clientName',
  'clientKind',
  'addressLine',
  'city',
  'region',
  'postalCode',
  'countryCode',
  'jobNumber',
  'jobType',
  'instructions',
  'startsOn',
  'endsOn',
  'frequency',
  'interval',
  'weekdays',
  'localTime',
  'durationMinutes',
  'scheduleThrough',
  'timezone',
  'status',
  'completedOn',
  'lineTotalMinor',
  'lineItems'
];
async function resolveCustomer(
  db: PoolClient,
  ctx: JobContext,
  row: Record<string, string>,
  accountCountry: string
) {
  const t = ctx.actor.tenantId;
  if (!row.clientId && !row.clientName) invalid('Enter clientId or clientName.');
  let client = row.clientId ? uuid(row.clientId) : null;
  if (!client) {
    const matches = await db.query(
      `SELECT id FROM clients WHERE tenant_id=$1 AND lower(display_name)=lower($2) AND merged_into IS NULL AND archived_at IS NULL ORDER BY id LIMIT 2`,
      [t, row.clientName]
    );
    if (matches.rows.length > 1) invalid('Multiple customers match this name. Supply clientId.');
    client = matches.rows[0]?.id;
    if (!client) {
      await crmPermission(db, ctx.actor, 'clients', 'create');
      const input = { requestId: randomUUID(), displayName: str(row.clientName), kind: row.clientKind || 'person' };
      if (!['company', 'person'].includes(input.kind)) invalid('Invalid client kind.');
      const created = await crmMutation(db, ctx.actor, 'client.created', input, 'client', null, async () =>
        (await db.query<{ id: string }>(
          "INSERT INTO clients(tenant_id,created_by,display_name,kind,lifecycle) VALUES($1,$2,$3,$4,'lead') RETURNING id",
          [t, ctx.actor.memberId, input.displayName, input.kind]
        )).rows[0]
      );
      client = created.id;
    }
  }
  await newJobTarget(db, ctx, client!);
  if (row.propertyId) return { clientId: client!, propertyId: uuid(row.propertyId) };
  if (!row.city && row.addressLine?.includes(',')) {
    const parts = row.addressLine.split(',').map((v) => v.trim());
    const regionZip = /^([a-z]{2})\s+([\w -]+)$/i.exec(parts.at(-1) || '');
    if (regionZip && parts.length >= 3) {
      parts.pop();
      row.region ||= regionZip[1];
      row.postalCode ||= regionZip[2];
      row.city = parts.pop()!;
      row.addressLine = parts.join(', ');
    }
  }
  if (!row.addressLine) invalid('Enter propertyId or a street and city.');
  const country = countryCode(row.countryCode || accountCountry);
  const existing = await db.query(
    `SELECT id FROM properties WHERE tenant_id=$1 AND client_id=$2 AND merged_into IS NULL AND lower(address_line)=lower($3)
    AND ($4='' OR lower(city)=lower($4)) AND country_code=$5 AND ($6='' OR lower(region)=lower($6)) AND ($7='' OR lower(postal_code)=lower($7)) ORDER BY id LIMIT 2`,
    [t, client, row.addressLine, row.city || '', country, row.region ?? '', row.postalCode ?? '']
  );
  if (existing.rows.length > 1) invalid('Multiple properties match this address. Supply propertyId.');
  if (!existing.rowCount && !row.city) invalid('Include a city to create a new service property.');
  if (existing.rowCount) return { clientId: client!, propertyId: existing.rows[0].id as string };
  const scope = await crmPermission(db, ctx.actor, 'properties', 'create');
  await requireClientScope(db, ctx.actor, scope, client!);
  if (!/^[A-Z]{2}$/.test(country)) invalid('Use a two-letter country code.');
  const input = {
    requestId: randomUUID(), clientId: client!, addressLine: str(row.addressLine, 500), city: str(row.city),
    region: optionalText(row.region, 255), postalCode: optionalText(row.postalCode, 64), countryCode: country
  };
  const property = await crmMutation(db, ctx.actor, 'property.created', input, 'client', client!, async () =>
    (await db.query<{ id: string }>(
      'INSERT INTO properties(tenant_id,client_id,address_line,city,region,postal_code,country_code) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [t, client, input.addressLine, input.city, input.region, input.postalCode, country]
    )).rows[0]
  );
  return { clientId: client!, propertyId: property.id };
}
export async function importJobsCsv(
  db: PoolClient,
  ctx: JobContext,
  input: { requestId: string; csv: string }
) {
  const t = ctx.actor.tenantId;
  permit(ctx, { tenantId: t, id: t }, 'OPS061');
  await lockBulkImport(db, t, 'jobs_import');
  return crmMutation(db, ctx.actor, 'jobs.imported', input, 'job_import', null, async () => {
    if (typeof input.csv !== 'string' || input.csv.includes('\0')) invalid('Expected UTF-8 CSV text.');
    const [head, ...rows] = parseTable(input.csv.replace(/^\uFEFF/, ''), ',');
    if (!head || !rows.length) invalid('Include a header and at least one job.');
    const native = detectSource(head, headers) === 'fieldwork';
    const columns = mapHeaders(head, headers, {
      title: ['description', 'job title'],
      clientName: ['customer name'],
      addressLine: ['property street', 'property street 1', 'address', 'street'],
      city: ['property city', 'service city'],
      region: ['property state', 'property province', 'state'],
      postalCode: ['property zip', 'zip'],
      countryCode: ['country', 'property country'],
      status: ['work status'],
      startsOn: ['start date', 'scheduled start'],
      completedOn: ['completed date', 'completed at', 'closed date'],
      total: ['total amount', 'line total'],
      lineItems: ['line item', 'item name']
    });
    if (
      new Set(columns.filter(Boolean)).size !== columns.filter(Boolean).length ||
      !columns.includes('title') ||
      (native && !columns.includes('kind'))
    )
      invalid('Use unique supported columns, including a job title.');
    const account = (
      await db.query(
        `SELECT currency,country,(statement_timestamp() AT TIME ZONE timezone)::date::text today,
      ((statement_timestamp() AT TIME ZONE timezone)::date-interval '10 years')::date::text earliest FROM tenants WHERE id=$1`,
        [t]
      )
    ).rows[0];
    const resolved = new Map<string, { clientId: string; propertyId: string }>();
    const errors: CsvIssue[] = [];
    for (const [i, values] of rows.entries()) {
      await db.query('SAVEPOINT job_import_row');
      try {
        if (values.length !== columns.length) invalid('Column count differs on row ' + (i + 2) + '.');
        const row = Object.fromEntries(columns.map((c, n) => [c, values[n].trim()]));
        const kind = (row.kind || (native ? '' : 'one_off')) as CreateInput['kind'];
        if (!['one_off', 'recurring', 'as_needed'].includes(kind))
          invalid('Unknown job kind on row ' + (i + 2) + '.');
        const status = (row.status || (row.completedOn ? 'completed' : 'active')).toLowerCase().trim();
        const closed = ['completed', 'closed', 'complete', 'finished'].includes(status);
        if (
          !closed &&
          ![
            'active',
            'open',
            'scheduled',
            'unscheduled',
            'in progress',
            'needs scheduling',
            'requires invoicing',
            'action required'
          ].includes(status)
        )
          invalid('Unknown job status: ' + row.status);
        const completed = closed
          ? csvField('completedOn', () => csvDate(row.completedOn || row.endsOn || row.startsOn || account.today))
          : null;
        if (completed && completed > account.today) invalid('Completion date is in the future.');
        const start = csvField('startsOn', () => date(csvDate(row.startsOn || completed || account.today)));
        if (completed && start > completed) invalid('Completion precedes the start date.');
        if (row.endsOn) row.endsOn = csvDate(row.endsOn);
        if (row.scheduleThrough) row.scheduleThrough = csvDate(row.scheduleThrough);
        const amount =
          row.lineTotalMinor ||
          (row.total
            ? currencyMinor(
                row.total,
                new Intl.NumberFormat('en', {
                  style: 'currency',
                  currency: account.currency
                }).resolvedOptions().maximumFractionDigits
              )
            : undefined);
        if (!closed && start < account.earliest)
          invalid('Job start is older than ten years on row ' + (i + 2) + '.');
        const identity = JSON.stringify(
          [
            'clientId',
            'propertyId',
            'clientName',
            'clientKind',
            'addressLine',
            'city',
            'region',
            'postalCode',
            'countryCode'
          ].map((key) => row[key] ?? '')
        );
        const customer = resolved.get(identity) ?? (await resolveCustomer(db, ctx, row, account.country));
        const minutes = Number(row.durationMinutes || 60);
        const pattern: PatternInput | undefined =
          kind === 'recurring' && !completed
            ? {
                startsOn: start,
                endsOn: row.endsOn || null,
                through: row.scheduleThrough || start,
                frequency: (row.frequency || 'WEEKLY').toUpperCase() as PatternInput['frequency'],
                interval: Number(row.interval || 1),
                weekdays: row.weekdays ? row.weekdays.split('|').map(Number) : [],
                durationMinutes: minutes,
                localTime: row.localTime || null,
                tzid: row.timezone || undefined
              }
            : undefined;
        const visit = {
          day: start,
          localTime: row.localTime || null,
          durationMinutes: minutes,
          tzid: row.timezone || undefined
        };
        const job = await insertJob(db, ctx, {
          ...customer,
          requestId: randomUUID(),
          title: row.title,
          kind,
          jobType: row.jobType,
          jobNumber: row.jobNumber || undefined,
          instructions: row.instructions,
          startsOn: start,
          endsOn: completed || row.endsOn || null,
          lines:
            amount || row.lineItems
              ? [{ description: row.lineItems || row.title, quantity: '1', unitPriceMinor: amount || '0' }]
              : undefined,
          pattern,
          visits: kind === 'one_off' && (row.startsOn || completed) ? [visit] : undefined
        });
        if (completed) {
          // The export attests to this visit only. A closed contract must not generate future visits.
          if (kind !== 'one_off') {
            permit(ctx, await jobTarget(db, t, job.id), 'OPS055');
            await insertVisit(db, t, job.id, visit);
          }
          await db.query(
            `WITH finished AS (
          UPDATE visits v SET completed_at=$3::date::timestamp AT TIME ZONE t.timezone,completed_by=$4
          FROM tenants t WHERE v.tenant_id=$1 AND t.id=$1 AND v.job_id=$2 RETURNING v.id,v.schedule_item_id,v.completed_at
        ), items AS (UPDATE schedule_items s SET state='completed',version=version+1 FROM finished f WHERE s.tenant_id=$1 AND s.id=f.schedule_item_id)
        INSERT INTO job_visit_earnings(tenant_id,visit_id,job_id,completed_at,currency,revenue_minor,line_cost_minor)
        SELECT $1,id,$2,completed_at,$5,$6,0 FROM finished`,
            [t, job.id, completed, ctx.actor.memberId, account.currency, amount || '0']
          );
          await db.query(`UPDATE jobs SET status='closed', version=version+1,
            closed_at=coalesce(($3::date + time '12:00') AT TIME ZONE t.timezone, now())
            FROM tenants t WHERE jobs.tenant_id=$1 AND jobs.id=$2 AND t.id=jobs.tenant_id`,
            [t, job.id, row.completedOn ? completed : null]);
        } else if (status === 'action required' || status === 'requires invoicing') {
          await db.query('UPDATE jobs SET status=$3,version=version+1 WHERE tenant_id=$1 AND id=$2', [
            t,
            job.id,
            status.replace(' ', '_')
          ]);
        }
        resolved.set(identity, customer);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code && !['INVALID_INPUT', 'NOT_FOUND', 'CONFLICT', '23503', '23505', '23514', '22003', '23P01'].includes(code)) throw error;
        await db.query('ROLLBACK TO SAVEPOINT job_import_row');
        const message = code === '23505' ? 'Job number already exists.' :
          code?.startsWith('2') ? 'A job value or related record is invalid.' : error;
        errors.push(csvIssue(i + 2, values, message));
      }
      await db.query('RELEASE SAVEPOINT job_import_row');
    }
    if (errors.length) throw Object.assign(new CrmError('INVALID_INPUT', 'Row ' + errors[0].rowNumber + ': ' + errors[0].error), {
      errors, errorReportCsv: errorReportCsv(errors)
    });
    const id = randomUUID();
    await db.query(
      "INSERT INTO job_imports(tenant_id,id,admin_id,file_digest,count_jobs,status,committed_at) VALUES($1,$2,$3,$4,$5,'committed',now())",
      [t, id, ctx.actor.memberId, createHash('sha256').update(input.csv).digest(), rows.length]
    );
    return { id, count: rows.length };
  });
}
