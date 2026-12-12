import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { openStudentDatabase } from "../../src/student/db/student-db.js";
import { migrateGradingDatabase } from "../../src/services/grading-schema.js";
import { schemaVersions } from "../../src/core/versions.js";

it("repairs a partly upgraded legacy database without losing records and still recovers interrupted titles on restart", () => {
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE TABLE grading_sessions(id TEXT PRIMARY KEY,course_id TEXT, submission_title TEXT, updated_at TEXT,conversion_status TEXT); INSERT INTO grading_sessions VALUES ('old','course','original','stamp','failed'); PRAGMA user_version=6;",
    );
    migrateGradingDatabase(db, "sessions");
    expect(db.pragma("user_version", { simple: true })).toBe(schemaVersions.grading);
    expect(db.prepare("SELECT * FROM grading_sessions").get()).toMatchObject({
      submission_title: "original",
      conversion_status: "waiting_for_converter",
      auto_confirm_high_confidence: 0,
      auto_confirm_overall_threshold: 0.85,
    });
    db.exec("UPDATE grading_sessions SET submission_title_status='resolving'");
    migrateGradingDatabase(db, "sessions");
    expect(db.prepare("SELECT submission_title_status FROM grading_sessions").pluck().get()).toBe("failed");
  } finally {
    db.close();
  }
});

it("creates every teacher schema independently and never reapplies upload history", () => {
  const db = new Database(":memory:");
  try {
    for (const part of ["batches", "uploads", "sessions"] as const)
      migrateGradingDatabase(db, part, () => "first");
    for (const part of ["sessions", "uploads", "batches"] as const)
      migrateGradingDatabase(db, part, () => "second");
    expect(db.prepare("SELECT * FROM grading_batch_upload_schema_migrations ORDER BY version").all()).toEqual(
      [1, 2, 3].map((version) => ({ version, applied_at: "first" })),
    );
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});

it("rolls back partial DDL and markers together, then permits a clean retry", () => {
  const db = new Database(":memory:");
  try {
    let writes = 0;
    expect(() =>
      migrateGradingDatabase(db, "uploads", () => {
        if (++writes === 2) throw Error("interrupted");
        return "start";
      }),
    ).toThrow("interrupted");
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'grading_%'").all()).toEqual([]);
    migrateGradingDatabase(db, "uploads");
    db.exec("INSERT INTO grading_batch_upload_schema_migrations VALUES(99,'future')");
    expect(() => migrateGradingDatabase(db, "sessions")).toThrow(/版本/);
    db.pragma("user_version=99");
    expect(() => migrateGradingDatabase(db, "batches")).toThrow(/版本/);
    expect(db.pragma("user_version", { simple: true })).toBe(99);
  } finally {
    db.close();
  }
});

it("closes failed student migrations, retries once, and refuses newer databases", () => {
  const root = mkdtempSync(path.join(tmpdir(), "schema-student-"));
  try {
    expect(() =>
      openStudentDatabase(root, () => {
        throw Error("interrupt");
      }),
    ).toThrow("interrupt");
    const db = openStudentDatabase(root, () => "first");
    db.close();
    const again = openStudentDatabase(root, () => "second");
    expect(again.prepare("SELECT * FROM schema_migrations").all()).toEqual([
      { version: schemaVersions.student, applied_at: "first" },
    ]);
    again.exec("INSERT INTO schema_migrations VALUES (99,'future')");
    again.close();
    expect(() => openStudentDatabase(root)).toThrow(/版本/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
