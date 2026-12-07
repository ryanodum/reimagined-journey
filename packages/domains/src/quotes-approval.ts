import { validateQuoteInstallments } from './financial-progress.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { digest as canonicalDigest } from './intake-validation.ts';
import { crmMutation } from './crm.ts';
import {
  conflict,
  invalid,
  mayPrice,
  missing,
  requireFeature,
  staffQuoteContext,
  str,
  uuid,
} from './quotes-access.ts';
import { presentSnapshot, sealQuoteRevision } from './quotes-read.ts';
import { priceQuote } from './quote-pricing.ts';
import { renderSignedQuotePdf } from './quote-pdf.ts';
import type {
  ApproveQuoteInput,
  AttachSignature,
  PortalQuotePrincipal,
  PublicQuoteSnapshot,
  QuoteActionResult,
  QuoteContext,
  QuoteKey,
  QuoteStatus,
} from './quotes-types.ts';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest();
type Signer = { memberId?: string; contactId?: string; channel: 'on_site' | 'staff_manual' | 'portal' };
function signatureEvidence(input: AttachSignature) {
  const signer = str(input.name, 255);
  if (input.consent !== true) invalid('Consent is required for an electronic signature.');
  if (input.method === 'typed') {
    if (input.strokes?.length) invalid('Typed signatures cannot contain strokes.');
    return { signer, method: 'typed' as const, strokes: null, svgPath: undefined };
  }
  const strokes = input.strokes;
  if (
    input.method !== 'drawn' ||
    !Array.isArray(strokes) ||
    !strokes.length ||
    strokes.length > 200 ||
    strokes.reduce((n, s) => n + (Array.isArray(s) ? s.length : 10001), 0) > 5000
  )
    invalid('Invalid drawn signature.');
  let length = 0;
  const paths = strokes.map((stroke) => {
    if (stroke.length < 2) invalid('A stroke requires at least two points.');
    return stroke
      .map((p, i) => {
        if (!p || ![p.x, p.y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1))
          invalid('Signature point outside the canvas.');
        if (i > 0) length += Math.hypot(p.x - stroke[i - 1].x, p.y - stroke[i - 1].y);
        return (i ? 'L' : 'M') + Math.round(p.x * 1000) + ' ' + Math.round(p.y * 400);
      })
      .join(' ');
  });
  if (length <= 0.005) invalid('Draw a visible signature.');
  return { signer, method: 'drawn' as const, strokes, svgPath: paths.join(' ') };
}
export async function customerRevision(
  db: PoolClient,
  p: PortalQuotePrincipal,
  quoteId: string,
  write = false,
) {
  const t = p.tenantId,
    q = uuid(quoteId);
  if (write) await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [t]);
  const row =
    (
      await db.query<{
        snapshot: PublicQuoteSnapshot;
        revision: number;
        currentRevision: number;
        status: QuoteStatus;
      }>(
        `SELECT s.render_input snapshot,last_send.revision,q.status,q.revision AS "currentRevision" FROM quotes q
    JOIN LATERAL(SELECT d.revision FROM quote_deliveries d WHERE d.tenant_id=q.tenant_id AND d.quote_id=q.id AND d.client_id=q.client_id AND d.contact_id=$4 AND d.sent_at IS NOT NULL ORDER BY d.revision DESC,d.sent_at DESC,d.id DESC LIMIT 1) last_send ON true
    JOIN quote_revisions s ON(s.tenant_id,s.quote_id,s.revision)=(q.tenant_id,q.id,last_send.revision)
    WHERE q.tenant_id=$1 AND q.id=$2 AND q.client_id=$3 AND q.reverted_at IS NULL AND q.status NOT IN('draft','archived')
    AND (NOT EXISTS(SELECT FROM property_contacts p WHERE p.tenant_id=$1 AND p.contact_id=$4)
      OR EXISTS(SELECT FROM property_contacts p WHERE p.tenant_id=$1 AND p.contact_id=$4 AND p.property_id=q.property_id)) ${write ? 'FOR UPDATE OF q' : ''}`,
        [t, q, p.clientId, p.contactId],
      )
    ).rows[0] ?? missing();
  if (!Array.isArray(row.snapshot?.lines) || !row.snapshot.brand)
    conflict('Reissue this historical quote for interactive approval.');
  return row;
}
export async function portalQuoteProposal(
  db: PoolClient,
  p: PortalQuotePrincipal,
  id: string,
  selectedIds?: string[],
  optionId?: string,
) {
  const row = await customerRevision(db, p, id);
  let selection = selectedIds;
  if (['approved', 'converted'].includes(row.status)) {
    const accepted = await db.query<{ ids: string[]; option: string }>(
      'SELECT selected_option_id AS option, selected_optional_ids ids FROM quote_acceptances WHERE tenant_id=$1 AND quote_id=$2 AND revision=$3',
      [p.tenantId, id, row.revision],
    );
    optionId = accepted.rows[0]?.option;
    selection = accepted.rows[0]?.ids ?? [];
  }
  return { ...presentSnapshot(row.snapshot, selection, true, optionId), status: row.status };
}
async function contactCommand(
  db: PoolClient,
  p: PortalQuotePrincipal,
  op: string,
  input: QuoteKey,
  fn: () => Promise<QuoteActionResult>,
) {
  const digest = canonicalDigest([op, input]),
    id = uuid(input.requestId);
  const prior = (
    await db.query<{ contact_id: string; digest: Buffer; result: QuoteActionResult }>(
      'SELECT contact_id,digest,result FROM quote_contact_commands WHERE tenant_id=$1 AND id=$2',
      [p.tenantId, id],
    )
  ).rows[0];
  if (prior) {
    // Legacy commands used the original request's serialized key order.
    if (
      prior.contact_id !== p.contactId ||
      (!prior.digest.equals(digest) && !prior.digest.equals(sha(JSON.stringify([op, input]))))
    )
      conflict('Request ID already used.');
    return prior.result;
  }
  const answer = await fn();
  await db.query(
    'INSERT INTO quote_contact_commands(tenant_id,id,contact_id,quote_id,digest,result) VALUES($1,$2,$3,$4,$5,$6)',
    [p.tenantId, id, p.contactId, input.quoteId, digest, JSON.stringify(answer)],
  );
  return answer;
}
async function accept(
  db: PoolClient,
  t: string,
  snapshot: PublicQuoteSnapshot,
  signer: Signer,
  input: ApproveQuoteInput,
): Promise<QuoteActionResult> {
  if (snapshot.revision !== input.expectedRevision)
    conflict('Quote version changed. Review the latest version.');
  const expired=(await db.query(`SELECT expires_on::text AS day FROM quotes q JOIN tenants n ON n.id=q.tenant_id
    WHERE q.tenant_id=$1 AND q.id=$2 AND expires_on<(now() AT TIME ZONE n.timezone)::date`,[t,snapshot.id])).rows[0];
  if (expired) conflict('This quote expired on '+expired.day+'. Please request an updated quote.');
  const sig = input.signature ? signatureEvidence(input.signature) : null;
  if (snapshot.signatureRequired && !sig) invalid('A signature is required.');
  if (input.consent === false || (!sig && input.consent !== true)) {
    invalid('Customer acceptance is required.');
  }
  if (snapshot.options?.length ? !snapshot.options.some(o=>o.id===input.selectedOptionId) : input.selectedOptionId != null)
    invalid('Choose one of the proposal options.');
  const price = priceQuote(
    snapshot.lines.map((l) => ({ ...l, isOptional: l.optional, isSelected: l.selected })),
    { ...snapshot, selectedOptionId:input.selectedOptionId, selectedOptionalIds: input.selectedIds ?? undefined },
  );
  validateQuoteInstallments(price.totalMinor, price.depositMinor, snapshot.installmentTerms ?? []);
  const ids = price.lines.filter((l, i) => l.selected && snapshot.lines[i].optional).map((l) => l.id),
    q = snapshot.id,
    acceptedAt = new Date().toISOString(),
    signatureId = randomUUID();
  const actor = (
    await db.query<{ id: string; clientId: string; propertyId: string | null; name: string }>(
      `SELECT coalesce($3::uuid,(SELECT id FROM members m WHERE m.tenant_id=q.tenant_id AND m.state='active' ORDER BY (m.role_key='owner') DESC,m.id LIMIT 1)) AS id,
    q.client_id AS "clientId",q.property_id AS "propertyId",c.display_name name FROM quotes q JOIN clients c ON(c.tenant_id,c.id)=(q.tenant_id,q.client_id) WHERE q.tenant_id=$1 AND q.id=$2`,
      [t, q, signer.memberId ?? null],
    )
  ).rows[0];
  if (!actor?.id) conflict('No active staff member can receive the approval.');
  const renderedFields = (
    await db.query<{ name: string; value: string | boolean; unit: string | null }>(
      `SELECT elem->>'name' name,elem->'value' value,elem->>'unit' unit FROM quote_revisions r
      CROSS JOIN LATERAL jsonb_array_elements(r.customer_fields) elem JOIN custom_field_definitions d ON d.tenant_id=r.tenant_id AND d.id=(elem->>'definitionId')::uuid AND d.client_visible
      WHERE r.tenant_id=$1 AND r.quote_id=$2 AND r.revision=$3 AND fsm.custom_fields_enabled(r.tenant_id)`,
      [t, q, snapshot.revision],
    )
  ).rows;
  const pdf = await renderSignedQuotePdf(
    db,
    t,
    {...snapshot,selectedOptionId:input.selectedOptionId,
      options:presentSnapshot(snapshot,input.selectedIds ?? undefined,true,input.selectedOptionId ?? undefined).options,
      lines:snapshot.lines.map((l,n)=>({...l,totalMinor:price.lines[n].totalMinor,selected:price.lines[n].selected}))},
    {
      lineIds: price.lines.filter((l) => l.selected).map((l) => l.id),
      totalMinor: price.totalMinor,
      depositMinor: price.depositMinor,
    },
    {
      signer: sig?.signer ?? actor.name,
      signedAt: acceptedAt,
      method: sig?.method ?? 'manual',
      svgPath: sig?.svgPath,
    },
    { customerName: actor.name, customFields: renderedFields },
  );
  const pdfDigest = sha(pdf);
  const evidence = {
    evidenceVersion: 1,
    quoteId: q,
    revision: snapshot.revision,
    clientId: actor.clientId,
    signer,
    acceptedAt,
    signature: sig ? { name: sig.signer, method: sig.method, strokes: sig.strokes } : null,
    consent: 'I approve this quote and agree to its terms.',
    signedPdfSha256: pdfDigest.toString('hex'),
    documentDigest: canonicalDigest(snapshot).toString('hex'),
    selectedLineIds:price.lines.filter(l=>l.selected).map(l=>l.id), selectedOptionalIds: ids, selectedOptionId:input.selectedOptionId ?? null,
    totalMinor: price.totalMinor,
    depositMinor: price.depositMinor, membershipId:price.membershipId,memberDiscountMinor:price.memberDiscountMinor,
  };
  const asset = randomUUID(),
    note = randomUUID(),
    acceptance = randomUUID(),
    digest = canonicalDigest(evidence);
  await db.query(`INSERT INTO field_notes(tenant_id,id,author_id,body) VALUES($1,$2,$3,$4)`, [
    t,
    note,
    actor.id,
    'Customer approval · ' + snapshot.label + ' ' + snapshot.number,
  ]);
  await db.query("INSERT INTO note_links(tenant_id,note_id,record_kind,record_id) VALUES($1,$2,'quote',$3)", [
    t,
    note,
    q,
  ]);
  await db.query(
    `INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,$4,$5,'application/pdf',$6,$7,'ready')`,
    [
      t,
      asset,
      actor.id,
      'signed-quotes/' + acceptance,
      pdf.length,
      snapshot.number + '-approved.pdf',
      pdfDigest,
    ],
  );
  await db.query(
    "INSERT INTO field_attachments(tenant_id,asset_id,client_id,property_id,record_kind,record_id,linked_by) VALUES($1,$2,$3,$4,'note',$5,$6)",
    [t, asset, actor.clientId, actor.propertyId, note, actor.id],
  );
  await db.query(
    `INSERT INTO quote_acceptances(tenant_id,id,quote_id,revision,contact_id,staff_member_id,channel,selected_optional_ids,total_minor,deposit_minor,payload,digest,signed_pdf,note_id,accepted_at,pdf_asset_id,selected_option_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      t,
      acceptance,
      q,
      snapshot.revision,
      signer.contactId ?? null,
      signer.memberId ?? null,
      signer.channel,
      ids,
      price.totalMinor,
      price.depositMinor,
      JSON.stringify(evidence),
      digest,
      pdf,
      note,
      acceptedAt,
      asset, input.selectedOptionId ?? null,
    ],
  );
  await db.query(
    `INSERT INTO quote_signatures(tenant_id,id,quote_id,revision,channel,signer_name,method,evidence_digest,evidence_object_key,signed_pdf_key)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      t,
      signatureId,
      q,
      snapshot.revision,
      signer.channel,
      sig?.signer ?? actor.name,
      sig?.method ?? 'manual',
      digest,
      'quote_acceptances/' + acceptance,
      'signed-quotes/' + acceptance,
    ],
  );
  await db.query(
    'UPDATE quote_lines SET is_selected=id=ANY($3::uuid[]) WHERE tenant_id=$1 AND quote_id=$2',
    [t, q, price.lines.filter(l=>l.selected).map(l=>l.id)],
  );
  await db.query("UPDATE quotes SET status='approved',approved_at=$3 WHERE tenant_id=$1 AND id=$2", [
    t,
    q,
    acceptedAt,
  ]);
  await db.query(
    `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
    VALUES($1,'quote.approved','quote',$2,$3,$4,$5)`,
    [
      t,
      q,
      snapshot.revision,
      JSON.stringify({ quoteId: q, revision: snapshot.revision, signatureId }),
      input.requestId,
    ],
  );
  return {
    id: q,
    status: 'approved',
    revision: snapshot.revision,
    totalMinor: snapshot.showTotal ? price.totalMinor : null,
    depositMinor: snapshot.showTotal ? price.depositMinor : null,
  };
}
export async function approvePortalQuote(db: PoolClient, p: PortalQuotePrincipal, input: ApproveQuoteInput) {
  const row = await customerRevision(db, p, input.quoteId, true);
  return contactCommand(db, p, 'approve', input, async () => {
    if (
      row.status !== 'awaiting_response' ||
      row.revision !== input.expectedRevision ||
      row.currentRevision !== row.revision
    )
      conflict('This quote is no longer awaiting approval at that revision.');
    return accept(db, p.tenantId, row.snapshot, { channel: 'portal', contactId: p.contactId }, input);
  });
}
export async function requestPortalQuoteChanges(
  db: PoolClient,
  p: PortalQuotePrincipal,
  input: QuoteKey & { details: string },
) {
  const row = await customerRevision(db, p, input.quoteId, true);
  return contactCommand(db, p, 'changes', input, async () => {
    if (
      row.status !== 'awaiting_response' ||
      row.revision !== input.expectedRevision ||
      row.currentRevision !== row.revision
    )
      conflict('This version cannot receive change requests.');
    await db.query(
      'INSERT INTO quote_change_requests(tenant_id,quote_id,revision,contact_id,client_id,details) VALUES($1,$2,$3,$4,$5,$6)',
      [p.tenantId, input.quoteId, row.revision, p.contactId, p.clientId, str(input.details, 10000)],
    );
    await db.query("UPDATE quotes SET status='changes_requested' WHERE tenant_id=$1 AND id=$2", [
      p.tenantId,
      input.quoteId,
    ]);
    return {
      id: input.quoteId,
      revision: row.revision,
      status: 'changes_requested',
      totalMinor: row.snapshot.showTotal ? row.snapshot.totalMinor : null,
      depositMinor: row.snapshot.showTotal ? row.snapshot.depositMinor : null,
    };
  });
}
export async function captureOnsiteApproval(db: PoolClient, ctx: QuoteContext, input: ApproveQuoteInput) {
  const a = await staffQuoteContext(db, ctx, input.quoteId, true);
  requireFeature(
    {
      ...a,
      policy: {
        ...a.policy,
        evidence: {
          ...a.policy.evidence,
          customerConsent: {
            signed: input.signature?.consent === true || input.consent === true,
            customerId: a.target.customerId!,
            targetId: a.target.id,
          },
        },
      },
    },
    'FIN-011',
  );
  const approved = await crmMutation(
    db,
    ctx.actor,
    'quote.approved.onsite',
    input,
    'quote',
    input.quoteId,
    async () => {
      const live = (
        await db.query<{ revision: number; status: QuoteStatus }>(
          'SELECT revision,status FROM quotes WHERE tenant_id=$1 AND id=$2',
          [ctx.actor.tenantId, input.quoteId],
        )
      ).rows[0];
      if (
        !live ||
        !['draft', 'awaiting_response'].includes(live.status) ||
        live.revision !== input.expectedRevision
      )
        conflict('Review the current draft or issued quote before signing.');
      return accept(
        db,
        ctx.actor.tenantId,
        await sealQuoteRevision(db, ctx.actor.tenantId, input.quoteId),
        { channel: input.signature ? 'on_site' : 'staff_manual', memberId: ctx.actor.memberId },
        input,
      );
    },
  );
  return mayPrice(a) ? approved : { ...approved, totalMinor: null, depositMinor: null };
}
