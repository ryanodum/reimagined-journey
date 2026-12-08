import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from './member-policy.ts';
import { providerSession, sessionTransaction } from './provider-session.ts';
import { readStoredObject } from './media-storage.ts';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, authorizeNamed } from '../../policy/src/index.ts';
import { grantedScope } from '../../policy/src/facts.ts';
import type { CentralContext } from './central.ts';
import { id, WorkError } from './workforce-access.ts';
import { clientExportParts, requireCrmTransferAdmin } from './crm-files.ts';
import { financePdf } from './financial-exports.ts';
import { renderFinancialInvoicePdf } from './financial-batches.ts';
import { draftSnapshot } from './quotes-read.ts';
import { renderSignedQuotePdf } from './quote-pdf.ts';
import { priceQuote } from './quote-pricing.ts';
import { PortableZip } from './portable-zip.ts';

import { safeCsv } from './crm-file-formats.ts';

export function csv(headers: string[], rows: Record<string, unknown>[]) {
  const cell = (v: unknown) => {
    const value = String(v ?? '');
    // PostgreSQL returns bigint and numeric as decimal strings.
    return /^-\d+(?:\.\d+)?$/.test(value) ? '"' + value + '"' : safeCsv(value);
  };
  return Buffer.from(
    [headers.map(cell).join(','), ...rows.map((r) => headers.map((h) => cell(r[h])).join(','))].join('\r\n') +
      '\r\n',
  );
}
const deny = () => {
  throw new WorkError(
    'FORBIDDEN',
    'An administrator with full export, reporting, pricing and work-record access is required.',
  );
};
export function canExportWorkspace(db: PoolClient, p: CentralContext['policy'], key: string) {
  if (!['owner', 'admin'].includes(p.principal.role ?? '')) return false;
  const policy = { ...p, transaction: db },
    target = { tenantId: p.account.id, id: key, collection: true, ownerId: p.principal.memberId! };
  const sources = ['clients', 'jobs', 'schedule', 'quotes', 'invoices', 'ledger', 'pricing','equipment','memberships','inventory','commissions','voip'];
  const requiredChecks = sources.map(() => ({ kind: 'export' as const, featureId: 'OPS001', targetId: key }));
  const nestedChecks = sources.map((source) => ({
    kind: 'export' as const,
    decision: authorizeNamed(policy, 'reportSource.' + source, {
      featureId: 'OPS001',
      operation: 'read',
      surface: 'api',
      target,
    }),
  }));
  if (
    nestedChecks.some((n) => !n.decision.allowed || n.decision.scope !== 'all') ||
    grantedScope(policy.grants, 'reports', 'read') !== 'all'
  )
    return false;
  const evidence = {
    ...policy.evidence,
    transition: { current: '1', expected: '1', permitted: true },
    requiredChecks,
    nestedChecks,
    exportTicket: {
      requesterId: p.principal.memberId!,
      targetId: key,
      expiresAt: new Date(Date.parse(p.asOf) + 60000).toISOString(),
    },
  };
  return authorize(
    { ...policy, evidence },
    { featureId: 'GAP-007', operation: 'write', surface: 'api', target: { ...target, collection: false } },
  ).allowed;
}
async function cipherKey(db: PoolClient, t: string, key: string) {
  const v = process.env.FSM_EXPORT_ENCRYPTION_KEY;
  if (v) {
    const bytes = Buffer.from(v, 'base64');
    if (bytes.length === 32) return bytes;
    throw new Error('Configure a 256-bit export encryption key.');
  }
  if (process.env.NODE_ENV === 'production') throw new Error('Configure the export encryption key.');
  return Buffer.from(
    (await db.query('SELECT fsm.terminal_sim_mac($1) k', ['portability/' + t + '/' + key])).rows[0].k,
    'hex',
  );
}
const extracts: Record<string, { fields: string[]; query: string }> = {
  property_equipment: {
    fields: ['id', 'property_id', 'catalog_item_id', 'equipment_type', 'manufacturer', 'model', 'serial_number', 'installed_on', 'warranty_expires_on', 'retired_on', 'notes'],
    query: 'SELECT id,property_id,catalog_item_id,equipment_type,manufacturer,model,serial_number,installed_on,warranty_expires_on,retired_on,notes FROM property_equipment',
  },
  service_memberships: {
    fields: ['id', 'client_id', 'offer_id', 'starts_on', 'renews_on', 'auto_renew', 'state'],
    query: 'SELECT id,client_id,offer_id,starts_on,renews_on,auto_renew,state FROM service_memberships',
  },
  inventory_stock_levels: {
    fields: ['id', 'location_id', 'catalog_item_id', 'quantity_on_hand', 'quantity_allocated', 'reorder_point', 'reorder_quantity', 'updated_at'],
    query: 'SELECT id,location_id,catalog_item_id,quantity_on_hand,quantity_allocated,reorder_point,reorder_quantity,updated_at FROM inventory_stock_levels',
  },
  commission_entries: {
    fields: ['id', 'rule_id', 'member_id', 'job_id', 'invoice_id', 'payment_id', 'currency', 'basis_amount_minor', 'commission_amount_minor', 'earned_on', 'status', 'pay_period_id'],
    query: 'SELECT id,rule_id,member_id,job_id,invoice_id,payment_id,currency,basis_amount_minor,commission_amount_minor,earned_on,status,pay_period_id FROM commission_entries',
  },
  voip_calls: {
    fields: ['id', 'phone_number_id', 'ring_group_id', 'call_tracking_source_id', 'provider_call_sid', 'direction', 'from_e164', 'to_e164', 'state', 'answered_by_member_id', 'initiated_by_member_id', 'client_id', 'contact_id', 'request_id', 'duration_seconds', 'started_at', 'answered_at', 'ended_at'],
    query: 'SELECT id,phone_number_id,ring_group_id,call_tracking_source_id,provider_call_sid,direction,from_e164,to_e164,state,answered_by_member_id,initiated_by_member_id,client_id,contact_id,request_id,duration_seconds,started_at,answered_at,ended_at FROM voip_calls',
  },
  quotes: {
    fields: ['id', 'client_id', 'property_id', 'number', 'status', 'currency'],
    query: 'SELECT id,client_id,property_id,quote_number AS number,status,currency FROM quotes',
  },
  properties: {
    fields: ['id', 'client_id', 'address_line', 'city', 'region', 'country_code', 'postal_code'],
    query: 'SELECT id,client_id,address_line,city,region,country_code,postal_code FROM properties',
  },
  jobs: {
    fields: ['id', 'client_id', 'property_id', 'number', 'title', 'kind', 'status', 'currency', 'created_at'],
    query:
      'SELECT id,client_id,property_id,job_number AS number,title,kind,status,currency,created_at::text FROM jobs',
  },
  job_lines: {
    fields: ['id', 'job_id', 'description', 'quantity', 'unit_price_minor'],
    query: 'SELECT id,job_id,description,quantity,unit_price_minor FROM job_lines',
  },
  visits: {
    fields: ['id', 'job_id', 'schedule_item_id', 'completed_at'],
    query: 'SELECT id,job_id,schedule_item_id,completed_at::text FROM visits',
  },
  invoices: {
    fields: [
      'id',
      'client_id',
      'property_id',
      'number',
      'state',
      'currency',
      'issued_on',
      'due_on',
      'subtotal_minor',
      'discount_minor',
      'tax_minor',
      'total_minor',
    ],
    query:
      'SELECT id,client_id,property_id,number,state,currency,issued_on::text,due_on::text,subtotal_minor,discount_minor,tax_minor,total_minor FROM invoices',
  },
  invoice_lines: {
    fields: [
      'id',
      'invoice_id',
      'job_id',
      'sequence',
      'description',
      'quantity',
      'unit_price_minor',
      'net_minor',
      'taxable',
    ],
    query:
      'SELECT id,invoice_id,job_id,sequence,description,quantity,unit_price_minor,net_minor,taxable FROM invoice_lines',
  },
  invoice_sources: {
    fields: ['id', 'invoice_id', 'job_id', 'visit_id'],
    query: 'SELECT id,invoice_id,job_id,visit_id FROM invoice_sources',
  },
  payments: {
    fields: ['id', 'client_id', 'currency', 'principal_minor', 'tip_minor', 'received_at'],
    query: 'SELECT id,client_id,currency,principal_minor,tip_minor,received_at::text FROM payments',
  },
  allocations: {
    fields: ['id', 'payment_id', 'invoice_id', 'amount_minor', 'currency'],
    query: 'SELECT id,payment_id,invoice_id,amount_minor,currency FROM payment_allocations',
  },
  catalog: {
    fields: ['id', 'kind', 'sku', 'name', 'description', 'currency', 'unit_price_minor'],
    query: 'SELECT id,kind,sku,name,description,currency,unit_price_minor FROM catalog_items',
  },
};
export async function requestDataExport(db: PoolClient, c: CentralContext, input: { commandId: string }) {
  const t = c.actor.tenantId,
    key = id(input.commandId);
  if (!canExportWorkspace(db, c.policy, key)) deny();
  const {currency}=await requireCrmTransferAdmin(db,c.actor,'export');
  return providerSession(db,t,'export/'+t+'/'+key,async db => {
    const prior = (
      await db.query(
        "SELECT id,encode(digest,'hex') digest FROM data_exports WHERE tenant_id=$1 AND id=$2 AND requester_id=$3 AND state='ready' AND expires_at>now()",
        [t, key, c.actor.memberId],
      )
    ).rows[0];
    if (prior) return { ...prior, filename: 'fieldwork-export.zip' };
    const encryption = await cipherKey(db, t, key),
      digest = createHash('sha256');
    let part = 0;
    await db.query('DROP TABLE IF EXISTS pg_temp.archive_parts');
    await db.query('CREATE TEMP TABLE archive_parts(part integer PRIMARY KEY, bytes bytea NOT NULL)');
    await sessionTransaction(db,async () => {
      const zip = new PortableZip(async (bytes) => {
        digest.update(bytes);
        for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
          const nonce = randomBytes(12),
            cipher = createCipheriv('aes-256-gcm', encryption, nonce);
          cipher.setAAD(Buffer.from(t + '/' + key + '/' + part));
          const encrypted = Buffer.concat([
            cipher.update(bytes.subarray(offset, offset + 1024 * 1024)),
            cipher.final(),
          ]);
          await db.query('INSERT INTO pg_temp.archive_parts(part,bytes) VALUES($1,$2)', [
            part++,
            Buffer.concat([nonce, cipher.getAuthTag(), encrypted]),
          ]);
        }
      });
      const entries: { path: string; bytes: number; sha256: string }[] = [];
      async function put(path: string, bytes: Buffer) {
        entries.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
        await zip.entry(path, bytes);
      }
      for (const format of ['csv', 'vcard'] as const) {
        for await (const file of clientExportParts(db,t,format,currency)) await put('customers/'+file.name,file.content);
      }
      for (const [name, extract] of Object.entries(extracts)) {
        const rows = (await db.query(extract.query + ' WHERE tenant_id=$1 ORDER BY id', [t])).rows;
        await put('reports/' + name + '.csv', csv(extract.fields, rows));
        if (name === 'quotes')
          for (const r of rows) {
            const signed = (
              await db.query<{ signed_pdf: Buffer }>(
                'SELECT signed_pdf FROM quote_acceptances WHERE tenant_id=$1 AND quote_id=$2 ORDER BY accepted_at DESC LIMIT 1',
                [t, r.id],
              )
            ).rows[0];
            if (signed) {
              await put('quotes/' + r.id + '.pdf', signed.signed_pdf);
              continue;
            }
            const snapshot = await draftSnapshot(db, t, r.id),
              priced = priceQuote(
                snapshot.lines.map((l) => ({ ...l, isOptional: l.optional, isSelected: l.selected })),
                snapshot,
              );
            await put(
              'quotes/' + r.id + '.pdf',
              await renderSignedQuotePdf(db, t, snapshot, {
                lineIds: priced.lines.filter((l) => l.selected).map((l) => l.id),
                totalMinor: priced.totalMinor,
                depositMinor: priced.depositMinor,
              }),
            );
          }
        if (name === 'invoices')
          for (const r of rows)
            await put('invoices/' + r.id + '.pdf', await renderFinancialInvoicePdf(db, t, r.id));
        if (name === 'jobs')
          for (const r of rows)
            await put(
              'jobs/' + r.id + '.pdf',
              await financePdf('Job ' + r.number, (doc) => {
                doc.fontSize(18).text(r.title);
                doc
                  .fontSize(11)
                  .text('Status ' + r.status)
                  .text('Customer ' + r.client_id)
                  .text('Property ' + r.property_id);
              }),
            );
      }
      const attachments = (
        await db.query(
          `SELECT im.id,im.invoice_id,m.id asset_id,m.display_name,m.mime_type,m.byte_length,m.sha256,m.scan_state,m.storage_offloaded,m.storage_driver,m.storage_key FROM invoice_media im JOIN media_assets m ON(m.tenant_id,m.id)=(im.tenant_id,im.asset_id) WHERE im.tenant_id=$1 ORDER BY im.invoice_id,im.display_order`,
          [t],
        )
      ).rows;
      const done = new Set<string>();
      for (const a of attachments) {
        if (a.scan_state !== 'ready')
          throw new WorkError('CONFLICT', 'Attachment security review is incomplete for ' + a.asset_id + '.');
        a.path =
          'attachments/' +
          a.asset_id +
          '/' +
          a.display_name.replaceAll(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^\.+/, '_');
        if (done.has(a.path)) continue;
        const parts = a.storage_offloaded ? [{content:await readStoredObject(t,a)}] : (
          await db.query(
            'SELECT content FROM field_asset_chunks WHERE tenant_id=$1 AND asset_id=$2 ORDER BY position',
            [t, a.asset_id],
          )
        ).rows;
        const fallback = parts.length
          ? parts
          : (
              await db.query(
                'SELECT content FROM quote_asset_parts WHERE tenant_id=$1 AND asset_id=$2 ORDER BY part',
                [t, a.asset_id],
              )
            ).rows;
        const bytes = Buffer.concat(fallback.map((p) => p.content));
        if (
          BigInt(bytes.length) !== BigInt(a.byte_length) ||
          !createHash('sha256').update(bytes).digest().equals(a.sha256)
        )
          throw new WorkError('CONFLICT', 'Attachment bytes are unavailable for ' + a.asset_id + '.');
        await put(a.path, bytes);
        done.add(a.path);
      }
      await put(
        'reports/invoice_attachments.csv',
        csv(['id', 'invoice_id', 'asset_id', 'mime_type', 'path'], attachments),
      );
      await zip.entry(
        'manifest.json',
        Buffer.from(JSON.stringify({ schemaVersion: 1, tenantId: t, files: entries }, null, 2)),
      );
      await zip.finish();
    },true);
    const checksum = digest.digest();
    return sessionTransaction(db,async () => {
      await requireCrmTransferAdmin(db,c.actor,'export');
      const live=(await db.query<LiveRow>(`SELECT statement_timestamp() AS "asOf",s.expires_at AS "expiresAt",${memberPolicyColumns}
        FROM tenants t JOIN members m ON m.tenant_id=t.id JOIN access_sessions s ON(s.tenant_id,s.member_id)=(t.id,m.id)
        WHERE t.id=$1 AND m.id=$2 AND s.id=$3 AND m.state='active' AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`,
        [t,c.actor.memberId,c.actor.sessionId])).rows[0];
      if (!live || !canExportWorkspace(db,policyFromMemberRow(live,t,c.actor.memberId,c.policy.transport,true),key)) deny();
      await db.query(
        "INSERT INTO data_exports(tenant_id,id,requester_id,resource_kind,fields,filters,format,state,expires_at) VALUES($1,$2,$3,'workspace',$4,'{}','zip','running',now()+interval '7 days')",
        [t, key, c.actor.memberId, Object.keys(extracts)],
      );
      await db.query('INSERT INTO portability_files(tenant_id,export_id,part,bytes) SELECT $1,$2,part,bytes FROM pg_temp.archive_parts',[t,key]);
      await db.query(
        "UPDATE data_exports SET digest=$3,encrypted_blob_key=$2::text,state='ready' WHERE tenant_id=$1 AND id=$2::uuid",
        [t, key, checksum],
      );
      return { id: key, digest: checksum.toString('hex'), filename: 'fieldwork-export.zip' };
    });
  });
}
export async function readExportPart(db: PoolClient, c: CentralContext, key: string, part: number) {
  key = id(key);
  if (!canExportWorkspace(db, c.policy, key)) deny();
  const record = (
    await db.query(
      "SELECT FROM data_exports WHERE tenant_id=$1 AND id=$2 AND requester_id=$3 AND state='ready' AND expires_at>now()",
      [c.actor.tenantId, key, c.actor.memberId],
    )
  ).rowCount;
  if (!record) throw new WorkError('NOT_FOUND', 'Export unavailable.');
  const blob = (
    await db.query<{ bytes: Buffer }>(
      'SELECT bytes FROM portability_files WHERE tenant_id=$1 AND export_id=$2 AND part=$3',
      [c.actor.tenantId, key, part],
    )
  ).rows[0]?.bytes;
  if (!blob) return null;
  const dec = createDecipheriv(
    'aes-256-gcm',
    await cipherKey(db, c.actor.tenantId, key),
    blob.subarray(0, 12),
  );
  dec.setAuthTag(blob.subarray(12, 28));
  dec.setAAD(Buffer.from(c.actor.tenantId + '/' + key + '/' + part));
  return Buffer.concat([dec.update(blob.subarray(28)), dec.final()]);
}
