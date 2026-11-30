import type { Pool, PoolClient } from 'pg';
import { authorize, type Grant } from '../../../packages/policy/src/index.ts';
import {
  mediaEmbeddings,
  embeddingDimensions,
  type MediaEmbeddings
} from '../../../packages/connectors/src/media-embeddings.ts';
import {
  libraryOrigin,
  authorizeLibraryOrigin,
  libraryPhotoInput
} from '../../../packages/domains/src/media-library.ts';
import {
  memberPolicyColumns,
  policyFromMemberRow,
  type LiveRow
} from '../../../packages/domains/src/member-policy.ts';
import { fail } from '../../../packages/domains/src/field-records-access.ts';
interface Lease {
  id: string;
  asset_id: string;
  origin_key: string;
  requested_by: string;
  lease_id: string;
  attempts: number;
  model_revision: string;
}
async function transaction<R>(pool: Pool, t: string, work: (db: PoolClient) => Promise<R>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE fsm_worker_runtime');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const out = await work(db);
    await db.query('COMMIT');
    return out;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
async function claim(db: PoolClient, t: string, revision: string) {
  // Original uploads have a stored author. Older unindexed photos can also
  // receive a sponsor when an authorized member browses the client's files.
  await db.query(
    `INSERT INTO media_index_jobs(tenant_id,asset_id,model_revision,state,requested_by,origin_key)
 SELECT o.tenant_id,o.asset_id,$2,'queued',m.id,o.origin_key FROM fsm.library_origins o
 JOIN media_assets a ON(a.tenant_id,a.id)=(o.tenant_id,o.asset_id)
 JOIN members m ON(m.tenant_id,m.id)=(o.tenant_id,coalesce(a.created_by,o.source_author))
 WHERE o.tenant_id=$1 AND m.state='active' AND a.scan_state='ready' AND a.mime_type IN('image/jpeg','image/png','image/webp','image/heif','image/heic')
 AND NOT EXISTS(SELECT FROM media_index_jobs j WHERE(j.tenant_id,j.asset_id,j.model_revision)=(o.tenant_id,o.asset_id,$2))
 ORDER BY a.created_at,o.origin_key LIMIT 1 ON CONFLICT DO NOTHING`,
    [t, revision]
  );
  await db.query(
    `UPDATE media_index_jobs SET state='failed',lease_id=NULL,leased_until=NULL,last_error='lease_exhausted'
 WHERE tenant_id=$1 AND model_revision=$2 AND attempts=6 AND state='leased' AND leased_until<=now()`,
    [t, revision]
  );
  return (
    await db.query<Lease>(
      `WITH next AS (SELECT tenant_id,id FROM media_index_jobs WHERE tenant_id=$1 AND model_revision=$2 AND attempts<6
 AND ((state='queued' AND due_at<=now()) OR(state='leased' AND leased_until<=now())) ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
 UPDATE media_index_jobs j SET state='leased',lease_id=gen_random_uuid(),leased_until=now()+interval '2 minutes',attempts=j.attempts+1
 FROM next WHERE(j.tenant_id,j.id)=(next.tenant_id,next.id) RETURNING j.*`,
      [t, revision]
    )
  ).rows[0];
}
async function authorized(db: PoolClient, t: string, lease: Lease) {
  const live = (
    await db.query<LiveRow>(
      `SELECT statement_timestamp() AS "asOf",statement_timestamp()+interval '2 minutes' AS "expiresAt",${memberPolicyColumns}
 FROM tenants t JOIN members m ON m.tenant_id=t.id WHERE t.id=$1 AND m.id=$2 AND m.state='active'`,
      [t, lease.requested_by]
    )
  ).rows[0];
  if (!live || live.access !== 'open') fail('FORBIDDEN', 'File author unavailable.');
  const policy = {
    ...policyFromMemberRow(live, t, lease.requested_by, 'authenticated_service', false),
    transaction: db
  };
  const r = await libraryOrigin(db, t, lease.asset_id, lease.origin_key, lease.model_revision);
  const b = await authorizeLibraryOrigin(
    db,
    { actor: { tenantId: t, memberId: lease.requested_by, roleKey: live.role }, policy },
    r,
    'AP-107'
  );
  const grants = (
    await db.query<Grant>(
      `SELECT capability AS resource,action,'all' AS scope,'allow' AS effect FROM principal_capabilities WHERE principal='worker' AND capability='media' AND action='read'`
    )
  ).rows;
  const decision = authorize(
    {
      ...policy,
      grants,
      principal: {
        kind: 'worker',
        id: 'media-indexer',
        tenantId: t,
        active: true,
        expiresAt: policy.principal.expiresAt,
        featureScopes: ['AP-107'],
        targetIds: [b.source.target.id],
        authorizer: { memberId: lease.requested_by, active: true, role: live.role, grants: policy.grants }
      },
      evidence: {
        ...b.evidence,
        worker: {
          tenantId: t,
          eventId: lease.id,
          featureId: 'AP-107',
          targetId: b.source.target.id,
          initiatorActive: true,
          duplicate: false
        }
      }
    },
    { featureId: 'AP-107', surface: 'worker', operation: 'read', target: b.source.target }
  );
  if (!decision.allowed) fail('FORBIDDEN', 'Indexing service unavailable for this record.');
  return r;
}
export async function drainMediaIndex(pool: Pool, t: string, adapter: MediaEmbeddings = mediaEmbeddings()) {
  const lease = await transaction(pool, t, (db) => claim(db, t, adapter.revision));
  if (!lease) return false;
  try {
    const input = await transaction(pool, t, async (db) =>
      libraryPhotoInput(db, t, await authorized(db, t, lease))
    );
    const vector = await adapter.embedPhoto(t, input);
    if (
      vector.length !== embeddingDimensions ||
      vector.some((v) => !Number.isFinite(v)) ||
      !vector.some((v) => v !== 0)
    )
      throw new Error('Invalid image embedding');
    await transaction(pool, t, async (db) => {
      if (
        !(
          await db.query(
            "SELECT FROM media_index_jobs WHERE tenant_id=$1 AND id=$2 AND lease_id=$3 AND state='leased' FOR UPDATE",
            [t, lease.id, lease.lease_id]
          )
        ).rowCount
      )
        return;
      await authorized(db, t, lease);
      await db.query(
        `INSERT INTO media_embeddings(tenant_id,asset_id,model_revision,embedding,indexed_at) VALUES($1,$2,$3,$4::vector,now()) ON CONFLICT(tenant_id,asset_id,model_revision) DO NOTHING`,
        [t, lease.asset_id, adapter.revision, JSON.stringify(vector)]
      );
      await db.query(
        "UPDATE media_index_jobs SET state='ready',lease_id=NULL,leased_until=NULL,last_error=NULL WHERE tenant_id=$1 AND id=$2 AND lease_id=$3",
        [t, lease.id, lease.lease_id]
      );
    });
  } catch (e) {
    const unavailable = ['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code);
    await transaction(pool, t, (db) =>
      db.query(
        `UPDATE media_index_jobs SET state=CASE WHEN $4 OR attempts>=6 THEN 'failed' ELSE 'queued' END,
   lease_id=NULL,leased_until=NULL,last_error=$5,due_at=now()+make_interval(secs=>10*power(2,attempts)::integer)
   WHERE tenant_id=$1 AND id=$2 AND lease_id=$3`,
        [t, lease.id, lease.lease_id, unavailable, unavailable ? 'source_unavailable' : 'index_failed']
      )
    );
  }
  return true;
}
