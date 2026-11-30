import type { PoolClient } from 'pg';
import { capability, installation, forbidden } from './partner-installs.ts';
import { enqueue } from './partner-work.ts';
import { bad, conflict, id, lost, type WorkContext } from './workforce-access.ts';
export type AgreementKind = 'service_contract' | 'change_order';
export function agreementKind(v: string): AgreementKind {
  return v === 'service_contract' || v === 'change_order'
    ? v
    : bad('Choose a service agreement or change order.');
}
export function agreementFeature(kind: AgreementKind) {
  return kind === 'service_contract' ? 'GAP-003' : 'GAP-004';
}
async function authorizeJob(db: PoolClient, c: WorkContext, jobId: string, kind: AgreementKind) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'docusign');
  capability(
    db,
    c,
    x,
    'agreement:write',
    { resource: 'jobs', action: 'read', id: jobId },
    { feature: agreementFeature(kind) },
  );
  const job = (
    await db.query(
      'SELECT j.id,j.title,j.version,j.kind,j.client_id,j.status FROM jobs j WHERE j.tenant_id=$1 AND j.id=$2',
      [t, id(jobId)],
    )
  ).rows[0];
  if (!job) return lost('Job unavailable.');
  return { job, x, t };
}
export async function jobAgreements(db: PoolClient, c: WorkContext, jobId: string, kind: AgreementKind) {
  const { job, x, t } = await authorizeJob(db, c, jobId, kind);
  const records = (
    await db.query(
      `SELECT e.id,e.state,e.scope_revision AS "revision",e.snapshot->>'message' AS "scopeMessage",EXISTS(SELECT FROM provider_signed_files f WHERE(f.tenant_id,f.envelope_id)=(e.tenant_id,e.id)) AS "signed" FROM partner_envelopes e WHERE e.tenant_id=$1 AND e.connection_id=$2 AND e.job_id=$3 AND document_kind=$4 ORDER BY e.scope_revision DESC,e.id`,
      [t, x.id, job.id, kind],
    )
  ).rows;
  const contacts = (
    await db.query(
      `SELECT DISTINCT c.id,c.display_name name FROM contacts c JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id) AND m.kind='email' WHERE c.tenant_id=$1 AND c.client_id=$2 ORDER BY name,id`,
      [t, job.client_id],
    )
  ).rows;
  return {
    kind,
    jobId: job.id,
    title: job.title,
    revision: Number(job.version),
    extended: x.configuration.businessPro === true,
    contacts,
    records,
  };
}
export async function draftJobAgreement(
  db: PoolClient,
  c: WorkContext,
  kind: AgreementKind,
  i: {
    commandId: string;
    jobId: string;
    revision: number;
    templateId: string;
    signerRole: string;
    contactId: string;
    includeWorkDetails: boolean;
    scopeMessage?: string;
  },
) {
  const { job } = await authorizeJob(db, c, i.jobId, kind);
  if (Number(job.version) !== i.revision || ['archived', 'closed'].includes(job.status))
    return conflict('Choose the current open job revision.');
  if (kind === 'change_order' && (!i.scopeMessage?.trim() || i.scopeMessage.length > 2000))
    return bad('Describe the scope change, using up to 2,000 characters.');
  return enqueue(db, c, 'docusign', {
    commandId: id(i.commandId),
    operation: 'agreement.draft',
    inputs: {
      sourceKind: 'job',
      sourceId: job.id,
      revision: i.revision,
      documentKind: kind,
      templateId: id(i.templateId),
      signerRole: i.signerRole,
      includeWorkDetails: i.includeWorkDetails,
      contactId: id(i.contactId),
      scopeMessage: i.scopeMessage,
    },
  });
}
