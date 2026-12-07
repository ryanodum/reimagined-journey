import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {createHash, randomUUID} from 'node:crypto';
import type {Pool, PoolClient} from 'pg';
import {
  CompanyCamera,
  LocalCamera,
  type CameraAddress,
  type CameraPort,
  type CameraImage,
} from '../../connectors/src/company-camera.ts';
import { PartnerSimulator } from '../../connectors/src/partner-simulator.ts';
import { hash, row, str, type Wire } from '../../connectors/src/partner-rails.ts';
import { bad, id, lost, type WorkContext } from './workforce-access.ts';
import { capability, installation, credentials, forbidden, type Installed } from './partner-installs.ts';
import { sponsor } from './marketplace-zaps.ts';
import { appendFieldNote } from './field-records.ts';
import { inspectFieldFile, stageFieldFile } from './field-records-media.ts';
import { enqueue, tenantTransaction } from './partner-work.ts';
import { digest } from './intake-validation.ts';
import { grantedScope } from '../../policy/src/facts.ts';
type Parent = { kind: 'request' | 'quote' | 'job'; id: string; label: string };
export function localCamera(db: PoolClient, t: string, connection: string) {
  const s = new PartnerSimulator(db, t, connection);
  return new LocalCamera(
    (k) => s.read(k),
    (k, v) => s.write(k, v),
  );
}
export async function queueCamera(
  db: PoolClient,
  c: WorkContext,
  i: { propertyId: string; commandId: string },
) {
  return enqueue(db, c, 'companycam', {
    commandId: id(i.commandId),
    operation: 'camera.sync',
    inputs: { propertyId: id(i.propertyId) },
  });
}
export async function enqueueCameraDb(
  db: PoolClient,
  t: string,
  x: Installed,
  property: string,
  key: string,
  page = 1,
) {
  const task = randomUUID(),
    inputs = { propertyId: property, page };
  const q = await db.query(
    `INSERT INTO connector_jobs(tenant_id,id,connection_id,operation,idempotency_key,payload_ref,run_at,status) VALUES($1,$2,$3,'camera.sync',$4,$2::uuid::text,now(),'ready') ON CONFLICT(tenant_id,connection_id,operation,idempotency_key) DO NOTHING RETURNING id`,
    [t, task, x.id, key],
  );
  if (q.rowCount)
    await db.query(
      'INSERT INTO provider_operations(tenant_id,id,connection_id,member_id,inputs,input_hash) VALUES($1,$2,$3,$4,$5,$6)',
      [t, task, x.id, x.member_id, inputs, digest(inputs)],
    );
  return q.rowCount ? task : null;
}
async function destination(db: PoolClient, t: string, property: string) {
  const result = await db.query<Parent>(
    `WITH candidates AS(
 SELECT id,'request' AS kind,summary AS label,created_at FROM requests WHERE tenant_id=$1 AND property_id=$2 AND status NOT IN('converted','archived','declined')
 UNION ALL SELECT id,'quote',quote_number,created_at FROM quotes WHERE tenant_id=$1 AND property_id=$2 AND reverted_at IS NULL AND status NOT IN('archived','converted')
 UNION ALL SELECT id,'job',title,created_at FROM jobs WHERE tenant_id=$1 AND property_id=$2 AND status NOT IN('closed','archived'))
 SELECT c.id,c.kind,c.label FROM candidates c LEFT JOIN LATERAL(SELECT max(a.happened_at) AS touched FROM audit_events a WHERE a.tenant_id=$1 AND a.object_type=c.kind AND a.object_id=c.id)a ON true ORDER BY greatest(c.created_at,a.touched) DESC,c.id LIMIT 1`,
    [t, property],
  );
  return result.rows[0] ?? null;
}
async function recordPhoto(
  db: PoolClient,
  c: WorkContext,
  x: Installed,
  property: string,
  photo: CameraImage,
  parent: Parent,
  files: Map<string,CameraFile>,
) {
  const t = c.actor.tenantId;
  if (
    (
      await db.query(
        'SELECT 1 FROM partner_camera_files WHERE tenant_id=$1 AND connection_id=$2 AND property_id=$3 AND photo_id=$4 AND photo_version=$5',
        [t, x.id, property, photo.id, photo.revision],
      )
    ).rowCount
  )
    return false;
  const day = (
      await db.query(
        "SELECT to_char($2::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') AS capture_day FROM tenants WHERE id=$1",
        [t, photo.capturedAt],
      )
    ).rows[0].capture_day,
    ctx = await sponsor(db, c);
  const target = { kind: parent.kind, id: parent.id };
  const add = async (uri: string, suffix: string) => {
    const file = files.get(uri);
    if (!file) throw Error("Camera photo changed during synchronization.");
    return stageFieldFile(db, ctx, {
      commandId: randomUUID(),
      parent: target,
      name:
        'CompanyCam-' +
        photo.id.replace(/[^a-z0-9_-]/gi, '').slice(0, 100) +
        suffix +
        '.' +
        (file.mimeType === 'image/jpeg' ? 'jpg' : file.mimeType.slice(6)),
      mimeType: file.mimeType,
    }, file, file.hash);
  };
  const original = await add(photo.original, ''),
    annotated = photo.annotated ? await add(photo.annotated, '-annotated') : null,
    assets = [original.id, ...(annotated ? [annotated.id] : [])];
  const note = (
    await db.query(
      'SELECT note_id FROM partner_camera_groups WHERE tenant_id=$1 AND connection_id=$2 AND property_id=$3 AND parent_kind=$4 AND parent_id=$5 AND local_day=$6',
      [t, x.id, property, parent.kind, parent.id, day],
    )
  ).rows[0];
  const body = [
    photo.capturedAt,
    photo.description,
    photo.lat === null ? '' : photo.lat + ', ' + photo.lon,
    annotated ? 'Annotated photo included' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  let noteId = note?.note_id as string | undefined;
  if (!noteId) {
    noteId = (
      await appendFieldNote(db, ctx, {
        commandId: randomUUID(),
        parent: target,
        body: 'CompanyCam · ' + day + '\n' + body,
        assetIds: assets,
      })
    ).id;
    await db.query(
      'INSERT INTO partner_camera_groups(tenant_id,connection_id,property_id,parent_kind,parent_id,local_day,note_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [t, x.id, property, parent.kind, parent.id, day, noteId],
    );
  } else {
    await db.query(
      "UPDATE field_notes SET body=body||E'\\n'||$3,version=version+1 WHERE tenant_id=$1 AND id=$2",
      [t, noteId, body],
    );
    for (const asset of assets)
      await db.query(
        `INSERT INTO field_attachments(tenant_id,asset_id,client_id,property_id,record_kind,record_id,linked_by) SELECT p.tenant_id,u.id,p.client_id,p.id,'note',$4,$5 FROM properties p JOIN field_asset_uploads u ON u.tenant_id=p.tenant_id AND u.id=$3 AND u.parent_kind=$6 AND u.parent_id=$7 AND u.author_id=$5 WHERE p.tenant_id=$1 AND p.id=$2`,
        [t, property, asset, noteId, c.actor.memberId, parent.kind, parent.id],
      );
  }
  await db.query(
    `INSERT INTO partner_camera_files(tenant_id,connection_id,property_id,photo_id,photo_version,note_id,original_id,annotated_id,captured_at,capture_position,caption) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $10::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($11,$10),4326)::geography END,$12)`,
    [
      t,
      x.id,
      property,
      photo.id,
      photo.revision,
      noteId,
      original.id,
      annotated?.id ?? null,
      photo.capturedAt,
      photo.lat,
      photo.lon,
      photo.description,
    ],
  );
  return true;
}
type CameraFile = { path: string; size: number; hash: Buffer; mimeType: string };
export type CameraBatch = {
  fingerprint: Buffer;
  remote: string;
  connection: string;
  account: string;
  mode: string;
  photos: CameraImage[];
  files: Map<string, CameraFile>;
  parentId?: string;
};
type DownloadCamera = (apply: (batch: CameraBatch) => Promise<void>) => Promise<void>;
export async function syncCamera(
  db: PoolClient,
  c: WorkContext,
  x: Installed,
  i: Wire,
  task: string,
  pool: Pool,
  batch?: CameraBatch
) {
  const t = c.actor.tenantId,
    property = id(i.propertyId),
    page = Number(i.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1) return bad('Invalid photo cursor.');
  capability(db, c, x, 'photos:sync', { resource: 'clients', action: 'read', id: property });
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/companycam/' + property]);
  const p = (
    await db.query(
      `SELECT p.address_line AS street_address_1,p.city,p.region AS state,p.postal_code,p.country_code AS country,c.display_name AS name FROM properties p JOIN clients c ON(c.tenant_id,c.id)=(p.tenant_id,p.client_id) WHERE p.tenant_id=$1 AND p.id=$2 AND p.merged_into IS NULL AND c.merged_into IS NULL AND c.archived_at IS NULL`,
      [t, property]
    )
  ).rows[0];
  if (!p) return { skipped: 'inactive property' };
  const address: CameraAddress = {
    street_address_1: p.street_address_1,
    city: p.city,
    state: p.state ?? '',
    postal_code: p.postal_code ?? '',
    country: p.country
  };
  const fingerprint = digest(address),
    prior = (
      await db.query(
        'SELECT remote_id,address_fingerprint FROM partner_camera_projects WHERE tenant_id=$1 AND connection_id=$2 AND property_id=$3',
        [t, x.id, property]
      )
    ).rows[0];
  const knownRemote = prior?.address_fingerprint.equals(fingerprint) ? (prior.remote_id as string) : null;
  const dest = await destination(db, t, property);
  if (dest) {
    const permission = dest.kind === 'request' ? 'requests' : dest.kind === 'quote' ? 'quotes' : 'jobs';
    if (grantedScope(c.policy.grants, permission, 'read') !== 'all')
      return forbidden('The source work record is outside the sponsor’s scope.');
  }
  if (!batch) {
    const port: CameraPort =
      x.mode === 'simulator'
        ? new LocalCamera(
            (k) => tenantTransaction(pool, t, (db) => new PartnerSimulator(db, t, x.id).read(k)),
            (k, v) => tenantTransaction(pool, t, (db) => new PartnerSimulator(db, t, x.id).write(k, v))
          )
        : new CompanyCamera(await credentials(db, t, x));
    // Return the work to the worker so HTTP and image inspection begin after commit.
    const download: DownloadCamera = async (apply) => {
      const remote = knownRemote ?? (await port.project(address, p.name + ' · ' + p.street_address_1));
      const photos = dest ? await port.photos(remote, page) : [];
      const seen = photos.length
        ? await tenantTransaction(pool, t, (db) =>
            db.query<{ photo_id: string; photo_version: string }>(
              'SELECT photo_id,photo_version FROM partner_camera_files WHERE tenant_id=$1 AND connection_id=$2 AND property_id=$3 AND photo_id=ANY($4::text[])',
              [t, x.id, property, photos.map((photo) => photo.id)]
            )
          )
        : null;
      const files = new Map<string, CameraFile>();
      const dir = await mkdtemp(join(tmpdir(), 'fsm-camera-'));
      try {
        for (const photo of photos) {
          if (seen?.rows.some((r) => r.photo_id === photo.id && r.photo_version === photo.revision)) continue;
          for (const uri of [photo.original, photo.annotated]) {
            if (!uri || files.has(uri)) continue;
            const { bytes, mimeType } = await port.bytes(uri);
            const path = join(dir, randomUUID());
            await writeFile(path, bytes, { mode: 0o600 });
            const file = await inspectFieldFile({ mimeType }, path);
            files.set(uri, { ...file, mimeType, hash: createHash('sha256').update(bytes).digest() });
          }
        }
        await apply({
          fingerprint,
          remote,
          photos,
          files,
          connection: x.id,
          account: x.external_account,
          mode: x.mode,
          parentId: dest?.id
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    };
    return download;
  }
  if (
    !batch.fingerprint.equals(fingerprint) ||
    batch.connection !== x.id ||
    batch.account !== x.external_account ||
    batch.mode !== x.mode ||
    (knownRemote && knownRemote !== batch.remote) ||
    batch.parentId !== dest?.id
  )
    throw Error('Camera sync destination changed during download.');
  const { remote, photos, files } = batch;
  await db.query(
    `INSERT INTO partner_camera_projects(tenant_id,connection_id,property_id,remote_id,address_fingerprint) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,connection_id,property_id) DO UPDATE SET remote_id=EXCLUDED.remote_id,address_fingerprint=EXCLUDED.address_fingerprint`,
    [t, x.id, property, remote, fingerprint]
  );
  if (!dest) return { project: remote, added: 0, paused: true };
  let added = 0;
  for (const file of photos) if (await recordPhoto(db, c, x, property, file, dest, files)) added++;
  if (photos.length === 10)
    await enqueueCameraDb(db, t, x, property, 'page/' + task + '/' + (page + 1), page + 1);
  await db.query(
    'UPDATE partner_camera_projects SET last_synced_at=now() WHERE tenant_id=$1 AND connection_id=$2 AND property_id=$3',
    [t, x.id, property]
  );
  return { project: remote, added, recordKind: dest.kind, recordId: dest.id };
}
export async function cameraHook(db: PoolClient, c: WorkContext, x: Installed, input: Wire) {
  const e = str(input.event_type),
    p = row(input.payload),
    t = c.actor.tenantId;
  if (!['photo.created', 'photo.updated'].includes(e)) return { ignored: true };
  if (String(p.company_id) !== x.external_account)
    return forbidden('The CompanyCam organization does not match the installation.');
  const project = String(p.project_id ?? ''),
    photoId = String(p.id ?? '');
  if (!project || !photoId) return bad('Missing CompanyCam photo or project reference.');
  capability(db, c, x, 'photos:sync', { resource: 'clients', action: 'read', id: x.id });
  const links = (
    await db.query(
      'SELECT property_id FROM partner_camera_projects WHERE tenant_id=$1 AND connection_id=$2 AND remote_id=$3',
      [t, x.id, project],
    )
  ).rows;
  for (const l of links)
    await enqueueCameraDb(
      db,
      t,
      x,
      l.property_id,
      'event/' +
        l.property_id +
        '/' +
        photoId +
        '/' +
        hash(JSON.stringify([p.updated_at, p.hash, e])).toString('hex'),
    );
  return { accepted: true, properties: links.length };
}
export async function cameraView(db: PoolClient, c: WorkContext, jobId?: string) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'companycam');
  capability(db, c, x, 'photos:sync', { resource: 'clients', action: 'read', id: x.id });
  if (jobId && grantedScope(c.policy.grants, 'jobs', 'read') !== 'all')
    return forbidden('Job files are outside the sponsor scope.');
  const projects = (
    await db.query(
      `SELECT p.id,p.address_line address,p.city,cp.remote_id AS "remoteId",cp.last_synced_at AS "lastSynced" FROM properties p JOIN clients cl ON (cl.tenant_id,cl.id)=(p.tenant_id,p.client_id) LEFT JOIN partner_camera_projects cp ON(cp.tenant_id,cp.property_id)=(p.tenant_id,p.id) AND cp.connection_id=$2 WHERE p.tenant_id=$1 AND p.merged_into IS NULL AND cl.archived_at IS NULL AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM jobs j WHERE j.tenant_id=p.tenant_id AND j.property_id=p.id AND j.id=$3)) ORDER BY p.address_line,p.id LIMIT 200`,
      [t, x.id, jobId ? id(jobId) : null],
    )
  ).rows;
  const readable =
    grantedScope(c.policy.grants, 'notes', 'read') === 'all'
      ? (['job', 'quote', 'request'] as const).filter(
          (kind) =>
            grantedScope(
              c.policy.grants,
              kind === 'job' ? 'jobs' : kind === 'quote' ? 'quotes' : 'requests',
              'read',
            ) === 'all',
        )
      : [];
  const files = (
    await db.query(
      `SELECT f.photo_id id,f.captured_at "capturedAt",f.caption,g.parent_kind kind,g.parent_id AS "parentId",f.original_id AS original,f.annotated_id AS annotated,ST_Y(f.capture_position::geometry) latitude,ST_X(f.capture_position::geometry) longitude FROM partner_camera_files f JOIN partner_camera_groups g ON(g.tenant_id,g.connection_id,g.note_id)=(f.tenant_id,f.connection_id,f.note_id) WHERE f.tenant_id=$1 AND f.connection_id=$2 AND g.parent_kind=ANY($4::text[]) AND ($3::uuid IS NULL OR (g.parent_kind='job' AND g.parent_id=$3)) ORDER BY f.captured_at DESC,f.photo_id LIMIT 100`,
      [t, x.id, jobId ?? null, readable],
    )
  ).rows;
  return { projects, files };
}
