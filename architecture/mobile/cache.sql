-- SQLite schema for one encrypted account/member/device store.
PRAGMA foreign_keys = ON;
CREATE TABLE cache_generation (
    id INTEGER PRIMARY KEY CHECK (id=1),
    local_day TEXT NOT NULL,
    tenant_tzid TEXT NOT NULL,
    policy_epoch INTEGER NOT NULL,
    change_cursor TEXT NOT NULL,
    snapshot_etag TEXT NOT NULL
);
CREATE TABLE cached_visits (
    id TEXT PRIMARY KEY,
    local_day TEXT NOT NULL,
    version INTEGER NOT NULL,
    permitted_payload TEXT NOT NULL CHECK (json_valid(permitted_payload)),
    assignment_rank INTEGER NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE TABLE cached_forms (
    instance_id TEXT PRIMARY KEY,
    visit_id TEXT NOT NULL REFERENCES cached_visits(id),
    revision INTEGER NOT NULL,
    schema_and_answers TEXT NOT NULL CHECK (json_valid(schema_and_answers))
);
CREATE TABLE local_media (
    sha256 TEXT PRIMARY KEY CHECK (length(sha256)=64),
    byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 0 AND 500000000),
    file_uri TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft','uploading','acknowledged')),
    remote_asset_id TEXT,
    last_used_at TEXT NOT NULL
);
CREATE TRIGGER media_budget BEFORE INSERT ON local_media
WHEN (SELECT coalesce(sum(byte_length),0) FROM local_media WHERE sha256 <> NEW.sha256)+NEW.byte_length > 500000000
BEGIN SELECT RAISE(ABORT,'Device attachment cache limit reached'); END;
CREATE TRIGGER immutable_media_file BEFORE UPDATE OF sha256,byte_length,file_uri ON local_media
BEGIN SELECT RAISE(ABORT,'A cached media blob is content-addressed'); END;
CREATE TABLE sync_queue (
    operation_id TEXT PRIMARY KEY,
    visit_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('add_note','attach_media','save_checklist','timer_event','complete_visit')),
    base_version INTEGER,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    media_sha256 TEXT REFERENCES local_media(sha256),
    local_sequence INTEGER NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('pending','in_flight','failed','conflict','acknowledged')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts>=0),
    next_attempt_at TEXT,
    error_code TEXT,
    queued_at TEXT NOT NULL
);
CREATE TABLE sync_dependencies (
    operation_id TEXT NOT NULL REFERENCES sync_queue(operation_id) ON DELETE CASCADE,
    depends_on TEXT NOT NULL REFERENCES sync_queue(operation_id),
    CHECK (operation_id<>depends_on),
    PRIMARY KEY(operation_id,depends_on)
);
CREATE TRIGGER ensure_dependency_order BEFORE INSERT ON sync_dependencies
WHEN (SELECT local_sequence FROM sync_queue WHERE operation_id=NEW.depends_on) >=
     (SELECT local_sequence FROM sync_queue WHERE operation_id=NEW.operation_id)
BEGIN SELECT RAISE(ABORT,'Sync dependencies must precede the operation'); END;
CREATE TRIGGER immutable_dependency BEFORE UPDATE ON sync_dependencies
BEGIN SELECT RAISE(ABORT,'Replace sync dependencies transactionally'); END;
CREATE TRIGGER immutable_sequence BEFORE UPDATE OF local_sequence ON sync_queue
BEGIN SELECT RAISE(ABORT,'Keep sync sequence stable across retries'); END;
CREATE TABLE timer_journal (
    event_id TEXT PRIMARY KEY REFERENCES sync_queue(operation_id),
    timer_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('start','stop')),
    utc_instant TEXT NOT NULL,
    monotonic_millis INTEGER NOT NULL CHECK(monotonic_millis>=0),
    boot_id TEXT NOT NULL,
    UNIQUE (timer_id,action)
);
CREATE INDEX due_sync_work ON sync_queue(state,next_attempt_at,local_sequence);
