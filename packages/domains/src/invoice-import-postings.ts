import { recordInvoicePayment } from './financial-payments.ts';
import { csvIssue } from './crm-file-formats.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { invoiceRowError, paymentContradiction, type ImportGroup } from './invoice-imports.ts';
import { invoiceSalePostings, priceInvoiceSnapshot, type IssueInput } from './financial-invoices.ts';
import { conflict, fingerprint, invoiceControlAccounts, type Posting } from './financial-ledger.ts';

type TaxSnapshot = NonNullable<IssueInput['taxSnapshot']>;

async function requireOpenPeriods(db: PoolClient, tenant: string, dates: string[], groups?: ImportGroup[]) {
  const result = await db.query<{ date: string }>(
    `SELECT d::text AS date FROM unnest($2::date[]) d WHERE EXISTS (
      SELECT FROM book_periods p WHERE p.tenant_id=$1 AND p.state='closed' AND d BETWEEN p.starts_on AND p.ends_on)`,
    [tenant, [...new Set(dates)]]
  );
  if (!result.rowCount) return;
  const message = 'The invoice journal falls in a closed accounting period.';
  if (!groups) return conflict(message);
  const closed = new Set(result.rows.map((r) => r.date));
  throw invoiceRowError(
    groups.flatMap(({ header, sourceRows }) => {
      const field = closed.has(header.issuedOn) ? 'issuedOn' : closed.has(header.paidOn) ? 'paidOn' : null;
      return field ? sourceRows.map((row) => csvIssue(row.number, row.values, message, field)) : [];
    }),
    'CONFLICT'
  );
}

async function resolveHeaders(db: PoolClient, tenant: string, groups: ImportGroup[]) {
  const headers = groups.map(({ header: h }) => ({
    number: h.invoiceNumber,
    client: h.clientId || null,
    name: h.clientName,
    email: h.clientEmail,
    property: h.propertyId || null,
    issued: h.issuedOn,
  }));
  // Resolve each distinct customer selector and each property/date tax snapshot only once.
  const { rows } = await db.query<{
    number: string;
    client: string | null;
    matches: number;
    valid: boolean;
    tax: TaxSnapshot;
  }>(
    `
    WITH headers AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($2) h(number text,client uuid,name text,email text,property uuid,issued date)),
    selectors AS MATERIALIZED (SELECT DISTINCT client,name,email FROM headers),
    customers AS MATERIALIZED (
      SELECT s.*,m.id,m.matches FROM selectors s CROSS JOIN LATERAL (
        SELECT (array_agg(id))[1] AS id,count(*)::integer AS matches FROM (
          SELECT c.id FROM (
            SELECT c.id,c.display_name FROM clients c WHERE s.client IS NOT NULL AND c.tenant_id=$1 AND c.id=s.client
              AND c.merged_into IS NULL AND c.archived_at IS NULL
            UNION ALL
            SELECT c.id,c.display_name FROM clients c WHERE s.client IS NULL AND s.name<>'' AND c.tenant_id=$1
              AND lower(c.display_name)=lower(s.name) AND c.merged_into IS NULL AND c.archived_at IS NULL
            UNION ALL
            SELECT c.id,c.display_name FROM clients c WHERE s.client IS NULL AND s.name='' AND s.email<>'' AND c.tenant_id=$1
              AND c.merged_into IS NULL AND c.archived_at IS NULL AND c.id IN (
                SELECT k.client_id FROM contact_methods m JOIN contacts k ON (k.tenant_id,k.id)=(m.tenant_id,m.contact_id)
                WHERE m.tenant_id=$1 AND m.kind='email' AND lower(m.normalized_value)=s.email)
          ) c WHERE (s.name='' OR lower(c.display_name)=lower(s.name)) AND
          (s.email='' OR (s.client IS NULL AND s.name='') OR EXISTS (SELECT FROM contacts k
            JOIN contact_methods m ON (m.tenant_id,m.contact_id)=(k.tenant_id,k.id)
            WHERE k.tenant_id=$1 AND k.client_id=c.id AND m.kind='email' AND lower(m.normalized_value)=s.email)) LIMIT 2
        ) found
      ) m
    ), tax_keys AS MATERIALIZED (SELECT DISTINCT property,issued FROM headers), taxes AS MATERIALIZED (
      SELECT k.property,k.issued,jsonb_build_object('id',tp.id,'discount_order',coalesce(tp.discount_order,'proportional'),'rates',
        coalesce((SELECT jsonb_agg(jsonb_build_object('id',r.id,'name',r.name,'rate',r.rate::text) ORDER BY r.id)
        FROM tax_components tc JOIN tax_rates r ON(r.tenant_id,r.id)=(tc.tenant_id,tc.tax_rate_id)
        WHERE tc.tenant_id=$1 AND tc.tax_profile_id=tp.id AND r.effective_on<=k.issued
        AND (r.retired_on IS NULL OR r.retired_on>k.issued)),'[]'::jsonb)) snapshot
      FROM tax_keys k LEFT JOIN property_tax_settings ps ON ps.tenant_id=$1 AND ps.property_id=k.property
      LEFT JOIN tax_profiles tp ON tp.tenant_id=$1 AND tp.retired_at IS NULL AND tp.id=coalesce(ps.tax_profile_id,
        (SELECT id FROM tax_profiles WHERE tenant_id=$1 AND is_default AND retired_at IS NULL))
    ) SELECT h.number,c.id AS client,c.matches,(h.property IS NULL OR p.id IS NOT NULL) valid,t.snapshot AS tax
      FROM headers h JOIN customers c ON coalesce(c.client::text,'')=coalesce(h.client::text,'') AND c.name=h.name AND c.email=h.email
      JOIN taxes t ON coalesce(t.property::text,'')=coalesce(h.property::text,'') AND t.issued=h.issued
      LEFT JOIN properties p ON p.tenant_id=$1 AND p.id=h.property AND p.client_id=c.id AND p.merged_into IS NULL`,
    [tenant, JSON.stringify(headers)],
  );
  return new Map(rows.map((row) => [row.number, row]));
}

export async function issueImportedGroups(
  db: PoolClient,
  tenant: string,
  member: string,
  batch: string,
  groups: ImportGroup[],
  today: string
) {
  await requireOpenPeriods(
    db,
    tenant,
    groups.flatMap(({ header }) => [header.issuedOn, ...(header.paidOn ? [header.paidOn] : [])]),
    groups
  );
  const resolved = await resolveHeaders(db, tenant, groups);
  const docs = [],
    lines = [],
    discounts = [],
    taxes = [],
    postings = [];
  const settlements: { invoiceId: string; amountMinor: string; receivedOn: string; reference: string }[] = [];
  const roles = new Set<Posting['account']>();
  for (const { header: h, lines: sourceLines, sourceRows } of groups) {
    const fail = (message: string, field: string): never => {
      throw invoiceRowError(sourceRows.map((r) => csvIssue(r.number, r.values, message, field)));
    };
    const match = resolved.get(h.invoiceNumber);
    if (!match?.client || match.matches !== 1)
      return fail('Invoice ' + h.invoiceNumber + ' must identify exactly one active customer.', 'clientName');
    if (!match.valid)
      return fail('Property and customer differ on invoice ' + h.invoiceNumber + '.', 'propertyId');
    const input: IssueInput = {
      tenantId: tenant,
      clientId: match.client,
      propertyId: h.propertyId || null,
      memberId: member,
      importId: batch,
      importNumber: h.invoiceNumber,
      publish: false,
      sourceKey: 'import/' + batch + '/' + h.invoiceNumber,
      issuedOn: h.issuedOn,
      dueOn: h.dueOn,
      currency: h.currency,
      lines: sourceLines
    };
    let priced: ReturnType<typeof priceInvoiceSnapshot>;
    try {
      priced = priceInvoiceSnapshot(input, match.tax);
    } catch (e) {
      return fail((e as Error).message, 'lineTotal');
    }
    if (h.totalMinor != null && BigInt(h.totalMinor) !== priced.total)
      return fail('Invoice total differs from the sum of its priced lines.', 'total');
    const contradiction = paymentContradiction(h, priced.total.toString());
    if (contradiction) return fail(contradiction, 'status');
    const balance = h.balanceMinor != null ? BigInt(h.balanceMinor) : undefined;
    const paid =
      h.paidMinor != null
        ? BigInt(h.paidMinor)
        : balance != null
          ? priced.total - balance
          : h.status === 'paid' || h.paidOn
            ? priced.total
            : 0n;
    if (h.status === 'paid' && ((balance ?? 0n) > 0n || paid < priced.total))
      return fail("Row status 'paid' contradicts remaining balance or paid amount.", 'status');
    if (h.status && h.status !== 'paid' && !h.status.startsWith('partial') &&
        ((h.paidMinor != null && paid > 0n && paid >= priced.total) || (balance === 0n && priced.total > 0n)))
      return fail('Row status contradicts full payment amount.', 'status');
    if (h.status === 'draft') return fail('Draft invoices cannot be issued by this import.', 'status');
    if (paid > 0n && (h.paidOn || h.issuedOn) > today)
      return fail('Payment date cannot be in the future.', 'paidOn');
    if (
      (h.status === 'paid' && paid === 0n) ||
      paid < 0n ||
      paid > priced.total ||
      (balance != null && priced.total - paid !== balance)
    )
      return fail('Payment and balance must reconcile to the invoice total.', 'amountPaid');
    if (h.status.startsWith('partial') && (paid <= 0n || paid >= priced.total))
      return fail('A partial payment requires its amount or remaining balance.', 'amountPaid');
    const doc = randomUUID(),
      entry = randomUUID();
    if (paid)
      settlements.push({
        invoiceId: doc,
        amountMinor: String(paid),
        receivedOn: h.paidOn || h.issuedOn,
        reference: h.invoiceNumber
      });
    docs.push({
      doc,
      entry,
      client: match.client,
      property: input.propertyId,
      number: h.invoiceNumber,
      currency: h.currency,
      issued: h.issuedOn,
      due: h.dueOn,
      profile: priced.taxProfileId,
      ordering: priced.order,
      subtotal: String(priced.subtotal),
      discount: String(priced.discount),
      tax: String(priced.tax),
      source: input.sourceKey,
      hash: fingerprint(input).toString('hex')
    });
    let sequence = 0;
    for (const [index, l] of priced.lines.entries()) {
      const net = l.base - l.global;
      lines.push({
        doc,
        line: l.id,
        seq: index + 1,
        description: l.description,
        qty: l.item.quantity,
        price: l.item.unitPriceMinor,
        taxable: l.item.taxable,
        net: String(net),
        bps: l.item.taxRateBps
      });
      if (l.lineDiscount) discounts.push({ doc, line: l.id, amount: String(l.lineDiscount) });
      for (const { rate, amount } of l.taxes)
        taxes.push({
          doc,
          line: l.id,
          rate_id: rate.id,
          label: rate.name,
          rate: rate.rate,
          net: String(net),
          amount: String(amount)
        });
      for (const { account, amount } of invoiceSalePostings(
        net,
        l.gross,
        [l.lineDiscount],
        l.taxes.map((tax) => tax.amount)
      )) {
        if (!amount) continue;
        roles.add(account);
        postings.push({ entry, seq: ++sequence, client: match.client, account, amount: String(amount) });
      }
    }
  }
  const control = await invoiceControlAccounts(db, tenant, roles);
  const documents = JSON.stringify(docs);
  // Even explicitly numbered documents advance the sequence, in source order. A
  // numeric imported number influences the allocation of the next document.
  await db.query(
    `INSERT INTO financial_document_sequences(tenant_id,last_invoice)
    SELECT $1,greatest(coalesce((SELECT max(substr(number,5)::bigint) FROM invoices WHERE tenant_id=$1
      AND number~'^INV-[0-9]{1,18}$'),0)+$3::bigint,
      coalesce((SELECT max(substr(s.val->>'number',5)::bigint+$3-s.pos) FROM jsonb_array_elements($2) WITH ORDINALITY s(val,pos)
      WHERE s.pos<$3 AND s.val->>'number'~'^INV-[0-9]{1,18}$'),0))
    ON CONFLICT(tenant_id) DO UPDATE SET last_invoice=greatest(financial_document_sequences.last_invoice+$3,excluded.last_invoice)`,
    [tenant, documents, groups.length]
  );
  await db.query(
    `INSERT INTO invoices(tenant_id,id,number,client_id,property_id,state,currency,issued_on,due_on,
    tax_profile_id,discount_order,subtotal_minor,discount_minor,tax_minor,allow_card,allow_ach,allow_customer_partial,financial_source_key,issue_hash,created_by,import_id)
    SELECT $1,doc,number,client,property,'draft',currency,issued,due,profile,ordering,subtotal,discount,tax,true,false,false,source,decode(hash,'hex'),$3,$4
    FROM jsonb_to_recordset($2) s(doc uuid,number text,client uuid,property uuid,currency text,issued date,due date,profile uuid,
      ordering text,subtotal bigint,discount bigint,tax bigint,source text,hash text)`,
    [tenant, documents, member, batch]
  );
  await db.query(
    `INSERT INTO invoice_lines(tenant_id,id,invoice_id,sequence,description,quantity,unit_price_minor,taxable,net_minor,fixed_tax_bps)
    SELECT $1,line,doc,seq,description,qty,price,taxable,net,bps FROM jsonb_to_recordset($2)
    s(line uuid,doc uuid,seq integer,description text,qty numeric,price numeric,taxable boolean,net bigint,bps integer)`,
    [tenant, JSON.stringify(lines)]
  );
  if (discounts.length)
    await db.query(
      `INSERT INTO invoice_discounts(tenant_id,invoice_id,invoice_line_id,description,fixed_minor,applied_minor)
    SELECT $1,doc,line,'Line discount',amount,amount FROM jsonb_to_recordset($2) s(doc uuid,line uuid,amount bigint)`,
      [tenant, JSON.stringify(discounts)]
    );
  if (taxes.length)
    await db.query(
      `INSERT INTO invoice_tax_lines(tenant_id,invoice_id,invoice_line_id,rate_id,label,rate_snapshot,tax_base_minor,tax_minor)
    SELECT $1,doc,line,rate_id,label,rate,net,amount FROM jsonb_to_recordset($2)
    s(doc uuid,line uuid,rate_id uuid,label text,rate numeric,net bigint,amount bigint)`,
      [tenant, JSON.stringify(taxes)]
    );
  await db.query(
    `INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by)
    SELECT $1,entry,'invoice/'||doc,'invoice.issued','invoice/'||doc,issued,currency,number,$3 FROM jsonb_to_recordset($2)
    s(doc uuid,entry uuid,issued date,currency text,number text)`,
    [tenant, documents, member]
  );
  await db.query(
    `INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,debit_minor,credit_minor)
    SELECT $1,entry,seq,account,client,greatest(amount,0),greatest(-amount,0) FROM jsonb_to_recordset($2)
    s(entry uuid,seq integer,account uuid,client uuid,amount bigint)`,
    [tenant, JSON.stringify(postings.map((p) => ({ ...p, account: control.get(p.account) })))]
  );
  await recordTransition(db, tenant, member, documents, docs.length, false);
  for (const payment of settlements)
    await recordInvoicePayment(db, {
      ...payment,
      tenantId: tenant,
      memberId: member,
      commandId: randomUUID(),
      method: 'other'
    });
}

type ImportDocument = { id: string; revision: number; issue_entry_id: string; currency: string };
export async function reverseImportedGroups(
  db: PoolClient,
  tenant: string,
  member: string,
  today: string,
  docs: ImportDocument[],
) {
  await requireOpenPeriods(db, tenant, [today]);
  const documents = JSON.stringify(
    docs.map((d) => ({ doc: d.id, entry: randomUUID(), currency: d.currency, original: d.issue_entry_id })),
  );
  await db.query(
    `INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by,reversal_of)
    SELECT $1,entry,'invoice/'||doc,'invoice_import_reverted','import-revert/'||doc,$3,currency,'Revert historical invoice import',$4,original
    FROM jsonb_to_recordset($2) s(doc uuid,entry uuid,currency text,original uuid)`,
    [tenant, documents, today, member],
  );
  await db.query(
    `INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,job_id,debit_minor,credit_minor)
    SELECT $1,s.entry,l.sequence,l.account_id,l.client_id,l.job_id,l.credit_minor,l.debit_minor
    FROM jsonb_to_recordset($2) s(entry uuid,original uuid) JOIN journal_lines l ON l.tenant_id=$1 AND l.entry_id=s.original`,
    [tenant, documents],
  );
  await recordTransition(db, tenant, member, documents, docs.length, true);
}

async function recordTransition(
  db: PoolClient,
  tenant: string,
  member: string,
  documents: string,
  expectedCount: number,
  revert: boolean,
) {
  const target = revert ? 'reverted' : 'issued',
    prior = revert ? 'issued' : 'draft',
    revision = revert ? 2 : 1;
  const ids = 'jsonb_to_recordset($2) s(doc uuid,entry uuid)';
  await db.query(
    'UPDATE journal_entries e SET posted=true FROM ' + ids + ' WHERE e.tenant_id=$1 AND e.id=s.entry',
    [tenant, documents],
  );
  const count = await db.query(
    'UPDATE invoices i SET state=$3,revision=$4' +
      (revert ? '' : ',issue_entry_id=s.entry') +
      ' FROM ' +
      ids +
      ' WHERE i.tenant_id=$1 AND i.id=s.doc AND i.state=$5 AND i.revision=1',
    [tenant, documents, target, revision, prior],
  );
  if (count.rowCount !== expectedCount) return conflict('An invoice in this batch changed during posting.');
  await db.query(
    'INSERT INTO invoice_changes(tenant_id,invoice_id,revision,reason,actor_id,entry_id,previous_state,new_state) ' +
      'SELECT $1,doc,$3,$4,$5,entry,$6,$7 FROM ' +
      ids,
    [tenant, documents, revision, revert ? 'Revert original CSV import' : 'Issued invoice', member, prior, target],
  );
  const payload = revert
    ? "jsonb_build_object('invoiceId',doc,'journalId',entry)"
    : "jsonb_build_object('invoiceId',doc,'journalId',entry,'revision',1)";
  await db.query(
    'INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id) ' +
      "SELECT $1,$3,'invoice',doc,$4," +
      payload +
      ',gen_random_uuid() FROM ' +
      ids,
    [tenant, documents, revert ? 'invoice.voided' : 'invoice.issued', revision],
  );
}
