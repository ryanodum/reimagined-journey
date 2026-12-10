import {
  fieldAttachmentLimit,
  fieldNoteLimit,
  fieldNoteLimitMessage,
  fieldNoteTooLong,
} from '../../contracts/src/field-offline.ts';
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
  send(c: FieldCommand, signal?: AbortSignal): Promise<FieldAck>;
  upload(
    visit: string,
    purpose: 'note' | 'checklist',
    photo: StoredPhoto,
    commandId: string,
    signal?: AbortSignal,
  ): Promise<string>;
}
function cancellable<T>(signal: AbortSignal, request: () => Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new SyncIssue('OFFLINE', 'Connection interrupted.'));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve()
      .then(request)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}
export type QueueEntry = {
  jobId?: string;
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
type ClockOperation = { visitId: string; status: QueueEntry['status']; body: FieldCommandBody | null };
export function currentVisitTimer(visit: Pick<DayVisit, 'id' | 'activeTimerId'>, operations: ClockOperation[]) {
  let active = visit.activeTimerId ?? null;
  for (const entry of operations) {
    if (entry.visitId !== visit.id) continue;
    // Replay stops at the first rejected command for this visit.
    if (entry.status === 'conflict') break;
    if (entry.status === 'superseded' || entry.status === 'done' || entry.body?.kind !== 'timer_event')
      continue;
    if (entry.body.action === 'start') active = entry.body.timerId;
    else if (active === entry.body.timerId) active = null;
  }
  return active;
}
function applyConfirmedVisitCommand(visit: Pick<DayVisit, 'activeTimerId' | 'completed' | 'allowNotes' | 'allowComplete'>, body: FieldCommandBody) {
  if (body.kind === 'timer_event') visit.activeTimerId = body.action === 'start' ? body.timerId : null;
  if (body.kind === 'complete_visit') {
    visit.completed = true;
    visit.allowNotes = false;
    visit.allowComplete = false;
  }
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
function matchesCompletedVisitClock(visit: Pick<DayVisit, 'completed' | 'allowTimer' | 'activeTimerId'>, body: FieldCommandBody) {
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
 CREATE TABLE IF NOT EXISTS field_visit_state(
   id TEXT PRIMARY KEY,localDay TEXT NOT NULL,timezone TEXT NOT NULL,version INTEGER NOT NULL,
   completed INTEGER NOT NULL,allowNotes INTEGER NOT NULL,allowTimer INTEGER NOT NULL,allowComplete INTEGER NOT NULL,
   activeTimerId TEXT,checklistIds TEXT NOT NULL,observedAt TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS field_ops(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,visit_id TEXT NOT NULL,
    version INTEGER NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,error TEXT,next_attempt INTEGER NOT NULL DEFAULT 0,result TEXT);
 CREATE TABLE IF NOT EXISTS spool_files(hash TEXT PRIMARY KEY,length INTEGER NOT NULL CHECK(length BETWEEN 1 AND 500000000),name TEXT NOT NULL,mime TEXT NOT NULL);
 CREATE TRIGGER IF NOT EXISTS enforce_spool_size BEFORE INSERT ON spool_files WHEN (SELECT coalesce(sum(length),0) FROM spool_files WHERE hash<>NEW.hash)+NEW.length>500000000 BEGIN SELECT RAISE(ABORT,'Device attachment cache limit reached');END;
 CREATE TABLE IF NOT EXISTS op_photos(id TEXT NOT NULL REFERENCES field_ops(id),hash TEXT NOT NULL REFERENCES spool_files(hash),PRIMARY KEY(id,hash));
 CREATE TABLE IF NOT EXISTS remote_photos(visit_id TEXT NOT NULL,hash TEXT NOT NULL,purpose TEXT NOT NULL,upload_id TEXT NOT NULL,asset_id TEXT,PRIMARY KEY(visit_id,hash,purpose));
 CREATE TABLE IF NOT EXISTS visit_drafts(visit_id TEXT PRIMARY KEY,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS draft_files(visit_id TEXT NOT NULL REFERENCES visit_drafts(visit_id) ON DELETE CASCADE,hash TEXT NOT NULL REFERENCES spool_files(hash),PRIMARY KEY(visit_id,hash));
 CREATE TABLE IF NOT EXISTS draft_captions(visit_id TEXT NOT NULL REFERENCES visit_drafts(visit_id) ON DELETE CASCADE,hash TEXT NOT NULL,caption TEXT NOT NULL,PRIMARY KEY(visit_id,hash));
 CREATE TABLE IF NOT EXISTS checklist_drafts(visit_id TEXT NOT NULL,form_id TEXT NOT NULL,revision INTEGER NOT NULL,answers TEXT NOT NULL,PRIMARY KEY(visit_id,form_id));
 CREATE TABLE IF NOT EXISTS checklist_files(visit_id TEXT NOT NULL,form_id TEXT NOT NULL,hash TEXT NOT NULL REFERENCES spool_files(hash),PRIMARY KEY(visit_id,form_id,hash),FOREIGN KEY(visit_id,form_id) REFERENCES checklist_drafts(visit_id,form_id) ON DELETE CASCADE);
 CREATE TABLE IF NOT EXISTS visit_previews(visit_id TEXT NOT NULL,asset_id TEXT NOT NULL,uri TEXT NOT NULL,PRIMARY KEY(visit_id,asset_id));
 CREATE INDEX IF NOT EXISTS field_photo_references ON op_photos(hash);
 CREATE INDEX IF NOT EXISTS field_draft_photo_references ON draft_files(hash);
 CREATE INDEX IF NOT EXISTS field_completion ON field_ops(visit_id)
   WHERE status!='superseded' AND json_extract(body,'$.kind')='complete_visit';
 CREATE INDEX IF NOT EXISTS field_pending_clock ON field_ops(visit_id,sequence)
   WHERE status='conflict' OR (status IN ('pending','sending','retry') AND json_extract(body,'$.kind')='timer_event');
 CREATE INDEX IF NOT EXISTS field_clock_receipts ON field_ops(visit_id,sequence)
   WHERE status='done' AND json_extract(body,'$.kind') IN ('timer_event','complete_visit');
 CREATE INDEX IF NOT EXISTS field_visit_sequence ON field_ops(visit_id,sequence);
 CREATE INDEX IF NOT EXISTS checklist_receipts ON field_ops(json_extract(result,'$.resourceId'),sequence) WHERE status='done';
 CREATE INDEX IF NOT EXISTS queue_read ON field_ops(status,next_attempt,sequence);`;
// This small projection is regenerated atomically with the authorized snapshot.
const projectVisits = `INSERT INTO field_visit_state
 SELECT json_extract(v.value,'$.id'),json_extract(v.value,'$.localDay'),json_extract(v.value,'$.timezone'),
   json_extract(v.value,'$.version'),json_extract(v.value,'$.completed'),json_extract(v.value,'$.allowNotes'),
   json_extract(v.value,'$.allowTimer'),json_extract(v.value,'$.allowComplete'),json_extract(v.value,'$.activeTimerId'),
   (SELECT json_group_array(json_extract(c.value,'$.id')) FROM json_each(v.value,'$.checklists') c),
   substr(rtrim(json_extract(s.data,'$.asOf'),'Z')||'000000',1,26)
 FROM local_snapshot s,json_each(s.data,'$.visits') v`;
export interface QueuedNoteReview {
  visitId: string;
  version: number;
  notes: { id: string; body: string; files: { name: string; hash: string }[] }[];
}

type VisitState = Pick<DayVisit, 'id' | 'localDay' | 'timezone' | 'version' | 'completed' | 'allowNotes'
  | 'allowTimer' | 'allowComplete' | 'activeTimerId'> & { checklistIds: string; observedAt: string };
type StoredVisitState = Omit<VisitState, 'completed' | 'allowNotes' | 'allowTimer' | 'allowComplete'>
  & { completed: number; allowNotes: number; allowTimer: number; allowComplete: number };

export function withinOfflineWindow(localDay: string, today: string) {
  const age = (Date.parse(today) - Date.parse(localDay)) / 86400000;
  return age >= 0 && age <= 7;
}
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
  stockJob: string | null;
}
export class FieldDayStore {
  private controller?: AbortController;
  cancelSync() { this.controller?.abort(); }
  private signedOut = false;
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
      if (this.signedOut) throw new SyncIssue('UNAUTHENTICATED','Your session has expired. Sign in again.');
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
      // Previous builds accepted oversized drafts into the queue. Preserve their position
      // and attachments, but do not retry a payload the server always rejects.
      await this.sql.run(
        `UPDATE field_ops SET status='conflict',error=?,next_attempt=0
          WHERE status IN ('pending','retry','conflict') AND result IS NULL AND json_extract(body,'$.kind')='add_note'
            AND length(json_extract(body,'$.body'))>?`, fieldNoteLimitMessage, fieldNoteLimit,
      );
      await this.sql.run(
        `UPDATE field_ops SET status='conflict',error='Split this note into groups of 25 attachments.'
        WHERE status IN ('pending','retry','conflict') AND json_extract(body,'$.kind')='add_note' AND
        json_array_length(body,'$.assetIds')+(SELECT count(*) FROM op_photos WHERE id=field_ops.id)>?`,
        fieldAttachmentLimit,
      );
      await this.sql.run(`INSERT OR IGNORE INTO installation
        SELECT 'stock-job:'||o.visit_id,v.value->>'$.jobId' FROM field_ops o,local_snapshot s,json_each(s.data,'$.visits') v
        WHERE v.value->>'$.id'=o.visit_id AND o.status NOT IN ('done','superseded') AND o.body->>'$.kind'='deduct_stock'`);
      // Existing installations may already have a current, offline-only snapshot.
      if (!(await this.sql.all('SELECT 1 FROM field_visit_state LIMIT 1')).length)
        await this.sql.run(projectVisits);
      await this.sql.run(
        "DELETE FROM op_photos WHERE id IN (SELECT id FROM field_ops WHERE status IN ('done','superseded'))",
      );
      await this.dropUnreferencedFiles();
      await this.pruneHistory();
    });
    await this.cleanup();
  }
  unsyncedCount() {
    return this.serialize(
      async () =>
        (
          await this.sql.all<{ count: number }>(
            `SELECT (SELECT count(*) FROM field_ops WHERE status NOT IN ('done','superseded'))
        + (SELECT count(*) FROM checklist_drafts) + (SELECT count(*) FROM visit_drafts d WHERE body<>'' OR EXISTS
          (SELECT 1 FROM draft_files f WHERE f.visit_id=d.visit_id)) AS count`,
          )
        )[0].count,
    );
  }
  async signOut() {
    this.cancelSync();
    this.signedOut = true;
    // Serialize with already-running writes. Stale snapshot responses and sync
    // callbacks cannot repopulate the store after the account has signed out.
    await this.serialize(async () => {
      await this.sql.exec(`PRAGMA secure_delete=ON; BEGIN IMMEDIATE;
        DELETE FROM op_photos; DELETE FROM checklist_drafts; DELETE FROM visit_drafts; DELETE FROM remote_photos;
        DELETE FROM field_ops; DELETE FROM spool_files; DELETE FROM visit_previews;
        DELETE FROM local_snapshot; DELETE FROM field_visit_state; DELETE FROM installation; COMMIT;`);
      for (const key of await this.spool.keys()) await this.spool.remove(key);
    });
  }
  async revokeReadCache() {
    await this.tx(async () => {
      await this.sql.run('DELETE FROM local_snapshot');
      await this.sql.run('DELETE FROM field_visit_state');
      await this.sql.run('DELETE FROM visit_previews');
      await this.sql.run('DELETE FROM visit_drafts');
      await this.sql.run('DELETE FROM checklist_drafts');
      await this.dropUnreferencedFiles();
    });
    await this.cleanup();
  }
  // Store navigation with the already tenant/member-specific database, including offline restarts.
  async preference(key: 'tab' | 'search' | 'treatment.choices' | `terminal:${string}`) {
    return (await this.sql.all<{ v: string }>('SELECT v FROM installation WHERE k=?', key))[0]?.v ?? '';
  }
  setPreference(key: 'tab' | 'search' | 'treatment.choices' | `terminal:${string}`,  value: string) {
    return this.tx(() => this.sql.run('INSERT OR REPLACE INTO installation VALUES(?,?)', key, value));
  }
  async reserveTerminal(visitId: string, invoiceId: string, serverKey?: string) {
    return this.tx(async () => {
      const slot = `terminal:${invoiceId}` as const;
      const raw = await this.preference(slot);
      const saved = raw ? JSON.parse(raw) : null;
      const commandId: string = serverKey ?? saved?.commandId ?? this.uuid();
      if (!saved || saved.commandId !== commandId)
        await this.sql.run(
          'INSERT OR REPLACE INTO installation VALUES(?,?)',
          slot,
          JSON.stringify({ visitId, invoiceId, commandId }),
        );
      return commandId;
    });
  }
  async pendingTerminal(visitId: string) {
    await this.lock;
    const [row] = await this.sql.all<{ v: string }>(
      `SELECT v FROM installation WHERE k LIKE 'terminal:%' AND
      CASE WHEN json_valid(v) THEN json_extract(v,'$.visitId')=? AND json_extract(v,'$.collectionId') IS NOT NULL END LIMIT 1`,
      visitId,
    );
    return row ? (JSON.parse(row.v) as { invoiceId: string; commandId: string; collectionId: string }) : null;
  }
  async draft(visitId: string) {
    await this.lock;
    const body =
      (await this.sql.all<{ body: string }>('SELECT body FROM visit_drafts WHERE visit_id=?', visitId))[0]
        ?.body ?? '';
    const files = await this.sql.all<StoredPhoto>(
      'SELECT s.hash,s.length size,s.mime mimeType,s.name FROM draft_files d JOIN spool_files s ON d.hash=s.hash WHERE d.visit_id=?',
      visitId,
    );
    const captions = await this.sql.all<{ hash: string; caption: string }>(
      'SELECT hash,caption FROM draft_captions WHERE visit_id=?',
      visitId,
    );
    return {
      body,
      files: files.map((p) => ({ ...p })),
      ...(captions.length ? { captions: Object.fromEntries(captions.map((r) => [r.hash, r.caption])) } : {}),
    };
  }
  saveCaption(visitId: string, hash: string, caption: string) {
    return this.tx(() =>
      this.sql.run('INSERT OR REPLACE INTO draft_captions VALUES(?,?,?)', visitId, hash, caption),
    );
  }
  async checklistDraft(visitId: string, formId: string) {
    await this.lock;
    const [row] = await this.sql.all<{ revision: number; answers: string }>(
      'SELECT revision,answers FROM checklist_drafts WHERE visit_id=? AND form_id=?',
      visitId,
      formId,
    );
    if (!row) return null;
    const photos = await this.sql.all<StoredPhoto>(
      'SELECT s.hash,s.length size,s.name,s.mime mimeType FROM checklist_files f JOIN spool_files s ON s.hash=f.hash WHERE visit_id=? AND form_id=?',
      visitId,
      formId,
    );
    return {
      revision: row.revision,
      answers: JSON.parse(row.answers) as Record<string, unknown>,
      photos: photos.map((p) => ({ ...p })),
    };
  }
  async saveChecklistDraft(
    visitId: string,
    formId: string,
    revision: number,
    answers: Record<string, unknown>,
    photo?: StoredPhoto,
  ) {
    await this.tx(async () => {
      const [available] = await this.sql.all(
        `SELECT 1 FROM field_visit_state v,json_each(v.checklistIds) c
        WHERE v.id=? AND c.value=? AND NOT v.completed AND NOT EXISTS(SELECT 1 FROM field_ops o WHERE o.visit_id=v.id
        AND o.status!='superseded' AND json_extract(o.body,'$.kind')='complete_visit')`,
        visitId,
        formId,
      );
      if (!available) throw new Error('This form is unavailable on the cached visit.');
      await this.sql.run(
        `INSERT INTO checklist_drafts VALUES(?,?,?,?) ON CONFLICT(visit_id,form_id)
        DO UPDATE SET answers=excluded.answers,revision=excluded.revision`,
        visitId,
        formId,
        revision,
        JSON.stringify(answers),
      );
      if (photo) {
        await this.retainPhoto(photo);
        await this.sql.run(
          'INSERT OR IGNORE INTO checklist_files VALUES(?,?,?)',
          visitId,
          formId,
          photo.hash,
        );
      }
    });
    if (photo) this.spool.release?.(photo.hash);
  }
  recordShiftTimer(timerId: string | null) {
    return this.tx(async () => {
      await this.sql.run("INSERT OR REPLACE INTO installation VALUES('shiftTimer',?)", timerId ?? '');
      await this.sql.run(
        "UPDATE local_snapshot SET data=json_remove(json_set(data,'$.activeShiftTimerId',?),'$.contentHash') WHERE id=1",
        timerId,
      );
    });
  }
  async pendingParts(jobId: string) {
    await this.lock;
    const [row] = await this.sql.all<{ present: number }>(
      `SELECT EXISTS(SELECT 1 FROM field_ops o LEFT JOIN installation j ON j.k='stock-job:'||o.visit_id
      WHERE (j.v=? OR j.v IS NULL) AND o.status NOT IN ('done','superseded')
      AND json_extract(o.body,'$.kind')='deduct_stock' AND coalesce(json_extract(o.body,'$.billToJob'),1)) present`,
      jobId,
    );
    return !!row?.present;
  }
  private async hasDrafts(visitId: string) {
    return (
      (
        await this.sql.all(
          `SELECT 1 FROM visit_drafts WHERE visit_id=? AND
      (length(trim(body))>0 OR EXISTS (SELECT 1 FROM draft_files WHERE visit_id=?))
      UNION ALL SELECT 1 FROM checklist_drafts WHERE visit_id=? LIMIT 1`,
          visitId,
          visitId,
          visitId,
        )
      ).length > 0
    );
  }
  async recoveryVisitIds() {
    await this.lock;
    const pending = await this.sql.all<{visit_id:string}>(`SELECT visit_id FROM field_ops WHERE status NOT IN ('done','superseded')
      UNION SELECT visit_id FROM visit_drafts UNION SELECT visit_id FROM checklist_drafts ORDER BY visit_id LIMIT 200`);
    const ids = new Set(pending.map(row => row.visit_id));
    if (ids.size < 200) {
      const now = this.clock();
      const localDays = new Map<string,string>();
      const cached = await this.sql.all<{id:string;localDay:string;timezone:string}>(
        'SELECT id,localDay,timezone FROM field_visit_state ORDER BY localDay DESC,id');
      for (const row of cached) {
        const today = localDays.get(row.timezone) ?? dayAt(now,row.timezone);
        localDays.set(row.timezone,today);
        if (row.localDay < today && withinOfflineWindow(row.localDay,today)) ids.add(row.id);
        if (ids.size === 200) break;
      }
    }
    return [...ids];
  }
  async earlierWork(visitId: string) {
    await this.lock;
    const visit = (await this.snapshot())?.visits.find((v) => v.id === visitId);
    if (!visit || visit.localDay >= dayAt(this.clock(), visit.timezone)) return [];
    const note = await this.draft(visitId);
    const lines = [
      note.body,
      ...note.files.map((p) => [p.name, note.captions?.[p.hash]].filter(Boolean).join(' · ')),
    ].filter(Boolean);
    const forms = await this.sql.all<{ form_id: string }>(
      'SELECT form_id FROM checklist_drafts WHERE visit_id=?',
      visitId,
    );
    for (const { form_id } of forms) {
      const form = visit.checklists.find((f) => f.id === form_id);
      const draft = await this.checklistDraft(visitId, form_id);
      if (draft) {
        lines.push(
          ...Object.entries(draft.answers).map(
            ([id, value]) =>
              (form?.questions.find((q) => q.id === id)?.prompt ?? id) + ' · ' + JSON.stringify(value),
          ),
        );
        lines.push(...draft.photos.map((photo) => photo.name));
      }
    }
    const pending=await this.sql.all<{body:string}>("SELECT body FROM field_ops WHERE visit_id=? AND status NOT IN ('done','superseded') ORDER BY sequence",visitId);
    for (const row of pending) {
      const body=JSON.parse(row.body) as FieldCommandBody;
      if (body.kind==='add_note') lines.push(body.body,...(body.captions??[]).map(c=>c.text));
      if (body.kind==='save_checklist') {
        const form=visit.checklists.find(f=>f.id===body.instanceId);
        for (const a of body.answers) lines.push((form?.questions.find(q=>q.id===a.questionId)?.prompt??a.questionId)+' · '+JSON.stringify(a.value));
      }
      if (body.kind==='timer_event') lines.push(body.instant);
      if (body.kind==='deduct_stock') lines.push(body.quantity);
    }
    const files=await this.sql.all<{name:string}>(`SELECT DISTINCT s.name FROM spool_files s JOIN op_photos p ON p.hash=s.hash
      JOIN field_ops o ON o.id=p.id WHERE o.visit_id=? AND o.status NOT IN ('done','superseded')`,visitId);
    return [...lines,...files.map(f=>f.name)].filter(Boolean);
  }
  async discardDrafts(visitId: string) {
    await this.tx(async () => {
      await this.sql.run('DELETE FROM visit_drafts WHERE visit_id=?', visitId);
      await this.sql.run('DELETE FROM checklist_drafts WHERE visit_id=?', visitId);
      await this.dropUnreferencedFiles();
    });
    await this.cleanup();
  }
  async saveDraft(visitId: string, body: string, photo?: StoredPhoto) {
    await this.tx(async () => {
      const [v] = await this.sql.all<{ localDay: string; timezone: string }>(
        `SELECT localDay,timezone FROM field_visit_state v WHERE v.id=? AND v.allowNotes AND NOT v.completed
         AND NOT EXISTS(SELECT 1 FROM field_ops o WHERE o.visit_id=v.id AND o.status!='superseded'
           AND json_extract(o.body,'$.kind')='complete_visit'
           AND (o.status!='done' OR substr(rtrim(json_extract(o.result,'$.appliedAt'),'Z')||'000000',1,26)>v.observedAt))`,
        visitId,
      );
      if (!v || !withinOfflineWindow(v.localDay, dayAt(this.clock(), v.timezone))) throw new Error('This visit is unavailable.');
      await this.sql.run(
        'INSERT INTO visit_drafts VALUES(?,?) ON CONFLICT(visit_id) DO UPDATE SET body=excluded.body',
        visitId,
        body,
      );
      if (photo) {
        const [{ count }] = await this.sql.all<{ count: number }>(
          'SELECT count(*) count FROM draft_files WHERE visit_id=? AND hash<>?',
          visitId,
          photo.hash,
        );
        if (count >= fieldAttachmentLimit) throw new Error('A note can include up to 25 attachments.');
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
      'DELETE FROM spool_files WHERE NOT EXISTS(SELECT 1 FROM op_photos p WHERE p.hash=spool_files.hash) AND NOT EXISTS(SELECT 1 FROM draft_files d WHERE d.hash=spool_files.hash) AND NOT EXISTS(SELECT 1 FROM checklist_files f WHERE f.hash=spool_files.hash) RETURNING hash',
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
    await this.sql.run(`DELETE FROM installation WHERE k LIKE 'stock-job:%' AND NOT EXISTS(
      SELECT 1 FROM field_ops o WHERE o.visit_id=substr(k,11) AND o.status NOT IN ('done','superseded') AND o.body->>'$.kind'='deduct_stock')`);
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
  async saveSnapshot({upcomingVisits, ...day}: FieldSnapshot & {upcomingVisits?: DayVisit[]}) {
    const snapshot = upcomingVisits?.length ? {...day, visits: [...day.visits, ...upcomingVisits]} : day;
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
      await this.sql.run(
        "INSERT OR REPLACE INTO installation VALUES('shiftTimer',?)",
        snapshot.activeShiftTimerId ?? '',
      );
      await this.sql.run('DELETE FROM field_visit_state');
      // The fresh snapshot is already parsed. Send only indexed fields across
      // the SQLite bridge so the worker never re-parses visit notes or photos.
      const visits = snapshot.visits.map((visit) => ({
        id: visit.id,
        localDay: visit.localDay,
        timezone: visit.timezone,
        version: visit.version,
        completed: visit.completed,
        allowNotes: visit.allowNotes,
        allowTimer: visit.allowTimer,
        allowComplete: visit.allowComplete,
        activeTimerId: visit.activeTimerId,
        checklistIds: visit.checklists.map((checklist) => checklist.id),
      }));
      await this.sql.run(
        `INSERT INTO field_visit_state(id,localDay,timezone,version,completed,allowNotes,allowTimer,
           allowComplete,activeTimerId,checklistIds,observedAt)
         SELECT value ->> '$.id',value ->> '$.localDay',value ->> '$.timezone',value ->> '$.version',
           value ->> '$.completed',value ->> '$.allowNotes',value ->> '$.allowTimer',value ->> '$.allowComplete',
           value ->> '$.activeTimerId',value -> '$.checklistIds',? FROM json_each(?)`,
        snapshotTime(snapshot.asOf),
        JSON.stringify(visits),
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
      if (visit) applyConfirmedVisitCommand(visit, body);
    }
    return snap;
  }
  async queue(activeOnly = false): Promise<QueueEntry[]> {
    const r = await this.sql.all<OpsRow>(
      `SELECT o.*,(SELECT v FROM installation WHERE k='stock-job:'||o.visit_id) stockJob,coalesce((SELECT json_group_array(hash) FROM op_photos p WHERE p.id=o.id),'[]') photos FROM field_ops o ${activeOnly ? "WHERE status NOT IN ('done','superseded')" : ''} ORDER BY sequence`,
    );
    return r.map((v) => {
      const body = JSON.parse(v.body) as FieldCommandBody;
      return {
        sequence: v.sequence,
        id: v.id,
        visitId: v.visit_id,
        ...(body.kind === 'deduct_stock' && v.stockJob ? {jobId:v.stockJob} : {}),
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
  private async visitStatesForCommand(visitId: string, body: FieldCommandBody) {
    const allVisits = body.kind === 'timer_event' && body.action === 'start';
    const scope = allVisits ? '' : ' WHERE id=?';
    const args = allVisits ? [] : [visitId];
    const rows = await this.sql.all<StoredVisitState>('SELECT * FROM field_visit_state' + scope, ...args);
    const visits = new Map<string, VisitState>(rows.map((row) => [row.id, {
      ...row, completed: Boolean(row.completed), allowNotes: Boolean(row.allowNotes),
      allowTimer: Boolean(row.allowTimer), allowComplete: Boolean(row.allowComplete),
    }]));
    const pending = new Map<string, ClockOperation[]>();
    if (!rows.length || (body.kind !== 'timer_event' && body.kind !== 'complete_visit')) return { visits, pending };

    const whereVisit = allVisits ? '' : ' AND visit_id=?';
    const receipts = await this.sql.all<{ visitId: string; body: string }>(
      `SELECT visit_id AS visitId,body FROM field_ops WHERE status='done'
       AND json_extract(body,'$.kind') IN ('timer_event','complete_visit')
       AND substr(rtrim(json_extract(result,'$.appliedAt'),'Z')||'000000',1,26)>?` + whereVisit + ' ORDER BY sequence',
      rows[0].observedAt, ...args
    );
    for (const receipt of receipts) {
      const v = visits.get(receipt.visitId);
      if (v) applyConfirmedVisitCommand(v, JSON.parse(receipt.body));
    }
    // A conflict on any type of operation stops later timer overlays for that visit.
    const changes = await this.sql.all<{ visitId: string; status: QueueEntry['status']; body: string | null }>(
      `SELECT visit_id AS visitId,status,CASE WHEN status!='conflict' THEN body END body FROM field_ops
       WHERE (status='conflict' OR (status IN ('pending','sending','retry') AND json_extract(body,'$.kind')='timer_event'))`
       + whereVisit + ' ORDER BY sequence', ...args
    );
    for (const change of changes) {
      const events = pending.get(change.visitId) ?? [];
      events.push({ ...change, body: change.body ? JSON.parse(change.body) : null });
      pending.set(change.visitId, events);
    }
    return { visits, pending };
  }
  async enqueue(visitId: string, body: FieldCommandBody, photos: StoredPhoto[] = []) {
    if (
      body.kind === 'add_note' &&
      new Set([...body.assetIds, ...photos.map((p) => p.hash)]).size > fieldAttachmentLimit
    )
      throw new Error('A note can include up to 25 attachments.');
    if (body.kind === 'add_note' && fieldNoteTooLong(body.body)) throw new Error(fieldNoteLimitMessage);
    return this.tx(async () => {
      const { visits, pending } = await this.visitStatesForCommand(visitId, body);
      const v = visits.get(visitId);
      const clocks = pending.get(visitId) ?? [];
      const today = v && dayAt(this.clock(), v.timezone);
      // A visit may span midnight while this device is offline. Its open personal
      // clock may still be stopped after the ordinary work window closes.
      const overnightStop = v && today && v.localDay < today && v.allowTimer &&
        body.kind === 'timer_event' && body.action === 'stop' && currentVisitTimer(v, clocks) === body.timerId;
      if (!v || !today || (!withinOfflineWindow(v.localDay,today) && !overnightStop))
        throw new Error('Choose a cached assigned visit within the offline work window.');
      const completion = await this.sql.all(
        "SELECT 1 FROM field_ops WHERE visit_id=? AND status!='superseded' AND json_extract(body,'$.kind')='complete_visit' LIMIT 1",
        visitId
      );
      if (
        (v.completed || completion.length > 0) &&
        !matchesCompletedVisitClock(v, body)
      )
        throw new Error('The visit already has a completion recorded.');
      if (body.kind === 'add_note' && (!v.allowNotes || (!body.body.trim() && !photos.length)))
        throw new Error('Enter a note or attach a photo.');
      if (body.kind === 'timer_event') {
        if (!v.allowTimer) throw new Error('Timers are unavailable.');
        const current = currentVisitTimer(v, clocks);
        if (body.action === 'stop' && current !== body.timerId)
          throw new Error('Timer state has changed.');
        if (body.action === 'start') {
          if ((await this.sql.all("SELECT 1 FROM installation WHERE k='shiftTimer' AND v<>''")).length)
            throw new Error('End your shift timer in Timesheet before starting a visit timer.');
          if ([...visits.values()].some((visit) => currentVisitTimer(visit, pending.get(visit.id) ?? [])))
            throw new Error('Stop the running timer first.');
        }
      }
      if (body.kind === 'complete_visit' && (await this.hasDrafts(visitId)))
        throw new SyncIssue(
          'UNSAVED_DRAFTS',
          'Review and save or discard your drafts before completing this visit.',
        );
      if (body.kind === 'complete_visit' && currentVisitTimer(v, clocks))
        throw new Error('Stop the running timer first.');
      if (body.kind === 'complete_visit' && !v.allowComplete)
        throw new Error('Visit completion is unavailable.');
      if (body.kind === 'save_checklist' && !(JSON.parse(v.checklistIds) as string[]).includes(body.instanceId))
        throw new Error('This form is unavailable on the cached visit.');
      if (body.kind==='deduct_stock') await this.sql.run(`INSERT OR REPLACE INTO installation
        SELECT 'stock-job:'||?,v.value->>'$.jobId' FROM local_snapshot s,json_each(s.data,'$.visits') v WHERE v.value->>'$.id'=?`,visitId,visitId);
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
      if (body.kind === 'save_checklist') {
        await this.sql.run(
          'DELETE FROM checklist_drafts WHERE visit_id=? AND form_id=?',
          visitId,
          body.instanceId,
        );
        await this.dropUnreferencedFiles();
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
    const controller = new AbortController();
    this.controller = controller;
    this.flight = this.replay(
      remote,
      () => !controller.signal.aborted && online(),
      force,
      controller.signal,
    ).finally(() => {
      this.controller = undefined;
      this.flight = null;
    });
    return this.flight;
  }
  private async replay(remote: OfflineTransport, online: () => boolean, force: boolean, signal: AbortSignal) {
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
          // Separate annotated attachments so two notes can mark the same original independently.
          const annotated = body.kind === 'add_note' && body.captions?.some(c => c.assetId === 'local:' + hash);
          const uploadScope = annotated ? 'note/' + op.id : purpose;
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
              uploadScope,
              this.uuid(),
            ),
          );
          const ref = (
            await this.sql.all<{ upload_id: string; asset_id: string | null }>(
              'SELECT upload_id,asset_id FROM remote_photos WHERE visit_id=? AND hash=? AND purpose=?',
              op.visitId,
              hash,
              uploadScope,
            )
          )[0];
          const asset =
            ref.asset_id ??
            (await cancellable(signal, () =>
              remote.upload(op.visitId, purpose, record[0], ref.upload_id, signal),
            ));
          uploaded.set(hash, asset);
          await this.tx(() =>
            this.sql.run(
              'UPDATE remote_photos SET asset_id=? WHERE visit_id=? AND hash=? AND purpose=?',
              asset,
              op.visitId,
              hash,
              uploadScope,
            ),
          );
        }
        if (body.kind === 'add_note')
          body = {
            ...body,
            assetIds: [...new Set([...body.assetIds, ...uploaded.values()])],
            ...(body.captions && {
              captions: body.captions.map((caption) => ({
                ...caption,
                assetId: uploaded.get(caption.assetId.replace(/^local:/, '')) ?? caption.assetId,
              })),
            }),
          };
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
        const ack = await cancellable(signal, () =>
          remote.send(
            {
              deviceId: snap.deviceId,
              baseVersion: op.version,
              operationId: op.id,
              visitId: op.visitId,
              body,
            },
            signal,
          ),
        );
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
        if (e instanceof Error && 'code' in e && ['401','UNAUTHENTICATED'].includes(String(e.code))) {
          await this.tx(() => this.sql.run("UPDATE field_ops SET status='retry',next_attempt=0 WHERE id=?", op.id));
          throw e;
        }
        const conflict =
          e instanceof SyncIssue &&
          [
            'CONFLICT',
            'FORBIDDEN',
            'NOT_FOUND',
            'INVALID_INPUT',
            'INVALID_REQUEST',
            '400',
            '413',
            'STORAGE_QUOTA_EXCEEDED',
            '422',
          ].includes(e.code.toUpperCase());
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
  async correctOversizedNote(id: string, text: string) {
    if (fieldNoteTooLong(text)) throw new Error(fieldNoteLimitMessage);
    await this.tx(async () => {
      const [note] = await this.sql.all<{ localDay: string; timezone: string; hasPhoto: number }>(
        `SELECT v.localDay,v.timezone,EXISTS(SELECT 1 FROM op_photos WHERE id=o.id) AS hasPhoto
         FROM field_ops o JOIN field_visit_state v ON v.id=o.visit_id WHERE o.id=?
         AND o.status='conflict' AND o.result IS NULL AND json_extract(o.body,'$.kind')='add_note'
         AND length(json_extract(o.body,'$.body'))>? AND v.allowNotes AND NOT v.completed`,
        id, fieldNoteLimit,
      );
      if (!note || !withinOfflineWindow(note.localDay, dayAt(this.clock(), note.timezone)))
        throw new Error('This note is no longer available to edit.');
      if (!text.trim() && !note.hasPhoto) throw new Error('Enter a note or add a photo.');
      // Keep sequence, operation ID, original visit revision, and attachment references.
      // A real dispatch conflict must still go through normal explicit review.
      await this.sql.run(
        `UPDATE field_ops SET body=json_set(body,'$.body',?),status='pending',attempts=0,
         error=NULL,next_attempt=0 WHERE id=?`, text,id,
      );
    });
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
  private async readNoteReview(firstId: string): Promise<QueuedNoteReview | null> {
    const [head] = await this.sql.all<{ visitId: string; previous: number; current: number; sequence: number; localDay: string; timezone: string }>(
      `SELECT o.visit_id AS visitId,o.version AS previous,o.sequence,v.version AS current,v.localDay,v.timezone
       FROM field_ops o JOIN field_visit_state v ON v.id=o.visit_id WHERE o.id=?
       AND o.status='conflict' AND json_extract(o.body,'$.kind')='add_note'
       AND o.version!=v.version AND v.allowNotes AND NOT v.completed`, firstId
    );
    if (!head || !withinOfflineWindow(head.localDay, dayAt(this.clock(), head.timezone))) return null;
    const rows = await this.sql.all<{ id: string; version: number; status: QueueEntry['status']; attempts: number; body: string; files: string }>(
      `SELECT o.id,o.version,o.status,o.attempts,o.body,(SELECT json_group_array(json_object('name',name,'hash',hash)) FROM (
         SELECT s.name,s.hash FROM op_photos p JOIN spool_files s ON s.hash=p.hash WHERE p.id=o.id ORDER BY s.name,s.hash)) files
       FROM field_ops o WHERE o.visit_id=? AND o.sequence>=? AND o.status NOT IN ('done','superseded')
       ORDER BY o.sequence LIMIT 25`, head.visitId,head.sequence
    );
    const notes: QueuedNoteReview['notes'] = [];
    for (const row of rows) {
      const body = JSON.parse(row.body) as FieldCommandBody;
      if (row.version !== head.previous || body.kind !== 'add_note' || body.assetIds.length) break;
      if (row.id !== firstId && (row.status !== 'pending' || row.attempts !== 0)) break;
      notes.push({ id: row.id, body: body.body, files: JSON.parse(row.files) });
    }
    return notes.length > 1 ? { visitId: head.visitId, version: head.current, notes } : null;
  }
  reviewQueuedNotes(firstId: string) {
    return this.serialize(() => this.readNoteReview(firstId));
  }
  retryReviewedNotes(review: QueuedNoteReview) {
    return this.tx(async () => {
      const first = review.notes[0]?.id;
      const current = first ? await this.readNoteReview(first) : null;
      if (!current || JSON.stringify(current) !== JSON.stringify(review))
        throw new Error('The visit or queued notes changed. Review them again.');
      // Keep the original keys and original sequence. If a previous request actually
      // committed, the server can never append a duplicate under a new operation ID.
      for (const note of current.notes) await this.sql.run(
        "UPDATE field_ops SET version=?,status='pending',attempts=0,error=NULL,next_attempt=0 WHERE id=?",
        current.version, note.id
      );
    });
  }
  async splitNote(id: string) {
    await this.tx(async () => {
      const op = (await this.queue(true)).find((o) => o.id === id && o.status === 'conflict');
      if (!op || op.body.kind !== 'add_note') throw new Error('This operation is not awaiting review.');
      const body = op.body;
      const refs = [...new Set([...body.assetIds, ...op.photoHashes.map((h) => 'local:' + h)])];
      const extra = Math.ceil(refs.length / fieldAttachmentLimit) - 1;
      if (extra < 1) return;
      // Reserve consecutive positions ahead of any dependent completion.
      await this.sql.run('UPDATE field_ops SET sequence=-sequence WHERE sequence>?', op.sequence);
      await this.sql.run('UPDATE field_ops SET sequence=-sequence+? WHERE sequence<0', extra);
      for (let i = 0; i <= extra; i++) {
        const subset = refs.slice(i * fieldAttachmentLimit, (i + 1) * fieldAttachmentLimit);
        const next = i ? this.uuid() : id;
        const chunk = JSON.stringify({
          ...body,
          body: i ? '' : body.body,
          assetIds: subset.filter((v) => !v.startsWith('local:')),
          captions: body.captions?.filter((c) => subset.includes(c.assetId)),
        });
        if (i) {
          await this.sql.run(
            'INSERT INTO field_ops(sequence,id,visit_id,version,body) VALUES(?,?,?,?,?)',
            op.sequence + i,
            next,
            op.visitId,
            op.version,
            chunk,
          );
          for (const ref of subset.filter((v) => v.startsWith('local:')))
            await this.sql.run('UPDATE op_photos SET id=? WHERE id=? AND hash=?', next, id, ref.slice(6));
        } else
          await this.sql.run(
            "UPDATE field_ops SET body=?,status='pending',error=NULL,next_attempt=0 WHERE id=?",
            chunk,
            id,
          );
      }
    });
  }
  async rebase(id: string, stockQuantity?: string) {
    await this.tx(async () => {
      const op = (await this.queue()).find((o) => o.id === id && o.status === 'conflict');
      if (!op) throw new Error('This operation is not awaiting review.');
      if (op.body.kind === 'add_note' && fieldNoteTooLong(op.body.body)) throw new Error(fieldNoteLimitMessage);
      const v = (await this.snapshot())?.visits.find((v) => v.id === op.visitId);
      const b = op.body;
      if (!v || (v.completed && !matchesCompletedVisitClock(v, b)))
        throw new Error('Visit is no longer assigned or already completed.');
      if (b.kind === 'save_checklist') {
        const form = v.checklists.find((f) => f.id === b.instanceId);
        if (!form) throw new Error('The form is no longer assigned.');
        b.expectedRevision = form.revision;
      }
      if (b.kind === 'deduct_stock' && stockQuantity !== undefined) {
        if (!/^\d{1,12}(\.\d{1,4})?$/.test(stockQuantity) || Number(stockQuantity) <= 0)
          throw new Error('Enter a positive quantity.');
        b.quantity = stockQuantity;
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
