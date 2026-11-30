import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { createClient, createProperty, crmMutation } from './crm.ts';
import { parseTable } from './crm-file-formats.ts';
import { date, invalid, newJobTarget, permit, uuid, type JobContext } from './jobs-access.ts';
import { insertJob, type CreateInput } from './jobs.ts';
import type { PatternInput } from './jobs-schedules.ts';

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
];
async function resolveCustomer(
  db: PoolClient,
  ctx: JobContext,
  row: Record<string, string>,
  accountCountry: string,
) {
  const t = ctx.actor.tenantId;
  if (!row.clientId && !row.clientName) invalid('Enter clientId or clientName.');
  let client = row.clientId ? uuid(row.clientId) : null;
  if (!client) {
    const matches = await db.query(
      `SELECT id FROM clients WHERE tenant_id=$1 AND lower(display_name)=lower($2) AND merged_into IS NULL AND archived_at IS NULL ORDER BY id LIMIT 2`,
      [t, row.clientName],
    );
    if (matches.rows.length > 1) invalid('Multiple customers match this name. Supply clientId.');
    client =
      matches.rows[0]?.id ??
      (
        await createClient(db, ctx.actor, {
          requestId: randomUUID(),
          displayName: row.clientName,
          kind: (row.clientKind || 'person') as 'person' | 'company',
        })
      ).id;
  }
  await newJobTarget(db, ctx, client!);
  if (row.propertyId) return { clientId: client!, propertyId: uuid(row.propertyId) };
  if (!row.addressLine || !row.city) invalid('Enter propertyId or a street and city.');
  const country = (row.countryCode || accountCountry).toUpperCase();
  const existing = await db.query(
    `SELECT id FROM properties WHERE tenant_id=$1 AND client_id=$2 AND merged_into IS NULL AND lower(address_line)=lower($3)
    AND lower(city)=lower($4) AND country_code=$5 AND ($6='' OR lower(region)=lower($6)) AND ($7='' OR lower(postal_code)=lower($7)) ORDER BY id LIMIT 2`,
    [t, client, row.addressLine, row.city, country, row.region ?? '', row.postalCode ?? ''],
  );
  if (existing.rows.length > 1) invalid('Multiple properties match this address. Supply propertyId.');
  const propertyId =
    existing.rows[0]?.id ??
    (
      await createProperty(db, ctx.actor, {
        requestId: randomUUID(),
        clientId: client!,
        addressLine: row.addressLine,
        city: row.city,
        region: row.region,
        postalCode: row.postalCode,
        countryCode: country,
      })
    ).id;
  return { clientId: client!, propertyId };
}
export async function importJobsCsv(
  db: PoolClient,
  ctx: JobContext,
  input: { requestId: string; csv: string },
) {
  const t = ctx.actor.tenantId;
  permit(ctx, { tenantId: t, id: t }, 'OPS061');
  return crmMutation(db, ctx.actor, 'jobs.imported', input, 'job_import', null, async () => {
    if (typeof input.csv !== 'string' || input.csv.includes('\0')) invalid('Expected UTF-8 CSV text.');
    const [columns, ...rows] = parseTable(input.csv.replace(/^\uFEFF/, ''), ',');
    if (
      !columns ||
      columns.some((c) => !headers.includes(c)) ||
      new Set(columns).size !== columns.length ||
      !columns.includes('title') ||
      !columns.includes('kind')
    )
      invalid('Use unique supported columns, including title and kind.');
    if (rows.length < 1 || rows.length > 1000) invalid('Import between one and 1,000 jobs at a time.');
    const account = (
      await db.query(
        `SELECT country,(statement_timestamp() AT TIME ZONE timezone)::date::text today,
      ((statement_timestamp() AT TIME ZONE timezone)::date-interval '10 years')::date::text earliest FROM tenants WHERE id=$1`,
        [t],
      )
    ).rows[0];
    const resolved = new Map<string, { clientId: string; propertyId: string }>();
    for (const [i, values] of rows.entries()) {
      if (values.length !== columns.length) invalid('Column count differs on row ' + (i + 2) + '.');
      const row = Object.fromEntries(columns.map((c, n) => [c, values[n].trim()]));
      const kind = row.kind as CreateInput['kind'];
      if (!['one_off', 'recurring', 'as_needed'].includes(kind))
        invalid('Unknown job kind on row ' + (i + 2) + '.');
      const start = date(row.startsOn || account.today);
      if (start < account.earliest) invalid('Job start is older than ten years on row ' + (i + 2) + '.');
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
          'countryCode',
        ].map((key) => row[key] ?? ''),
      );
      const customer = resolved.get(identity) ?? (await resolveCustomer(db, ctx, row, account.country));
      resolved.set(identity, customer);
      const minutes = Number(row.durationMinutes || 60);
      const pattern: PatternInput | undefined =
        kind === 'recurring'
          ? {
              startsOn: start,
              endsOn: row.endsOn || null,
              through: row.scheduleThrough || start,
              frequency: (row.frequency || 'WEEKLY').toUpperCase() as PatternInput['frequency'],
              interval: Number(row.interval || 1),
              weekdays: row.weekdays ? row.weekdays.split('|').map(Number) : [],
              durationMinutes: minutes,
              localTime: row.localTime || null,
              tzid: row.timezone || undefined,
            }
          : undefined;
      await insertJob(db, ctx, {
        ...customer,
        requestId: randomUUID(),
        title: row.title,
        kind,
        jobType: row.jobType,
        jobNumber: row.jobNumber || undefined,
        instructions: row.instructions,
        startsOn: start,
        endsOn: row.endsOn || null,
        pattern,
        visits:
          kind === 'one_off' && row.startsOn
            ? [
                {
                  day: start,
                  localTime: row.localTime || null,
                  durationMinutes: minutes,
                  tzid: row.timezone || undefined,
                },
              ]
            : undefined,
      });
    }
    const id = randomUUID();
    await db.query(
      "INSERT INTO job_imports(tenant_id,id,admin_id,file_digest,count_jobs,status,committed_at) VALUES($1,$2,$3,$4,$5,'committed',now())",
      [t, id, ctx.actor.memberId, createHash('sha256').update(input.csv).digest(), rows.length],
    );
    return { id, count: rows.length };
  });
}
