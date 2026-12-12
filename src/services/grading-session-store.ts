import type Database from "better-sqlite3";
import { type GradingSession, type SessionRow, GradingSessionNotFoundError, fromRow } from "./grading-session-model.js";

export interface GradingSessionFilter {
  courseId?: string;
  assignmentId?: string;
  rubricVersion?: number;
  studentNumber?: string;
}

// All reads share the service connection so SQLite transactions remain visible.
export class GradingSessionStore {
  constructor(private readonly database: Database.Database) {}

  async getSession(sessionId: string): Promise<GradingSession> {
    const row = this.database
      .prepare(
        "SELECT * FROM grading_sessions WHERE id = ? AND deletion_pending = 0",
      )
      .get(sessionId) as SessionRow | undefined;
    if (!row) throw new GradingSessionNotFoundError();
    return fromRow(row);
  }

  async listSessions(filter: GradingSessionFilter = {}): Promise<GradingSession[]> {
    const clauses: string[] = ["deletion_pending = 0"];
    const values: Array<string | number> = [];
    if (filter.courseId) {
      clauses.push("course_id = ?");
      values.push(filter.courseId);
    }
    if (filter.assignmentId) {
      clauses.push("assignment_id = ?");
      values.push(filter.assignmentId);
    }
    if (filter.rubricVersion !== undefined) {
      clauses.push("rubric_version = ?");
      values.push(filter.rubricVersion);
    }
    if (filter.studentNumber) {
      clauses.push("student_number = ?");
      values.push(filter.studentNumber);
    }
    const where = ` WHERE ${clauses.join(" AND ")}`;
    const rows = this.database
      .prepare(
        `SELECT * FROM grading_sessions${where} ORDER BY created_at DESC, rowid DESC`,
      )
      .all(...values) as SessionRow[];
    return rows.map(fromRow);
  }

  countByRubric(courseId?: string): Map<string, { sessionCount: number; confirmedCount: number }> {
    const clauses = ["deletion_pending = 0"];
    const values: Array<string> = [];
    if (courseId) {
      clauses.push("course_id = ?");
      values.push(courseId);
    }
    const rows = this.database
      .prepare(
        `SELECT assignment_id, rubric_version,
                COUNT(*) AS session_count,
                SUM(CASE WHEN grading_status = 'confirmed' THEN 1 ELSE 0 END) AS confirmed_count
         FROM grading_sessions
         WHERE ${clauses.join(" AND ")}
         GROUP BY assignment_id, rubric_version`,
      )
      .all(...values) as Array<{
      assignment_id: string;
      rubric_version: number;
      session_count: number;
      confirmed_count: number;
    }>;
    const map = new Map<string, { sessionCount: number; confirmedCount: number }>();
    for (const row of rows) {
      map.set(`${row.assignment_id}:${row.rubric_version}`, {
        sessionCount: row.session_count,
        confirmedCount: row.confirmed_count,
      });
    }
    return map;
  }

  summarizeByCourse(): Record<string, { sessionCount: number; confirmedCount: number; pendingReviewCount: number }> {
    const rows = this.database
      .prepare(
        `SELECT course_id,
                COUNT(*) AS session_count,
                SUM(CASE WHEN grading_status = 'confirmed' THEN 1 ELSE 0 END) AS confirmed_count,
                SUM(CASE WHEN grading_status IN ('draft_ready', 'needs_review', 'waiting_for_teacher') THEN 1 ELSE 0 END) AS pending_review_count
         FROM grading_sessions
         WHERE deletion_pending = 0 AND course_id IS NOT NULL
         GROUP BY course_id`,
      )
      .all() as Array<{
      course_id: string;
      session_count: number;
      confirmed_count: number;
      pending_review_count: number;
    }>;
    const summary: Record<string, { sessionCount: number; confirmedCount: number; pendingReviewCount: number }> = {};
    for (const row of rows) {
      summary[row.course_id] = {
        sessionCount: row.session_count,
        confirmedCount: row.confirmed_count,
        pendingReviewCount: row.pending_review_count,
      };
    }
    return summary;
  }

  referencesRubricAssignment(assignmentId: string): boolean {
    return Boolean(this.database.prepare(
      "SELECT 1 FROM grading_sessions WHERE assignment_id = ? LIMIT 1",
    ).get(assignmentId));
  }

  hasActiveSessionsForCourse(courseId: string, assignmentIds: readonly string[]): boolean {
    const row = this.database.prepare(
      `SELECT 1 FROM grading_sessions
       WHERE (course_id = ? OR assignment_id IN (SELECT value FROM json_each(?)))
         AND deletion_pending = 0
         AND (
           active_run_id IS NOT NULL
           OR grading_status IN ('queued', 'running')
           OR conversion_status IN ('queued', 'running', 'waiting_for_converter')
           OR submission_title_status = 'resolving'
           OR (submission_title_status = 'pending' AND conversion_status NOT IN ('conversion_failed', 'result_rejected'))
         )
       LIMIT 1`,
    ).get(courseId, JSON.stringify(assignmentIds));
    return Boolean(row);
  }

  listSessionIdsForCourse(courseId: string, assignmentIds: readonly string[]): string[] {
    const rows = this.database.prepare(
      "SELECT id FROM grading_sessions WHERE course_id = ? OR assignment_id IN (SELECT value FROM json_each(?))",
    ).all(courseId, JSON.stringify(assignmentIds)) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  async listPendingConversions(): Promise<GradingSession[]> {
    const rows = this.database
      .prepare(
        "SELECT * FROM grading_sessions WHERE conversion_status IN ('queued', 'running', 'waiting_for_converter') ORDER BY created_at, rowid",
      )
      .all() as SessionRow[];
    return rows.map(fromRow);
  }

  insertSession(session: GradingSession): void {
    this.database
      .prepare(
        `INSERT INTO grading_sessions (
      id, course_id, assignment_id, rubric_version, rubric_hash, batch_id, student_key, student_name, student_number, title,
      submission_title, submission_title_status, submission_title_error_code, submission_title_error_message,
      submission_title_last_failed_at, auto_start, auto_confirm_high_confidence, auto_confirm_overall_threshold, auto_confirm_minimum_threshold,
      conversion_status, conversion_attempt_count,
      conversion_error_code, conversion_error_message, conversion_retryable, conversion_last_failed_at, conversion_next_retry_at,
      grading_status, active_run_id, deletion_pending, submission_version, submission_hash, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.courseId,
        session.assignmentId,
        session.rubricVersion,
        session.rubricHash,
        session.batchId,
        session.studentKey,
        session.studentName,
        session.studentNumber,
        session.title,
        session.submissionTitle ?? null,
        session.submissionTitleStatus,
        null,
        null,
        null,
        session.autoStartAfterConversion ? 1 : 0,
        session.autoConfirmHighConfidence ? 1 : 0,
        session.autoConfirmOverallThreshold,
        session.autoConfirmMinimumThreshold,
        session.conversionStatus,
        session.conversionAttemptCount,
        null,
        null,
        0,
        null,
        null,
        session.gradingStatus,
        session.activeRunId ?? null,
        0,
        session.submissionVersion ?? null,
        session.submissionHash ?? null,
        session.createdAt,
        session.updatedAt,
      );
  }

  getSessionIncludingDeletion(sessionId: string): GradingSession {
    const row = this.database
      .prepare("SELECT * FROM grading_sessions WHERE id = ?")
      .get(sessionId) as SessionRow | undefined;
    if (!row) throw new GradingSessionNotFoundError();
    return fromRow(row);
  }

}
