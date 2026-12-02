import type {
  DayVisit,
  FieldAck,
  FieldCommand,
  FieldCommandBody,
  FieldSnapshot,
} from '../../contracts/src/field-offline.ts';
type SqlValue = string | number | null;
export interface LocalSql {
  exec(sql: string): Promise<void>;
  run(sql: string, ...args: SqlValue[]): Promise<void>;
  all<T>(sql: string, ...args: SqlValue[]): Promise<T[]>;
}
export interface StoredPhoto {
  hash: string;
  size: number;
  name: string;
  mimeType: string;
}
export interface PhotoSpool {
  release?(hash: string): void;
  store(p: StoredPhoto): Promise<void>;
  remove(hash: string): Promise<void>;
  keys(): Promise<string[]>;
}
export class SyncIssue extends Error {
  code: string;
  constructor(code: string, msg: string) {
    super(msg);
    this.code = code;
  }
}
export function onlineOnly<T>(active: () => boolean, run: () => Promise<T>) {
  if (!active()) throw new SyncIssue('OFFLINE', 'This action requires an internet connection.');
  return run();
}
export interface OfflineTransport {
  send(c: FieldCommand): Promise<FieldAck>;
  upload(
    visit: string,
    purpose: 'note' | 'checklist',
    photo: StoredPhoto,
    commandId: string,
  ): Promise<string>;
}
export type QueueEntry = {
  sequence: number;
  id: string;
  visitId: string;
  version: number;
  kind: FieldCommandBody['kind'];
  body: FieldCommandBody;
  status: 'pending' | 'sending' | 'retry' | 'conflict' | 'done' | 'superseded';
  attempts: number;
  error: string | null;
  nextAttempt: number;
  photoHashes: string[];
  result: FieldAck | null;
};
/** Overlay unacknowledged device commands on the most recently confirmed visit timer. */
export function currentVisitTimer(visit: DayVisit, operations: QueueEntry[]) {
  let active = visit.activeTimerId ?? null;
  for (const entry of operations) {
    if (entry.visitId !== visit.id) continue;
    // Replay stops at the first rejected command for this visit.
    if (entry.status === 'conflict') break;
    if (entry.status === 'superseded' || entry.status === 'done' || entry.body.kind !== 'timer_event')
      continue;
    if (entry.body.action === 'start') active = entry.body.timerId;
    else if (active === entry.body.timerId) active = null;
  }
  return active;
}
export function visitMedia(v: DayVisit) {
  return [
    ...new Map(
      [
        ...(v.notes ?? []).flatMap((n) => n.assets ?? []),
        ...v.checklists.flatMap((c) => c.questions.flatMap((q) => q.assets ?? [])),
      ].map((a) => [a.id, a]),
    ).values(),
  ];
}
function matchesCompletedVisitClock(visit: DayVisit, body: FieldCommandBody) {
  return (
    visit.completed &&
    visit.allowTimer &&
    body.kind === 'timer_event' &&
    body.action === 'stop' &&
    body.timerId === visit.activeTimerId
  );
}
// Keep recent reconciled activity for the queue display. Outstanding work is never evicted.
export const recentHistoryLimit = 128;
export const previewBudget = 16 * 1024 * 1024;
export const mediaBudget = 500000000;
const schema = `PRAGMA foreign_keys=ON;
 PRAGMA busy_timeout=3000;
 CREATE TABLE IF NOT EXISTS installation(k TEXT PRIMARY KEY,v TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS local_snapshot(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS field_ops(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,visit_id TEXT NOT NULL,
    version INTEGER NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,error TEXT,next_attempt INTEGER NOT NULL DEFAULT 0,result TEXT);
 CREATE TABLE IF NOT EXISTS spool_files(hash TEXT PRIMARY KEY,length INTEGER NOT NULL CHECK(length BETWEEN 1 AND 500000000),name TEXT NOT NULL,mime TEXT NOT NULL);
 CREATE TRIGGER IF NOT EXISTS enforce_spool_size BEFORE INSERT ON spool_files WHEN (SELECT coalesce(sum(length),0) FROM spool_files WHERE hash<>NEW.hash)+NEW.length>500000000 BEGIN SELECT RAISE(ABORT,'Device attachment cache limit reached');END;
 CREATE TABLE IF NOT EXISTS op_photos(id TEXT NOT NULL REFERENCES field_ops(id),hash TEXT NOT NULL REFERENCES spool_files(hash),PRIMARY KEY(id,hash));
 CREATE TABLE IF NOT EXISTS remote_photos(visit_id TEXT NOT NULL,hash TEXT NOT NULL,purpose TEXT NOT NULL,upload_id TEXT NOT NULL,asset_id TEXT,PRIMARY KEY(visit_id,hash,purpose));
 CREATE TABLE IF NOT EXISTS visit_drafts(visit_id TEXT PRIMARY KEY,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS draft_files(visit_id TEXT NOT NULL REFERENCES visit_drafts(visit_id) ON DELETE CASCADE,hash TEXT NOT NULL REFERENCES spool_files(hash),PRIMARY KEY(visit_id,hash));
 CREATE TABLE IF NOT EXISTS visit_previews(visit_id TEXT NOT NULL,asset_id TEXT NOT NULL,uri TEXT NOT NULL,PRIMARY KEY(visit_id,asset_id));
 CREATE INDEX IF NOT EXISTS field_visit_sequence ON field_ops(visit_id,sequence);
 CREATE INDEX IF NOT EXISTS checklist_receipts ON field_ops(json_extract(result,'$.resourceId'),sequence) WHERE status='done';
 CREATE INDEX IF NOT EXISTS queue_read ON field_ops(status,next_attempt,sequence);`;
export function dayAt(date: Date, timezone: string) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  return ['year', 'month', 'day'].map((n) => p.find((t) => t.type === n)?.value).join('-');
}
// Snapshots created by older app versions have millisecond precision.
function snapshotTime(utc: string) {
  return utc.replace(/Z$/, '').padEnd(26, '0');
}
interface OpsRow {
  sequence: number;
  id: string;
  visit_id: string;
  version: number;
  body: string;
  status: QueueEntry['status'];
  attempts: number;
  error: string | null;
  next_attempt: number;
  result: string | null;
  photos: string;
}
export class FieldDayStore {
  private lock: Promise<unknown> = Promise.resolve();
  private flight: Promise<void> | null = null;
  private sql: LocalSql;
  private spool: PhotoSpool;
  private uuid: () => string;
  private clock: () => Date;
  constructor(
    sql: LocalSql,
    spool: PhotoSpool,
    uuid: () => string,
    clock: () => Date = () => new Date(),
  ) {
    this.sql = sql;
    this.spool = spool;
    this.uuid = uuid;
    this.clock = clock;
  }
  private serialize<T>(fn: () => Promise<T>) {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => {});
    return next;
  }
  private tx<T>(fn: () => Promise<T>) {
    return this.serialize(async () => {
      await this.sql.exec('BEGIN IMMEDIATE');
      try {
        const r = await fn();
        await this.sql.exec('COMMIT');
        return r;
      } catch (e) {
        await this.sql.exec('ROLLBACK');
        throw e;
      }
    });
  }
  async open() {
    await this.sql.exec(schema);
    // Earlier clients could record retry after an acknowledged write if file cleanup failed.
    await this.sql.run(`UPDATE field_ops SET status='done',error=NULL,next_attempt=0
      WHERE status IN ('retry','sending') AND json_extract(result,'$.operationId')=id
      AND json_extract(result,'$.kind')=json_extract(body,'$.kind')`);
    await this.sql.run("UPDATE field_ops SET status='retry',next_attempt=0 WHERE status='sending'");
    await this.tx(async () => {
      await this.sql.run(
        "DELETE FROM op_photos WHERE id IN (SELECT id FROM field_ops WHERE status IN ('done','superseded'))",
      );
      await this.dropUnreferencedFiles();
      await this.pruneHistory();
    });
    await this.cleanup();
  }
  async revokeReadCache() {
    await this.tx(async () => {
      await this.sql.run('DELETE FROM local_snapshot');
      await this.sql.run('DELETE FROM visit_previews');
      await this.sql.run('DELETE FROM visit_drafts');
      await this.dropUnreferencedFiles();
    });
    await this.cleanup();
  }
  // Store navigation with the already tenant/member-specific database, including offline restarts.
  async preference(key: 'tab' | 'search') {
    return (await this.sql.all<{ v: string }>('SELECT v FROM installation WHERE k=?', key))[0]?.v ?? '';
  }
  setPreference(key: 'tab' | 'search', value: string) {
    return this.tx(() => this.sql.run('INSERT OR REPLACE INTO installation VALUES(?,?)', key, value));
  }
  async draft(visitId: string) {
    await this.lock;
    const body =
      (
        await this.sql.all<{ body: string }>('SELECT body FROM visit_drafts WHERE visit_id=?', visitId)
      )[0]?.body ?? '';
    const files = await this.sql.all<StoredPhoto>(
      'SELECT s.hash,s.length size,s.mime mimeType,s.name FROM draft_files d JOIN spool_files s ON d.hash=s.hash WHERE d.visit_id=?',
      visitId,
    );
    return { body, files: files.map((p) => ({ ...p })) };
  }
  async saveDraft(visitId: string, body: string, photo?: StoredPhoto) {
    await this.tx(async () => {
      const v = (await this.snapshot())?.visits.find((v) => v.id === visitId);
      if (!v?.allowNotes || v.completed || dayAt(this.clock(), v.timezone) !== v.localDay)
        throw new Error('This visit is unavailable.');
      await this.sql.run(
        'INSERT INTO visit_drafts VALUES(?,?) ON CONFLICT(visit_id) DO UPDATE SET body=excluded.body',
        visitId,
        body,
      );
      if (photo) {
        await this.retainPhoto(photo);
        await this.sql.run('INSERT OR IGNORE INTO draft_files VALUES(?,?)', visitId, photo.hash);
      }
    });
    if (photo) this.spool.release?.(photo.hash);
  }
  private async retainPhoto(p: StoredPhoto) {
    if (!/^[a-f0-9]{64}$/.test(p.hash) || !Number.isSafeInteger(p.size) || p.size < 1)
      throw new Error('Invalid photo.');
    if ((await this.sql.all('SELECT hash FROM spool_files WHERE hash=?', p.hash)).length) return;
    // Prioritize queued/draft originals over optional remote previews at the device limit.
    if ((await this.cacheUsage()) + p.size > mediaBudget)
      await this.sql.run('DELETE FROM visit_previews');
    await this.sql.run('INSERT INTO spool_files VALUES(?,?,?,?)', p.hash, p.size, p.name, p.mimeType);
    await this.spool.store(p);
  }
  async previewUris(visitId: string) {
    return Object.fromEntries(
      (
        await this.sql.all<{ asset_id: string; uri: string }>(
          'SELECT asset_id,uri FROM visit_previews WHERE visit_id=?',
          visitId,
        )
      ).map((p) => [p.asset_id, p.uri]),
    );
  }
  private async dropUnreferencedFiles() {
    return this.sql.all<{ hash: string }>(
      'DELETE FROM spool_files WHERE NOT EXISTS(SELECT 1 FROM op_photos p WHERE p.hash=spool_files.hash) AND NOT EXISTS(SELECT 1 FROM draft_files d WHERE d.hash=spool_files.hash) RETURNING hash',
    );
  }
  async cachePreview(visitId: string, assetId: string, uri: string) {
    return this.tx(async () => {
      const v = (await this.snapshot())?.visits.find((v) => v.id === visitId);
      if (
        !v ||
        !visitMedia(v).some((a) => a.id === assetId) ||
        !/^data:image\/jpeg;base64,[a-z0-9+/=]+$/i.test(uri) ||
        uri.length > 512 * 1024
      )
        return false;
      if (
        (
          await this.sql.all(
            'SELECT 1 FROM visit_previews WHERE visit_id=? AND asset_id=?',
            visitId,
            assetId,
          )
        ).length
      )
        return true;
      const used = (
        await this.sql.all<{ n: number }>('SELECT coalesce(sum(length(uri)),0) n FROM visit_previews')
      )[0].n;
      if (used + uri.length > previewBudget || (await this.cacheUsage()) + uri.length > mediaBudget)
        return false;
      await this.sql.run('INSERT INTO visit_previews VALUES(?,?,?)', visitId, assetId, uri);
      return true;
    });
  }
  private async pruneHistory() {
    // Preserve timer overlays until an authoritative snapshot includes their receipt and
    // checklist revisions while a later local submission still depends on that checklist.
    await this.sql.run(
      `WITH visits AS (
         SELECT v.value data, json_extract(v.value,'$.id') id,
           substr(rtrim(json_extract(s.data,'$.asOf'),'Z')||'000000',1,26) as_of
         FROM local_snapshot s,json_each(s.data,'$.visits') v
       ), forms AS (
         SELECT json_extract(c.value,'$.id') id,json_extract(c.value,'$.revision') revision
         FROM visits v,json_each(v.data,'$.checklists') c
       ), live_receipts AS (
         SELECT o.sequence,o.visit_id,json_extract(o.body,'$.kind') kind,json_extract(o.result,'$.resourceId') resource,
           json_extract(o.result,'$.revision') revision,
           substr(rtrim(json_extract(o.result,'$.appliedAt'),'Z')||'000000',1,26) applied
         FROM field_ops o WHERE o.status='done'
       ), keep AS (
         SELECT max(o.sequence) seq FROM live_receipts o JOIN visits v ON v.id=o.visit_id
           WHERE o.kind IN ('timer_event','complete_visit') AND o.applied>v.as_of GROUP BY o.visit_id,o.kind
         UNION SELECT max(o.sequence) FROM live_receipts o LEFT JOIN forms f ON f.id=o.resource
           WHERE o.kind='save_checklist' AND (o.revision>f.revision OR EXISTS(
             SELECT 1 FROM field_ops p WHERE p.status NOT IN ('done','superseded') AND json_extract(p.body,'$.instanceId')=o.resource))
           GROUP BY o.resource
       )
       DELETE FROM field_ops WHERE status IN ('done','superseded')
         AND sequence < coalesce((SELECT min(sequence) FROM (SELECT sequence FROM field_ops WHERE status IN ('done','superseded') ORDER BY sequence DESC LIMIT ?)),0)
         AND sequence NOT IN (SELECT seq FROM keep)`,
      recentHistoryLimit,
    );
    await this.sql
      .run(`DELETE FROM remote_photos WHERE NOT EXISTS(SELECT 1 FROM op_photos p JOIN field_ops o ON p.id=o.id WHERE o.visit_id=remote_photos.visit_id AND p.hash=remote_photos.hash)
      AND NOT EXISTS(SELECT 1 FROM field_ops o,json_tree(o.body,'$.answers') a WHERE o.visit_id=remote_photos.visit_id AND o.status!='superseded' AND a.atom='local:'||remote_photos.hash)`);
  }
  async installKey() {
    return this.tx(async () => {
      await this.sql.run("INSERT OR IGNORE INTO installation VALUES('install',?)", this.uuid());
      return (await this.sql.all<{ v: string }>("SELECT v FROM installation WHERE k='install'"))[0].v;
    });
  }
  async saveSnapshot(snapshot: FieldSnapshot) {
    const lostFiles = await this.tx(async () => {
      const old = await this.snapshot();
      if (
        old &&
        (snapshot.tenantId !== old.tenantId ||
          snapshot.memberId !== old.memberId ||
          snapshot.deviceId !== old.deviceId)
      )
        throw new Error('Snapshot belongs to another device or staff account.');
      if (old && snapshotTime(snapshot.asOf) < snapshotTime(old.asOf)) return;
      await this.sql.run('INSERT OR REPLACE INTO local_snapshot VALUES(1,?)', JSON.stringify(snapshot));
      const ids = snapshot.visits.filter((v) => v.allowNotes && !v.completed).map((v) => v.id);
      await this.sql.run(
        'DELETE FROM visit_drafts WHERE visit_id NOT IN (SELECT value FROM json_each(?))',
        JSON.stringify(ids),
      );
      const visible = snapshot.visits.flatMap((v) => visitMedia(v).map((a) => [v.id, a.id]));
      await this.sql.run(
        `DELETE FROM visit_previews WHERE NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=visit_id AND json_extract(j.value,'$[1]')=asset_id)`,
        JSON.stringify(visible),
      );
      const removed = await this.dropUnreferencedFiles();
      await this.pruneHistory();
      return removed.length;
    });
    if (lostFiles) await this.cleanup();
  }
  async snapshot() {
    const r = await this.sql.all<{ data: string }>('SELECT data FROM local_snapshot WHERE id=1');
    if (!r.length) return null;
    const snap = JSON.parse(r[0].data) as FieldSnapshot;
    // Retain confirmed timer state when the post-sync refresh fails or arrives out of order.
    // A more recent server snapshot takes precedence, including stops from a different device.
    const since = snapshotTime(snap.asOf);
    const timers = await this.sql.all<{ visitId: string; body: string }>(
      `SELECT visit_id AS visitId,body FROM field_ops WHERE status='done'
       AND json_extract(body,'$.kind') IN ('timer_event','complete_visit')
       AND substr(rtrim(json_extract(result,'$.appliedAt'),'Z')||'000000',1,26)>? ORDER BY sequence`,
      since,
    );
    for (const op of timers) {
      const visit = snap.visits.find((v) => v.id === op.visitId);
      const body = JSON.parse(op.body) as FieldCommandBody;
      if (visit && body.kind === 'timer_event') {
        if (body.action === 'start') visit.activeTimerId = body.timerId;
        else visit.activeTimerId = null;
      } else if (visit && body.kind === 'complete_visit') {
        visit.completed = true;
        visit.allowNotes = false;
        visit.allowComplete = false;
      }
    }
    return snap;
  }
  async queue(activeOnly = false): Promise<QueueEntry[]> {
    const r = await this.sql.all<OpsRow>(
      `SELECT o.*,coalesce((SELECT json_group_array(hash) FROM op_photos p WHERE p.id=o.id),'[]') photos FROM field_ops o ${activeOnly ? "WHERE status NOT IN ('done','superseded')" : ''} ORDER BY sequence`,
    );
    return r.map((v) => {
      const body = JSON.parse(v.body) as FieldCommandBody;
      return {
        sequence: v.sequence,
        id: v.id,
        visitId: v.visit_id,
        version: v.version,
        kind: body.kind,
        body,
        status: v.status,
        attempts: v.attempts,
        error: v.error,
        nextAttempt: v.next_attempt,
        photoHashes: JSON.parse(v.photos),
        result: v.result ? (JSON.parse(v.result) as FieldAck) : null,
      };
    });
  }
  async cacheUsage() {
    return Number(
      (
        await this.sql.all<{ size: number }>(
          'SELECT (SELECT coalesce(sum(length),0) FROM spool_files)+(SELECT coalesce(sum(length(uri)),0) FROM visit_previews) size',
        )
      )[0].size,
    );
  }
  async enqueue(visitId: string, body: FieldCommandBody, photos: StoredPhoto[] = []) {
    return this.tx(async () => {
      const snap = await this.snapshot(),
        v = snap?.visits.find((x) => x.id === visitId);
      if (!v || dayAt(this.clock(), v.timezone) !== v.localDay)
        throw new Error('Open today’s assigned visit online before recording work.');
      const old = (await this.queue()).filter((o) => o.visitId === visitId && o.status !== 'superseded');
      if (
        (v.completed || old.some((o) => o.kind === 'complete_visit')) &&
        !matchesCompletedVisitClock(v, body)
      )
        throw new Error('The visit already has a completion recorded.');
      if (body.kind === 'add_note' && (!v.allowNotes || (!body.body.trim() && !photos.length)))
        throw new Error('Enter a note or attach a photo.');
      if (body.kind === 'timer_event') {
        if (!v.allowTimer) throw new Error('Timers are unavailable.');
        const current = currentVisitTimer(v, old);
        if (body.action === 'stop' && current !== body.timerId)
          throw new Error('Timer state has changed.');
        if (body.action === 'start') {
          const operations = await this.queue();
          if (snap?.visits.some((visit) => currentVisitTimer(visit, operations)))
            throw new Error('Stop the running timer first.');
        }
      }
      if (body.kind === 'complete_visit' && currentVisitTimer(v, old))
        throw new Error('Stop the running timer first.');
      if (body.kind === 'complete_visit' && !v.allowComplete)
        throw new Error('Visit completion is unavailable.');
      if (body.kind === 'save_checklist' && !v.checklists.some((f) => f.id === body.instanceId))
        throw new Error('This form is unavailable on the cached visit.');
      const id = this.uuid();
      await this.sql.run(
        'INSERT INTO field_ops(id,visit_id,version,body) VALUES(?,?,?,?)',
        id,
        v.id,
        v.version,
        JSON.stringify(body),
      );
      for (const p of new Map(photos.map((file) => [file.hash, file])).values()) {
        await this.retainPhoto(p);
        await this.sql.run('INSERT INTO op_photos VALUES(?,?)', id, p.hash);
      }
      if (body.kind === 'add_note') {
        await this.sql.run(
          `DELETE FROM visit_drafts WHERE visit_id=? AND body=? AND NOT EXISTS(
          SELECT 1 FROM draft_files d WHERE d.visit_id=visit_drafts.visit_id
          AND NOT EXISTS(SELECT 1 FROM op_photos o WHERE o.id=? AND o.hash=d.hash))`,
          visitId,
          body.body,
          id,
        );
        await this.dropUnreferencedFiles();
      }
      return id;
    })
      .then((id) => {
        for (const file of photos) this.spool.release?.(file.hash);
        return id;
      })
      .catch(async (e) => {
        await this.cleanup();
        throw e;
      });
  }
  private async cleanup() {
    return this.serialize(async () => {
      const keep = new Set(
        (await this.sql.all<{ hash: string }>('SELECT hash FROM spool_files')).map((p) => p.hash),
      );
      for (const f of await this.spool.keys()) if (!keep.has(f)) await this.spool.remove(f);
    });
  }
  async sync(remote: OfflineTransport, online: () => boolean, force = false) {
    if (!online()) throw new SyncIssue('OFFLINE', 'Reconnect to sync field work.');
    if (this.flight) return this.flight;
    this.flight = this.replay(remote, online, force).finally(() => {
      this.flight = null;
    });
    return this.flight;
  }
  private async replay(remote: OfflineTransport, online: () => boolean, force: boolean) {
    const snap = await this.snapshot();
    if (!snap) return;
    const blocked = new Set<string>();
    for (const op of await this.queue(true)) {
      if (op.status === 'done' || op.status === 'superseded') continue;
      if (op.status === 'conflict' || (!force && op.nextAttempt > this.clock().getTime())) {
        blocked.add(op.visitId);
        continue;
      }
      if (!online()) break;
      if (blocked.has(op.visitId)) continue;
      await this.tx(() =>
        this.sql.run("UPDATE field_ops SET status='sending',attempts=attempts+1 WHERE id=?", op.id),
      );
      try {
        let body = JSON.parse(JSON.stringify(op.body)) as FieldCommandBody;
        const uploaded = new Map<string, string>();
        for (const hash of op.photoHashes) {
          const purpose = op.kind === 'save_checklist' ? 'checklist' : 'note';
          const record = await this.sql.all<{
            hash: string;
            size: number;
            name: string;
            mimeType: string;
          }>('SELECT hash,length size,name,mime mimeType FROM spool_files WHERE hash=?', hash);
          await this.tx(() =>
            this.sql.run(
              'INSERT OR IGNORE INTO remote_photos(visit_id,hash,purpose,upload_id) VALUES(?,?,?,?)',
              op.visitId,
              hash,
              purpose,
              this.uuid(),
            ),
          );
          const ref = (
            await this.sql.all<{ upload_id: string; asset_id: string | null }>(
              'SELECT upload_id,asset_id FROM remote_photos WHERE visit_id=? AND hash=? AND purpose=?',
              op.visitId,
              hash,
              purpose,
            )
          )[0];
          const asset =
            ref.asset_id ?? (await remote.upload(op.visitId, purpose, record[0], ref.upload_id));
          uploaded.set(hash, asset);
          await this.tx(() =>
            this.sql.run(
              'UPDATE remote_photos SET asset_id=? WHERE visit_id=? AND hash=? AND purpose=?',
              asset,
              op.visitId,
              hash,
              purpose,
            ),
          );
        }
        if (body.kind === 'add_note')
          body = { ...body, assetIds: [...new Set([...body.assetIds, ...uploaded.values()])] };
        if (body.kind === 'save_checklist') {
          const instanceId = body.instanceId;
          const previous = (
            await this.sql.all<{ revision: number }>(
              `SELECT json_extract(result,'$.revision') revision FROM field_ops WHERE status='done' AND json_extract(result,'$.resourceId')=? AND sequence<? ORDER BY sequence DESC LIMIT 1`,
              instanceId,
              op.sequence,
            )
          )[0];
          const remoteFiles = await this.sql.all<{ hash: string; asset_id: string }>(
            "SELECT hash,asset_id FROM remote_photos WHERE visit_id=? AND purpose='checklist' AND asset_id IS NOT NULL",
            op.visitId,
          );
          for (const file of remoteFiles) uploaded.set(file.hash, file.asset_id);
          const resolved = (value: unknown) => {
            if (typeof value !== 'string' || !value.startsWith('local:')) return value;
            const asset = uploaded.get(value.slice(6));
            if (!asset)
              throw new SyncIssue(
                'CONFLICT',
                'A selected photo is unavailable. Review the checklist before replay.',
              );
            return asset;
          };
          body = {
            ...body,
            expectedRevision: Math.max(body.expectedRevision, previous?.revision ?? 0),
            answers: body.answers.map((a) => ({
              ...a,
              value: Array.isArray(a.value) ? a.value.map(resolved) : a.value,
            })),
          };
        }
        if (!online()) throw new SyncIssue('OFFLINE', 'Connection interrupted.');
        const ack = await remote.send({
          deviceId: snap.deviceId,
          baseVersion: op.version,
          operationId: op.id,
          visitId: op.visitId,
          body,
        });
        if (ack.operationId !== op.id) throw new Error('Invalid sync acknowledgement.');
        await this.tx(async () => {
          await this.sql.run(
            "UPDATE field_ops SET status='done',result=?,error=NULL,next_attempt=0 WHERE id=?",
            JSON.stringify(ack),
            op.id,
          );
          await this.releaseOperationPhotos(op.id);
        });
      } catch (e) {
        const conflict =
          e instanceof SyncIssue &&
          ['CONFLICT', 'FORBIDDEN', 'NOT_FOUND', 'INVALID_INPUT'].includes(e.code);
        blocked.add(op.visitId);
        await this.tx(() =>
          this.sql.run(
            'UPDATE field_ops SET status=?,error=?,next_attempt=? WHERE id=?',
            conflict ? 'conflict' : 'retry',
            e instanceof Error ? e.message : 'Sync failed.',
            this.clock().getTime() + Math.min(60000, 2000 * 2 ** Math.min(op.attempts, 5)),
            op.id,
          ),
        );
      }
    }
    await this.tx(() => this.pruneHistory());
    // A physical cleanup failure may be retried without resending a committed command.
    await this.cleanup();
  }
  async discardConflict(id: string) {
    await this.tx(async () => {
      const rows = await this.sql.all<{ status: string }>('SELECT status FROM field_ops WHERE id=?', id);
      if (rows[0]?.status !== 'conflict') throw new Error('This operation is not awaiting review.');
      await this.sql.run(
        "UPDATE field_ops SET status='superseded',error=NULL,next_attempt=0 WHERE id=?",
        id,
      );
      await this.releaseOperationPhotos(id);
    });
    await this.cleanup();
  }
  private async releaseOperationPhotos(id: string) {
    await this.sql.run('DELETE FROM op_photos WHERE id=?', id);
    await this.dropUnreferencedFiles();
  }
  async rebase(id: string) {
    await this.tx(async () => {
      const op = (await this.queue()).find((o) => o.id === id && o.status === 'conflict');
      if (!op) throw new Error('This operation is not awaiting review.');
      const v = (await this.snapshot())?.visits.find((v) => v.id === op.visitId);
      const b = op.body;
      if (!v || (v.completed && !matchesCompletedVisitClock(v, b)))
        throw new Error('Visit is no longer assigned or already completed.');
      if (b.kind === 'save_checklist') {
        const form = v.checklists.find((f) => f.id === b.instanceId);
        if (!form) throw new Error('The form is no longer assigned.');
        b.expectedRevision = form.revision;
      }
      // Retain local order so completion can never overtake unresolved work.
      const next = this.uuid();
      await this.sql.run('PRAGMA defer_foreign_keys=ON');
      await this.sql.run(
        'UPDATE field_ops SET id=?,version=?,body=?,status=?,attempts=0,error=NULL,next_attempt=0 WHERE id=?',
        next,
        v.version,
        JSON.stringify(b),
        'pending',
        id,
      );
      await this.sql.run('UPDATE op_photos SET id=? WHERE id=?', next, id);
    });
  }
}
