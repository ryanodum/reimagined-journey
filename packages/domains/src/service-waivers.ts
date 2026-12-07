import type { PoolClient } from 'pg';
import type { JobContext } from './jobs-access.ts';
import { command, bad, lost, conflict, id, note, type WorkContext } from './workforce-access.ts';
import { issueHubInvitation } from './client-hub.ts';
import { jobTarget, permit, crewContext, forbidden } from './jobs-access.ts';

function templates(c: JobContext) {
  if (!['owner', 'admin'].includes(c.actor.roleKey)) forbidden();
  permit(c, { tenantId: c.actor.tenantId, id: c.actor.tenantId }, 'OPS059', 'read');
}

export async function signingContacts(db: PoolClient, t: string, client: string, property: string | null) {
  return (
    await db.query(
      `SELECT c.id,c.display_name name FROM contacts c WHERE c.tenant_id=$1 AND c.client_id=$2
    AND EXISTS(SELECT FROM contact_methods m WHERE (m.tenant_id,m.contact_id)=(c.tenant_id,c.id) AND m.kind='email')
    AND (NOT EXISTS(SELECT FROM property_contacts pc WHERE (pc.tenant_id,pc.contact_id)=(c.tenant_id,c.id))
      OR EXISTS(SELECT FROM property_contacts pc WHERE (pc.tenant_id,pc.contact_id)=(c.tenant_id,c.id) AND pc.property_id=$3))
    ORDER BY c.display_name,c.id`,
      [t, client, property],
    )
  ).rows;
}

export async function inviteSigner(
  db: PoolClient,
  c: WorkContext,
  client: string,
  property: string | null,
  contact: string,
) {
  if (!(await signingContacts(db, c.actor.tenantId, client, property)).some((x) => x.id === contact))
    return bad('Choose an eligible customer contact with an email address.');
  await issueHubInvitation(db, c.actor, { clientId: client, contactId: contact });
}

async function job(db: PoolClient, c: JobContext, key: string, edit = false) {
  const t = c.actor.tenantId;
  permit(
    await crewContext(db, c),
    await jobTarget(db, t, id(key)),
    edit ? 'OPS060' : 'OPS059',
    edit ? 'write' : 'read',
  );
  return (await db.query('SELECT client_id,property_id FROM jobs WHERE tenant_id=$1 AND id=$2', [t, key]))
    .rows[0];
}

export async function waiverWorkspace(db: PoolClient, c: JobContext, i: { jobId?: string } | undefined) {
  const j = i?.jobId ? await job(db, c, i.jobId) : null;
  if (!j) templates(c);
  const t = c.actor.tenantId;
  return {
    templates: (
      await db.query(
        'SELECT * FROM service_waiver_templates WHERE tenant_id=$1 AND ($2 OR active) ORDER BY name,id',
        [t, !j],
      )
    ).rows,
    contacts: j ? await signingContacts(db, t, j.client_id, j.property_id) : [],
    waivers: j
      ? (
          await db.query(
            'SELECT id,title,body_snapshot,status,signer_name,signed_at FROM signed_service_waivers WHERE tenant_id=$1 AND job_id=$2 ORDER BY created_at DESC',
            [t, i!.jobId],
          )
        ).rows
      : [],
  };
}
export async function saveWaiverTemplate(
  db: PoolClient,
  c: JobContext,
  i: {
    commandId: string;
    id?: string;
    name: string;
    body: string;
    requireSignature: boolean;
    active: boolean;
  },
) {
  templates(c);
  return command(db, c, 'waiver.template', i, async () => {
    const args = [c.actor.tenantId, note(i.name, 240), note(i.body, 64000), i.requireSignature, i.active];
    return (
      (i.id
        ? await db.query(
            'UPDATE service_waiver_templates SET name=$2,body_markdown=$3,require_signature=$4,active=$5,updated_at=now() WHERE tenant_id=$1 AND id=$6 RETURNING id',
            [...args, id(i.id)],
          )
        : await db.query(
            'INSERT INTO service_waiver_templates(tenant_id,name,body_markdown,require_signature,active) VALUES($1,$2,$3,$4,$5) RETURNING id',
            args,
          )
      ).rows[0] ?? lost('Template unavailable.')
    );
  });
}
export async function sendServiceWaiver(
  db: PoolClient,
  c: JobContext,
  i: { commandId: string; jobId: string; templateId: string; contactId: string },
) {
  const j = await job(db, c, i.jobId, true);
  return command(db, c, 'waiver.send', i, async () => {
    const row =
      (
        await db.query(
          `INSERT INTO signed_service_waivers(tenant_id,client_id,job_id,template_id,title,body_snapshot,require_signature,status,channel,terms_snapshot,signer_contact_id)
      SELECT tenant_id,$2,$3,id,name,body_markdown,require_signature,'sent','portal',body_markdown,$5 FROM service_waiver_templates WHERE tenant_id=$1 AND id=$4 AND active RETURNING id,status`,
          [c.actor.tenantId, j.client_id, i.jobId, id(i.templateId),id(i.contactId)],
        )
      ).rows[0] ?? conflict('Choose an active template.');
    await inviteSigner(db, c, j.client_id, j.property_id, id(i.contactId));
    return row;
  });
}
