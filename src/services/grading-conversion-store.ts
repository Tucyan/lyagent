import { randomUUID } from "node:crypto";
import path from "node:path";
import type Database from "better-sqlite3";
import type { SafeFilesystem } from "../core/safe-filesystem.js";
import type { LockedSubmission } from "../schemas/grading.js";
import type { ConversionDocumentMeta } from "./document-conversion-client.js";
import {
  conversionJobFromRow,
  GradingConflictError,
  GradingSessionError,
  type ConversionErrorCode,
  type ConversionFailureStatus,
  type ConversionJob,
  type ConversionJobRow,
  type GradingSession,
  type GradingStatus,
} from "./grading-session-model.js";
import type { GradingSessionStore } from "./grading-session-store.js";
import {
  hashSubmission,
  sha256,
  validateMarkdown,
  validateSubmissionAssetPath,
  validateSubmissionAssets,
} from "./submission-validation.js";

export function submissionBasePath(assignmentId: string, batchId: string, studentKey: string): string {
  return `assignments/${assignmentId}/submissions/${batchId}/${studentKey}`;
}

export class GradingConversionStore {
  constructor(
    private readonly database: Database.Database,
    private readonly filesystem: SafeFilesystem,
    private readonly store: GradingSessionStore,
    private readonly now: () => string,
  ) {}

  async readOriginal(sessionId: string): Promise<{ filename: string; bytes: Uint8Array }> {
    const session = await this.store.getSession(sessionId);
    const base = submissionBasePath(session.assignmentId, session.batchId, session.studentKey);
    const metadata = JSON.parse(await this.filesystem.readText(`${base}/metadata.json`)) as {
      originalFilename: string;
      storedOriginal: string;
    };
    return {
      filename: metadata.originalFilename,
      bytes: new Uint8Array(await this.filesystem.readBytes(`${base}/${metadata.storedOriginal}`)),
    };
  }

  async getConversionJob(sessionId: string): Promise<ConversionJob | undefined> {
    await this.store.getSession(sessionId);
    const row = this.database
      .prepare("SELECT * FROM grading_jobs WHERE session_id = ? AND kind = 'conversion'")
      .get(sessionId) as ConversionJobRow | undefined;
    return row ? conversionJobFromRow(row) : undefined;
  }

  async recordConversionTask(sessionId: string, externalTaskId: string): Promise<ConversionJob> {
    const session = await this.store.getSession(sessionId);
    if (session.conversionStatus === "ready") {
      throw new GradingConflictError("Submission conversion is already complete");
    }
    const now = this.now();
    const existing = await this.getConversionJob(sessionId);
    if (existing) {
      this.database
        .prepare(
          "UPDATE grading_jobs SET status = 'running', external_task_id = ?, attempt_count = attempt_count + 1, updated_at = ? WHERE id = ?",
        )
        .run(externalTaskId, now, existing.id);
    } else {
      this.database
        .prepare(
          "INSERT INTO grading_jobs (id, session_id, kind, status, external_task_id, attempt_count, created_at, updated_at) VALUES (?, ?, 'conversion', 'running', ?, 1, ?, ?)",
        )
        .run(randomUUID(), sessionId, externalTaskId, now, now);
    }
    this.database
      .prepare("UPDATE grading_sessions SET conversion_status = 'running', updated_at = ? WHERE id = ?")
      .run(now, sessionId);
    return (await this.getConversionJob(sessionId))!;
  }

  async beginConversionAttempt(sessionId: string): Promise<GradingSession> {
    const session = await this.store.getSession(sessionId);
    if (session.conversionStatus === "ready") {
      throw new GradingConflictError("Submission conversion is already complete");
    }
    const now = this.now();
    this.database
      .prepare(
        `UPDATE grading_sessions SET
      conversion_status = 'running', conversion_attempt_count = conversion_attempt_count + 1,
      conversion_error_code = NULL, conversion_error_message = NULL, conversion_retryable = 0,
      conversion_last_failed_at = NULL, conversion_next_retry_at = NULL, updated_at = ?
      WHERE id = ?`,
      )
      .run(now, sessionId);
    return this.store.getSession(sessionId);
  }

  async markConversionJob(sessionId: string, status: ConversionJob["status"]): Promise<ConversionJob> {
    const existing = await this.getConversionJob(sessionId);
    if (!existing) throw new GradingSessionError("Conversion job was not found");
    this.database
      .prepare("UPDATE grading_jobs SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, this.now(), existing.id);
    return (await this.getConversionJob(sessionId))!;
  }

  async completeConversion(
    sessionId: string,
    imported: {
      markdown: string;
      assets: Array<{ path: string; bytes: Uint8Array }>;
      documentMeta?: ConversionDocumentMeta;
    },
  ): Promise<GradingSession> {
    const session = await this.store.getSession(sessionId);
    if (session.conversionStatus === "ready") return session;
    validateSubmissionAssets(imported.assets);
    const allowedAssets = imported.assets.map(({ path: assetPath }) => assetPath);
    validateMarkdown(imported.markdown, allowedAssets);
    const base = submissionBasePath(session.assignmentId, session.batchId, session.studentKey);
    const metadataPath = `${base}/metadata.json`;
    const metadata = JSON.parse(await this.filesystem.readText(metadataPath)) as {
      originalHash: string;
      [key: string]: unknown;
    };
    const assetHashes: string[] = [];
    for (const asset of imported.assets) {
      await this.filesystem.writeBytes(`${base}/converted/${asset.path}`, asset.bytes);
      assetHashes.push(`${asset.path}:${sha256(Buffer.from(asset.bytes))}`);
    }
    const submissionVersion = 1;
    await this.filesystem.writeText(`${base}/converted/submission-v1.md`, imported.markdown);
    const submissionHash = hashSubmission(metadata.originalHash, imported.markdown, assetHashes);
    await this.filesystem.writeText(
      metadataPath,
      JSON.stringify(
        {
          ...metadata,
          assets: imported.assets.map(({ path: assetPath }) => assetPath),
          ...(imported.documentMeta ? { documentMeta: imported.documentMeta } : {}),
          submissionVersion,
          submissionHash,
        },
        null,
        2,
      ),
    );
    const gradingStatus: GradingStatus = session.autoStartAfterConversion ? "queued" : "not_started";
    const now = this.now();
    const transaction = this.database.transaction(() => {
      this.database
        .prepare(
          `UPDATE grading_sessions SET
        conversion_status = 'ready', grading_status = ?, submission_version = ?, submission_hash = ?,
        conversion_error_code = NULL, conversion_error_message = NULL, conversion_retryable = 0,
        conversion_last_failed_at = NULL, conversion_next_retry_at = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(gradingStatus, submissionVersion, submissionHash, now, sessionId);
      this.database
        .prepare(
          "UPDATE grading_jobs SET status = 'completed', updated_at = ? WHERE session_id = ? AND kind = 'conversion'",
        )
        .run(now, sessionId);
    });
    transaction();
    return this.store.getSession(sessionId);
  }

  async recordConversionFailure(
    sessionId: string,
    failure: {
      status: ConversionFailureStatus;
      code: ConversionErrorCode;
      message: string;
      retryable: boolean;
      nextRetryAt?: string;
    },
  ): Promise<GradingSession> {
    await this.store.getSession(sessionId);
    const message = failure.message.trim();
    if (!message || message.length > 300) {
      throw new GradingSessionError("Conversion error message must contain 1 to 300 characters");
    }
    if (
      (failure.status === "waiting_for_converter" && !failure.retryable) ||
      (failure.status === "result_rejected" && failure.retryable)
    ) {
      throw new GradingSessionError("Only converter availability failures can be retried");
    }
    if (failure.nextRetryAt && failure.status !== "waiting_for_converter") {
      throw new GradingSessionError("Only retryable conversion failures can have a next retry time");
    }
    const now = this.now();
    const transaction = this.database.transaction(() => {
      this.database
        .prepare(
          `UPDATE grading_sessions SET
        conversion_status = ?, conversion_error_code = ?, conversion_error_message = ?, conversion_retryable = ?,
        conversion_last_failed_at = ?, conversion_next_retry_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          failure.status,
          failure.code,
          message,
          failure.retryable ? 1 : 0,
          now,
          failure.nextRetryAt ?? null,
          now,
          sessionId,
        );
      this.database
        .prepare(
          "UPDATE grading_jobs SET status = 'failed', updated_at = ? WHERE session_id = ? AND kind = 'conversion'",
        )
        .run(now, sessionId);
    });
    transaction();
    return this.store.getSession(sessionId);
  }

  async retryConversionUnlocked(sessionId: string): Promise<GradingSession> {
    const session = await this.store.getSession(sessionId);
    if (
      !["waiting_for_converter", "conversion_failed"].includes(session.conversionStatus) ||
      !session.conversionError?.retryable
    ) {
      throw new GradingConflictError("This conversion failure cannot be retried");
    }
    const now = this.now();
    const transaction = this.database.transaction(() => {
      this.database
        .prepare(
          `UPDATE grading_sessions SET
        conversion_status = 'queued', conversion_attempt_count = 0, conversion_error_code = NULL,
        conversion_error_message = NULL, conversion_retryable = 0, conversion_last_failed_at = NULL,
        conversion_next_retry_at = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(now, sessionId);
      this.database
        .prepare(
          "UPDATE grading_jobs SET status = 'queued', external_task_id = NULL, attempt_count = 0, updated_at = ? WHERE session_id = ? AND kind = 'conversion'",
        )
        .run(now, sessionId);
    });
    transaction();
    return this.store.getSession(sessionId);
  }

  async readSubmission(sessionId: string): Promise<string> {
    const session = await this.store.getSession(sessionId);
    if (!session.submissionVersion) throw new GradingSessionError("Submission conversion is not ready");
    return this.filesystem.readText(
      `${submissionBasePath(session.assignmentId, session.batchId, session.studentKey)}/converted/submission-v${session.submissionVersion}.md`,
    );
  }

  async readSubmissionAsset(sessionId: string, assetPath: string): Promise<Uint8Array> {
    const session = await this.store.getSession(sessionId);
    validateSubmissionAssetPath(assetPath);
    return new Uint8Array(
      await this.filesystem.readBytes(
        `${submissionBasePath(session.assignmentId, session.batchId, session.studentKey)}/converted/${assetPath}`,
      ),
    );
  }

  async getLockedSubmission(sessionId: string): Promise<LockedSubmission> {
    const session = await this.store.getSession(sessionId);
    if (!session.submissionVersion || !session.submissionHash || session.conversionStatus !== "ready") {
      throw new GradingSessionError("Submission conversion is not ready");
    }
    const markdown = await this.readSubmission(sessionId);
    const base = submissionBasePath(session.assignmentId, session.batchId, session.studentKey);
    const metadata = JSON.parse(await this.filesystem.readText(`${base}/metadata.json`)) as {
      assets?: string[];
      originalFilename?: string;
      documentMeta?: ConversionDocumentMeta;
    };
    const originalExtension = metadata.originalFilename
      ? path.extname(metadata.originalFilename).toLowerCase()
      : undefined;
    return {
      path: `submission-v${session.submissionVersion}.md`,
      lineCount: markdown.split(/\r?\n/).length,
      hash: session.submissionHash,
      lines: markdown.split(/\r?\n/),
      assetPaths: metadata.assets ?? [],
      ...(originalExtension ? { originalExtension } : {}),
      ...(metadata.documentMeta?.pageCount !== undefined ? { pageCount: metadata.documentMeta.pageCount } : {}),
      ...(metadata.documentMeta?.lowTextPages !== undefined
        ? { lowTextPages: metadata.documentMeta.lowTextPages }
        : {}),
    };
  }

  async saveSubmissionUnlocked(
    sessionId: string,
    expectedVersion: number,
    markdown: string,
  ): Promise<GradingSession> {
    const session = await this.store.getSession(sessionId);
    if (session.gradingStatus !== "not_started") {
      throw new GradingConflictError("The submission is locked after grading starts");
    }
    if (session.conversionStatus !== "ready" || session.submissionVersion === undefined) {
      throw new GradingSessionError("Submission conversion is not ready");
    }
    if (session.submissionVersion !== expectedVersion) throw new GradingConflictError();
    const base = submissionBasePath(session.assignmentId, session.batchId, session.studentKey);
    const metadata = JSON.parse(await this.filesystem.readText(`${base}/metadata.json`)) as {
      originalHash: string;
      assets?: string[];
    };
    validateMarkdown(markdown, metadata.assets ?? []);
    const nextVersion = expectedVersion + 1;
    const assetHashes: string[] = [];
    for (const assetPath of metadata.assets ?? []) {
      assetHashes.push(
        `${assetPath}:${sha256(Buffer.from(await this.readSubmissionAsset(sessionId, assetPath)))}`,
      );
    }
    const submissionHash = hashSubmission(metadata.originalHash, markdown, assetHashes);
    await this.filesystem.writeText(`${base}/converted/submission-v${nextVersion}.md`, markdown);
    const updatedAt = this.now();
    const result = this.database
      .prepare(
        "UPDATE grading_sessions SET submission_version = ?, submission_hash = ?, updated_at = ? WHERE id = ? AND submission_version = ? AND grading_status = 'not_started'",
      )
      .run(nextVersion, submissionHash, updatedAt, sessionId, expectedVersion);
    if (result.changes !== 1) throw new GradingConflictError();
    return this.store.getSession(sessionId);
  }
}
