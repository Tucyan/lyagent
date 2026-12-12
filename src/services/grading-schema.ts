import path from "node:path";
import Database from "better-sqlite3";
import { schemaVersions } from "../core/versions.js";

type Part = "sessions" | "batches" | "uploads";
type Clock = () => string;

export function openGradingDatabase(root: string, part: Part, now?: Clock): Database.Database {
  const db = new Database(path.join(path.resolve(root), "grading.sqlite"));
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    migrateGradingDatabase(db, part, now);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// The shared v7 marker historically did not guarantee that every subsystem had run.
// Check physical columns even at v7. Keep startup recovery separate from one-time version checks.
export function migrateGradingDatabase(
  db: Database.Database,
  part: Part,
  now: Clock = () => new Date().toISOString(),
) {
  db.transaction(() => {
    const version = db.pragma("user_version", { simple: true }) as number;
    const hasLedger = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='grading_batch_upload_schema_migrations'")
      .get();
    const uploadVersion = hasLedger
      ? (db
          .prepare("SELECT COALESCE(MAX(version),0) FROM grading_batch_upload_schema_migrations")
          .pluck()
          .get() as number)
      : 0;
    if (version > schemaVersions.grading || uploadVersion > schemaVersions.uploads) {
      throw new Error("批改数据库版本高于当前程序支持的版本，请使用较新的程序。");
    }
    if (part === "uploads") return migrateUploads(db, now);
    if (part === "sessions") migrateSessions(db);
    else migrateBatches(db);
    if (version < schemaVersions.grading) db.pragma("user_version = " + schemaVersions.grading);
  }).immediate();
}

function migrateSessions(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS grading_sessions (
      id TEXT PRIMARY KEY,
      course_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      rubric_version INTEGER NOT NULL,
      rubric_hash TEXT NOT NULL,
      batch_id TEXT NOT NULL UNIQUE,
      student_key TEXT NOT NULL UNIQUE,
      student_name TEXT NOT NULL,
      student_number TEXT NOT NULL,
      title TEXT NOT NULL,
      submission_title TEXT,
      submission_title_status TEXT NOT NULL DEFAULT 'pending',
      submission_title_error_code TEXT,
      submission_title_error_message TEXT,
      submission_title_last_failed_at TEXT,
      auto_start INTEGER NOT NULL CHECK (auto_start IN (0, 1)),
      auto_confirm_high_confidence INTEGER NOT NULL DEFAULT 0 CHECK (auto_confirm_high_confidence IN (0, 1)),
      auto_confirm_overall_threshold REAL NOT NULL DEFAULT 0.85,
      auto_confirm_minimum_threshold REAL NOT NULL DEFAULT 0.7,
      conversion_status TEXT NOT NULL,
      conversion_attempt_count INTEGER NOT NULL DEFAULT 0,
      conversion_error_code TEXT,
      conversion_error_message TEXT,
      conversion_retryable INTEGER NOT NULL DEFAULT 0,
      conversion_last_failed_at TEXT,
      conversion_next_retry_at TEXT,
      grading_status TEXT NOT NULL,
      active_run_id TEXT,
      deletion_pending INTEGER NOT NULL DEFAULT 0 CHECK (deletion_pending IN (0, 1)),
      submission_version INTEGER,
      submission_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS grading_jobs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES grading_sessions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      external_task_id TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (session_id, kind)
    );
    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES grading_sessions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      input_message TEXT NOT NULL,
      status TEXT NOT NULL,
      error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_run_events (
      run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, sequence)
    );
  `);
  const columns = new Set(
    (db.prepare("PRAGMA table_info(grading_sessions)").all() as Array<{ name: string }>).map(({ name }) => name),
  );
  if (!columns.has("submission_title")) db.exec("ALTER TABLE grading_sessions ADD COLUMN submission_title TEXT");
  if (!columns.has("submission_title_status"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN submission_title_status TEXT NOT NULL DEFAULT 'pending'");
  if (!columns.has("submission_title_error_code"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN submission_title_error_code TEXT");
  if (!columns.has("submission_title_error_message"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN submission_title_error_message TEXT");
  if (!columns.has("submission_title_last_failed_at"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN submission_title_last_failed_at TEXT");
  if (!columns.has("conversion_attempt_count"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN conversion_attempt_count INTEGER NOT NULL DEFAULT 0");
  if (!columns.has("conversion_error_code"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN conversion_error_code TEXT");
  if (!columns.has("conversion_error_message"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN conversion_error_message TEXT");
  if (!columns.has("conversion_retryable"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN conversion_retryable INTEGER NOT NULL DEFAULT 0");
  if (!columns.has("conversion_last_failed_at"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN conversion_last_failed_at TEXT");
  if (!columns.has("conversion_next_retry_at"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN conversion_next_retry_at TEXT");
  if (!columns.has("deletion_pending"))
    db.exec(
      "ALTER TABLE grading_sessions ADD COLUMN deletion_pending INTEGER NOT NULL DEFAULT 0 CHECK (deletion_pending IN (0, 1))",
    );
  if (!columns.has("auto_confirm_high_confidence"))
    db.exec(
      "ALTER TABLE grading_sessions ADD COLUMN auto_confirm_high_confidence INTEGER NOT NULL DEFAULT 0 CHECK (auto_confirm_high_confidence IN (0, 1))",
    );
  if (!columns.has("auto_confirm_overall_threshold"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN auto_confirm_overall_threshold REAL NOT NULL DEFAULT 0.85");
  if (!columns.has("auto_confirm_minimum_threshold"))
    db.exec("ALTER TABLE grading_sessions ADD COLUMN auto_confirm_minimum_threshold REAL NOT NULL DEFAULT 0.7");
  recoverSessions(db);
}

function recoverSessions(db: Database.Database) {
  db.exec(
    `UPDATE grading_sessions SET submission_title_status = 'failed',
     submission_title_error_code = COALESCE(submission_title_error_code, 'LEGACY_SUBMISSION_TITLE_FAILURE'),
     submission_title_error_message = COALESCE(submission_title_error_message, '作业名称识别被应用重启中断，请重试'),
     submission_title_last_failed_at = COALESCE(submission_title_last_failed_at, updated_at)
     WHERE submission_title_status = 'resolving'`,
  );
  db.exec(
    `UPDATE grading_sessions SET
     submission_title_error_code = COALESCE(submission_title_error_code, 'LEGACY_SUBMISSION_TITLE_FAILURE'),
     submission_title_error_message = COALESCE(submission_title_error_message, '作业名称识别失败，请重试'),
     submission_title_last_failed_at = COALESCE(submission_title_last_failed_at, updated_at)
     WHERE submission_title_status = 'failed'`,
  );
  db.exec(`UPDATE grading_sessions SET
    conversion_status = CASE
      WHEN EXISTS (SELECT 1 FROM grading_jobs WHERE grading_jobs.session_id = grading_sessions.id AND kind = 'conversion' AND external_task_id IS NOT NULL) THEN 'conversion_failed'
      ELSE 'waiting_for_converter'
    END,
    conversion_error_code = 'LEGACY_CONVERSION_FAILURE',
    conversion_error_message = '转换失败，旧记录未保存具体原因。',
    conversion_retryable = CASE
      WHEN EXISTS (SELECT 1 FROM grading_jobs WHERE grading_jobs.session_id = grading_sessions.id AND kind = 'conversion' AND external_task_id IS NOT NULL) THEN 0
      ELSE 1
    END,
    conversion_last_failed_at = updated_at
    WHERE conversion_status = 'failed'`);
}

function migrateBatches(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS grading_batches (
      id TEXT PRIMARY KEY,
      course_id TEXT,
      title TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      rubric_version INTEGER NOT NULL,
      status TEXT NOT NULL,
      concurrency INTEGER NOT NULL CHECK (concurrency BETWEEN 1 AND 8),
      auto_confirm_high_confidence INTEGER NOT NULL DEFAULT 0 CHECK (auto_confirm_high_confidence IN (0, 1)),
      auto_confirm_overall_threshold REAL NOT NULL DEFAULT 0.85,
      auto_confirm_minimum_threshold REAL NOT NULL DEFAULT 0.7,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS grading_batch_jobs (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL REFERENCES grading_batches(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES grading_sessions(id) ON DELETE RESTRICT,
      student_name TEXT NOT NULL,
      student_number TEXT NOT NULL,
      submission_title TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      run_id TEXT,
      lease_owner TEXT,
      lease_expires_at TEXT,
      last_error_code TEXT,
      question TEXT,
      next_kind TEXT NOT NULL DEFAULT 'grade',
      next_message TEXT NOT NULL DEFAULT '请开始批改当前作业。',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (batch_id, session_id),
      UNIQUE (batch_id, student_number)
    );
    CREATE INDEX IF NOT EXISTS grading_batch_jobs_claim_idx
      ON grading_batch_jobs(batch_id, status, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS grading_batch_jobs_session_unique_idx
      ON grading_batch_jobs(session_id);
  `);
  const columns = new Set(
    (db.prepare("PRAGMA table_info(grading_batch_jobs)").all() as Array<{ name: string }>).map(({ name }) => name),
  );
  if (!columns.has("next_kind"))
    db.exec("ALTER TABLE grading_batch_jobs ADD COLUMN next_kind TEXT NOT NULL DEFAULT 'grade'");
  if (!columns.has("next_message"))
    db.exec("ALTER TABLE grading_batch_jobs ADD COLUMN next_message TEXT NOT NULL DEFAULT '请开始批改当前作业。'");
  const batchColumns = new Set(
    (db.prepare("PRAGMA table_info(grading_batches)").all() as Array<{ name: string }>).map(({ name }) => name),
  );
  if (!batchColumns.has("course_id")) {
    db.exec("ALTER TABLE grading_batches ADD COLUMN course_id TEXT");
  }
  if (!batchColumns.has("auto_confirm_high_confidence")) {
    db.exec(
      "ALTER TABLE grading_batches ADD COLUMN auto_confirm_high_confidence INTEGER NOT NULL DEFAULT 0 CHECK (auto_confirm_high_confidence IN (0, 1))",
    );
  }
  if (!batchColumns.has("auto_confirm_overall_threshold")) {
    db.exec("ALTER TABLE grading_batches ADD COLUMN auto_confirm_overall_threshold REAL NOT NULL DEFAULT 0.85");
  }
  if (!batchColumns.has("auto_confirm_minimum_threshold")) {
    db.exec("ALTER TABLE grading_batches ADD COLUMN auto_confirm_minimum_threshold REAL NOT NULL DEFAULT 0.7");
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'grading_sessions'").get()) {
    const sessionColumns = new Set(
      (db.prepare("PRAGMA table_info(grading_sessions)").all() as Array<{ name: string }>).map(({ name }) => name),
    );
    if (sessionColumns.has("course_id")) {
      db.exec(`
        UPDATE grading_batches
        SET course_id = (
          SELECT s.course_id
          FROM grading_batch_jobs j
          JOIN grading_sessions s ON s.id = j.session_id
          WHERE j.batch_id = grading_batches.id
          LIMIT 1
        )
        WHERE course_id IS NULL
      `);
    }
  }
}

function migrateUploads(db: Database.Database, now: Clock) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS grading_batch_uploads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      rubric_version INTEGER NOT NULL,
      concurrency INTEGER NOT NULL CHECK (concurrency BETWEEN 1 AND 8),
      status TEXT NOT NULL,
      committed_batch_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS grading_batch_upload_items (
      id TEXT PRIMARY KEY,
      upload_id TEXT NOT NULL REFERENCES grading_batch_uploads(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      report_path TEXT,
      asset_manifest_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      student_name TEXT,
      student_number TEXT,
      session_id TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS grading_batch_upload_items_status_idx
      ON grading_batch_upload_items(upload_id, status, created_at);
    CREATE TABLE IF NOT EXISTS grading_batch_upload_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const migration = db.prepare("SELECT 1 FROM grading_batch_upload_schema_migrations WHERE version = 1").get();
  if (!migration) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS grading_batch_upload_replacements (
        id TEXT PRIMARY KEY,
        upload_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('prepared', 'cleanup')),
        staged_base TEXT NOT NULL,
        backup_base TEXT NOT NULL,
        had_original INTEGER NOT NULL CHECK (had_original IN (0, 1)),
        old_session_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS grading_batch_upload_replacements_order_idx
        ON grading_batch_upload_replacements(created_at, id);
    `);
    db.prepare("INSERT INTO grading_batch_upload_schema_migrations(version, applied_at) VALUES (1, ?)").run(now());
  }
  const migration2 = db.prepare("SELECT 1 FROM grading_batch_upload_schema_migrations WHERE version = 2").get();
  if (!migration2) {
    const cols = new Set(
      (db.prepare("PRAGMA table_info(grading_batch_uploads)").all() as Array<{ name: string }>).map(
        ({ name }) => name,
      ),
    );
    if (!cols.has("auto_confirm_high_confidence")) {
      db.exec(
        "ALTER TABLE grading_batch_uploads ADD COLUMN auto_confirm_high_confidence INTEGER NOT NULL DEFAULT 0 CHECK (auto_confirm_high_confidence IN (0, 1))",
      );
    }
    db.prepare("INSERT INTO grading_batch_upload_schema_migrations(version, applied_at) VALUES (2, ?)").run(now());
  }
  const migration3 = db.prepare("SELECT 1 FROM grading_batch_upload_schema_migrations WHERE version = 3").get();
  if (!migration3) {
    const cols = new Set(
      (db.prepare("PRAGMA table_info(grading_batch_uploads)").all() as Array<{ name: string }>).map(
        ({ name }) => name,
      ),
    );
    if (!cols.has("auto_confirm_overall_threshold")) {
      db.exec(
        "ALTER TABLE grading_batch_uploads ADD COLUMN auto_confirm_overall_threshold REAL NOT NULL DEFAULT 0.85",
      );
    }
    if (!cols.has("auto_confirm_minimum_threshold")) {
      db.exec(
        "ALTER TABLE grading_batch_uploads ADD COLUMN auto_confirm_minimum_threshold REAL NOT NULL DEFAULT 0.7",
      );
    }
    db.prepare("INSERT INTO grading_batch_upload_schema_migrations(version, applied_at) VALUES (3, ?)").run(now());
  }
}
