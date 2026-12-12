import { GradingSessionStore, type GradingSessionFilter } from "./grading-session-store.js";
import { prepareSubmission, type CreateSessionInput } from "./prepare-submission.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type Database from "better-sqlite3";
import { openGradingDatabase } from "./grading-schema.js";
import { SafeFilesystem } from "../core/safe-filesystem.js";
import type { LockedSubmission } from "../schemas/grading.js";
import {
  AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD,
  AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD,
  normalizeAutoConfirmThreshold,
} from "../schemas/grading.js";
import type { ConversionDocumentMeta } from "./document-conversion-client.js";
import { renderPdfPageToPng } from "./local-document-parsers.js";
import type { RubricService } from "./rubric-service.js";
import {
  type GradingSessionServiceOptions,
  type GradingSession,
  GradingSessionError,
  type ConversionStatus,
  type GradingStatus,
  defaultSessionTitle,
  GradingSessionNotFoundError,
  GradingConflictError,
  type SubmissionTitleErrorCode,
  type ConversionJob,
  type ConversionJobRow,
  conversionJobFromRow,
  type ConversionFailureStatus,
  type ConversionErrorCode,
} from "./grading-session-model.js";
export {
  type ConversionStatus,
  type ConversionFailureStatus,
  type ConversionErrorCode,
  type ConversionErrorDetails,
  type GradingStatus,
  type SubmissionTitleStatus,
  type SubmissionTitleErrorCode,
  type SubmissionTitleErrorDetails,
  type GradingSession,
  GradingSessionError,
  type SubmissionAssetErrorCode,
  SubmissionAssetError,
  GradingSessionNotFoundError,
  UnsupportedSubmissionTypeError,
  SubmissionContentMismatchError,
  SubmissionConverterNotConfiguredError,
  GradingConflictError,
  type GradingSessionServiceOptions,
  type ConversionJob,
} from "./grading-session-model.js";
import {
  supportedExtensions,
  submissionAssetExtensions,
  validateSubmissionAssets,
  validateMarkdown,
  sha256,
  hashSubmission,
  validateSubmissionAssetPath,
} from "./submission-validation.js";
export {
  isDirectImageExtension,
  buildDirectImageSubmission,
  validateSubmissionAssets,
  referencedMarkdownAssetPaths,
  validateFileSignature,
} from "./submission-validation.js";

export class GradingSessionService {
  private readonly store: GradingSessionStore;
  private readonly database: Database.Database;
  private readonly filesystem: SafeFilesystem;
  private readonly now: () => string;
  private readonly maxUploadBytes: number;
  private readonly sessionMutationTails = new Map<string, Promise<void>>();

  constructor(
    private readonly root: string,
    private readonly rubrics: RubricService,
    options: GradingSessionServiceOptions = {},
  ) {
    this.filesystem = new SafeFilesystem(root, {
      allowedExtensions: new Set([
        ...supportedExtensions,
        ...submissionAssetExtensions,
        ".json",
        ".txt",
        ".jsonl",
      ]),
    });
    this.now = options.now ?? (() => new Date().toISOString());
    this.maxUploadBytes = options.maxUploadBytes ?? 10 * 1024 * 1024;
    this.database = openGradingDatabase(root, "sessions");
    this.store = new GradingSessionStore(this.database);
  }

  async createSession(input: CreateSessionInput): Promise<GradingSession> {
    const { studentName, studentNumber, submissionTitle, filename, extension, size, courseId, frozen,
      isDirectSubmission, markdown, directAssets, originalHash } = await prepareSubmission(input, this.rubrics, this.maxUploadBytes);
    const id = randomUUID();
    const batchId = randomUUID();
    const studentKey = randomUUID();
    const base = this.submissionBase(input.assignmentId, batchId, studentKey);
    const storedOriginal = `original/submission${extension}`;
    await this.filesystem.copyInto(
      input.originalPath,
      `${base}/${storedOriginal}`,
    );
    const now = this.now();
    let conversionStatus: ConversionStatus = "queued";
    let gradingStatus: GradingStatus = "not_started";
    let submissionVersion: number | undefined;
    let submissionHash: string | undefined;
    let storedAssets: string[] = [];
    if (isDirectSubmission) {
      storedAssets = directAssets.map(({ path: assetPath }) => assetPath);
      submissionVersion = 1;
      await this.filesystem.writeText(
        `${base}/converted/submission-v1.md`,
        markdown!,
      );
      const assetHashes: string[] = [];
      for (const asset of directAssets) {
        await this.filesystem.writeBytes(
          `${base}/converted/${asset.path}`,
          asset.bytes,
        );
        assetHashes.push(`${asset.path}:${sha256(Buffer.from(asset.bytes))}`);
      }
      submissionHash = hashSubmission(originalHash, markdown!, assetHashes);
      conversionStatus = "ready";
      if (input.autoStartAfterConversion) gradingStatus = "queued";
    }
    const title = defaultSessionTitle(studentName, studentNumber, submissionTitle);
    const session: GradingSession = {
      id,
      courseId,
      assignmentId: input.assignmentId,
      rubricVersion: frozen.version,
      rubricHash: frozen.hash,
      batchId,
      studentKey,
      studentName,
      studentNumber,
      title,
      ...(submissionTitle ? { submissionTitle } : {}),
      submissionTitleStatus: submissionTitle ? "provided" : "pending",
      autoStartAfterConversion: input.autoStartAfterConversion,
      autoConfirmHighConfidence: input.autoConfirmHighConfidence ?? false,
      autoConfirmOverallThreshold: normalizeAutoConfirmThreshold(
        input.autoConfirmOverallThreshold,
        AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD,
        "autoConfirmOverallThreshold",
      ),
      autoConfirmMinimumThreshold: normalizeAutoConfirmThreshold(
        input.autoConfirmMinimumThreshold,
        AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD,
        "autoConfirmMinimumThreshold",
      ),
      conversionStatus,
      conversionAttemptCount: 0,
      gradingStatus,
      ...(submissionVersion === undefined ? {} : { submissionVersion }),
      ...(submissionHash === undefined ? {} : { submissionHash }),
      createdAt: now,
      updatedAt: now,
    };
    await this.filesystem.writeText(
      `${base}/metadata.json`,
      JSON.stringify(
        {
          sessionId: id,
          assignmentId: input.assignmentId,
          batchId,
          studentKey,
          originalFilename: filename,
          storedOriginal,
          originalHash,
          size,
          assets: storedAssets,
          createdAt: now,
        },
        null,
        2,
      ),
    );
    this.store.insertSession(session);
    return session;
  }

  async getSession(sessionId: string): Promise<GradingSession> {
    return this.store.getSession(sessionId);
  }

  async listSessions(filter: GradingSessionFilter = {}): Promise<GradingSession[]> {
    return this.store.listSessions(filter);
  }

  countByRubric(courseId?: string): Map<string, { sessionCount: number; confirmedCount: number }> {
    return this.store.countByRubric(courseId);
  }

  summarizeByCourse(): Record<string, { sessionCount: number; confirmedCount: number; pendingReviewCount: number }> {
    return this.store.summarizeByCourse();
  }

  async renameSession(
    sessionId: string,
    title: string,
  ): Promise<GradingSession> {
    await this.getSession(sessionId);
    const normalized = title.trim();
    if (!normalized || normalized.length > 80)
      throw new GradingSessionError(
        "Session title must contain 1 to 80 characters",
      );
    this.database
      .prepare(
        "UPDATE grading_sessions SET title = ?, updated_at = ? WHERE id = ?",
      )
      .run(normalized, this.now(), sessionId);
    return this.getSession(sessionId);
  }

  async getOriginalFilename(sessionId: string): Promise<string> {
    return (await this.readOriginal(sessionId)).filename;
  }

  async getOriginalMetadata(sessionId: string): Promise<{ originalFilename: string; originalExtension: string }> {
    const session = await this.getSession(sessionId);
    const base = this.submissionBase(
      session.assignmentId,
      session.batchId,
      session.studentKey,
    );
    const metadata = JSON.parse(
      await this.filesystem.readText(`${base}/metadata.json`),
    ) as { originalFilename?: string };
    const originalFilename = metadata.originalFilename ?? "submission";
    return {
      originalFilename,
      originalExtension: path.extname(originalFilename).toLowerCase(),
    };
  }

  async renderSubmissionPdfPage(sessionId: string, pageNumber: number): Promise<Uint8Array> {
    const original = await this.readOriginal(sessionId);
    const extension = path.extname(original.filename).toLowerCase();
    if (extension !== ".pdf") {
      throw new GradingSessionError("Only PDF submissions support page rendering");
    }
    return renderPdfPageToPng(original.bytes, pageNumber);
  }

  async resolveSubmissionTitle(
    sessionId: string,
    title: string,
  ): Promise<GradingSession> {
    const session = await this.getSession(sessionId);
    const normalized = title.trim();
    if (!normalized || normalized.length > 200)
      throw new GradingSessionError(
        "Submission title must contain 1 to 200 characters",
      );
    if (
      session.submissionTitleStatus !== "pending" &&
      session.submissionTitleStatus !== "resolving" &&
      session.submissionTitleStatus !== "failed"
    )
      throw new GradingConflictError("Submission title has already been set");
    const fallbackTitle = `${session.studentName} · ${session.studentNumber}`;
    const nextTitle = session.title === fallbackTitle
      ? defaultSessionTitle(session.studentName, session.studentNumber, normalized)
      : session.title;
    const result = this.database
      .prepare(
        `UPDATE grading_sessions SET title = ?, submission_title = ?, submission_title_status = 'resolved',
         submission_title_error_code = NULL, submission_title_error_message = NULL,
         submission_title_last_failed_at = NULL, updated_at = ?
         WHERE id = ? AND deletion_pending = 0 AND submission_title_status IN ('pending', 'resolving', 'failed')`,
      )
      .run(nextTitle, normalized, this.now(), sessionId);
    if (result.changes !== 1)
      throw new GradingConflictError("Submission title changed concurrently");
    return this.getSession(sessionId);
  }

  async beginSubmissionTitleResolution(
    sessionId: string,
  ): Promise<GradingSession> {
    const result = this.database
      .prepare(
        `UPDATE grading_sessions SET submission_title_status = 'resolving',
         submission_title_error_code = NULL, submission_title_error_message = NULL,
         submission_title_last_failed_at = NULL, updated_at = ?
         WHERE id = ? AND deletion_pending = 0 AND submission_title_status IN ('pending', 'failed')`,
      )
      .run(this.now(), sessionId);
    if (result.changes !== 1)
      throw new GradingConflictError(
        "Submission title resolution cannot start in the current state",
      );
    return this.getSession(sessionId);
  }

  async markSubmissionTitleFailed(
    sessionId: string,
    failure: {
      code: SubmissionTitleErrorCode;
      message: string;
    } = {
      code: "LEGACY_SUBMISSION_TITLE_FAILURE",
      message: "作业名称识别失败，请重试",
    },
  ): Promise<GradingSession> {
    const session = await this.getSession(sessionId);
    if (
      session.submissionTitleStatus === "provided" ||
      session.submissionTitleStatus === "resolved"
    )
      return session;
    this.database
      .prepare(
        `UPDATE grading_sessions SET submission_title_status = 'failed',
         submission_title_error_code = ?, submission_title_error_message = ?,
         submission_title_last_failed_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(failure.code, failure.message, this.now(), this.now(), sessionId);
    return this.getSession(sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    return this.withSessionMutation(sessionId, () =>
      this.deleteSessionUnlocked(sessionId),
    );
  }

  private async deleteSessionUnlocked(sessionId: string): Promise<void> {
    let session: GradingSession;
    try { session = this.store.getSessionIncludingDeletion(sessionId); }
    catch (error: unknown) {
      // Replacement cleanup is journaled separately from this service's file
      // deletion. If the prior attempt fully removed the row but the caller
      // crashed before clearing its journal, retrying deletion is complete.
      if (error instanceof GradingSessionNotFoundError) return;
      throw error;
    }
    const claimDeletion = this.database.transaction(() => {
      const hasBatchJobs = this.database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'grading_batch_jobs'").get();
      if (hasBatchJobs && this.database.prepare("SELECT 1 FROM grading_batch_jobs WHERE session_id = ? LIMIT 1").get(sessionId))
        throw new GradingConflictError("A grading session reserved by a batch cannot be deleted");
      return this.database.prepare(
        `UPDATE grading_sessions SET deletion_pending = 1, updated_at = ?
         WHERE id = ?
           AND (
             deletion_pending = 1
             OR (
               active_run_id IS NULL
               AND grading_status NOT IN ('running', 'queued')
               AND conversion_status NOT IN ('queued', 'running', 'waiting_for_converter')
               AND (
                 submission_title_status NOT IN ('pending', 'resolving')
                 OR (submission_title_status = 'pending' AND conversion_status IN ('conversion_failed', 'result_rejected'))
               )
               AND NOT EXISTS (
                 SELECT 1 FROM agent_runs
                 WHERE session_id = grading_sessions.id
                   AND status IN ('queued', 'running')
               )
             )
           )`,
      ).run(this.now(), sessionId);
    });
    const claimed = claimDeletion.immediate();
    if (claimed.changes !== 1)
      throw new GradingConflictError(
        "An active grading session cannot be deleted",
      );
    const submissionDirectory = `assignments/${session.assignmentId}/submissions/${session.batchId}`;
    const resultDirectory = `assignments/${session.assignmentId}/results/${session.batchId}`;
    for (const directory of [submissionDirectory, resultDirectory]) {
      try {
        await this.filesystem.removeDirectory(directory);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const deleted = this.database
      .prepare(
        "DELETE FROM grading_sessions WHERE id = ? AND deletion_pending = 1",
      )
      .run(sessionId);
    if (deleted.changes !== 1)
      throw new GradingConflictError("The grading session could not be deleted safely");
  }

  referencesRubricAssignment(assignmentId: string): boolean {
    return this.store.referencesRubricAssignment(assignmentId);
  }

  hasActiveSessionsForCourse(courseId: string, assignmentIds: readonly string[]): boolean {
    return this.store.hasActiveSessionsForCourse(courseId, assignmentIds);
  }

  listSessionIdsForCourse(courseId: string, assignmentIds: readonly string[]): string[] {
    return this.store.listSessionIdsForCourse(courseId, assignmentIds);
  }

  async listPendingConversions(): Promise<GradingSession[]> {
    return this.store.listPendingConversions();
  }
  async readOriginal(
    sessionId: string,
  ): Promise<{ filename: string; bytes: Uint8Array }> {
    const session = await this.getSession(sessionId);
    const base = this.submissionBase(
      session.assignmentId,
      session.batchId,
      session.studentKey,
    );
    const metadata = JSON.parse(
      await this.filesystem.readText(`${base}/metadata.json`),
    ) as { originalFilename: string; storedOriginal: string };
    return {
      filename: metadata.originalFilename,
      bytes: new Uint8Array(
        await this.filesystem.readBytes(`${base}/${metadata.storedOriginal}`),
      ),
    };
  }

  async getConversionJob(
    sessionId: string,
  ): Promise<ConversionJob | undefined> {
    await this.getSession(sessionId);
    const row = this.database
      .prepare(
        "SELECT * FROM grading_jobs WHERE session_id = ? AND kind = 'conversion'",
      )
      .get(sessionId) as ConversionJobRow | undefined;
    return row ? conversionJobFromRow(row) : undefined;
  }

  async recordConversionTask(
    sessionId: string,
    externalTaskId: string,
  ): Promise<ConversionJob> {
    const session = await this.getSession(sessionId);
    if (session.conversionStatus === "ready")
      throw new GradingConflictError(
        "Submission conversion is already complete",
      );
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
      .prepare(
        "UPDATE grading_sessions SET conversion_status = 'running', updated_at = ? WHERE id = ?",
      )
      .run(now, sessionId);
    return (await this.getConversionJob(sessionId))!;
  }

  async beginConversionAttempt(sessionId: string): Promise<GradingSession> {
    const session = await this.getSession(sessionId);
    if (session.conversionStatus === "ready")
      throw new GradingConflictError(
        "Submission conversion is already complete",
      );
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
    return this.getSession(sessionId);
  }

  async markConversionJob(
    sessionId: string,
    status: ConversionJob["status"],
  ): Promise<ConversionJob> {
    const existing = await this.getConversionJob(sessionId);
    if (!existing)
      throw new GradingSessionError("Conversion job was not found");
    this.database
      .prepare(
        "UPDATE grading_jobs SET status = ?, updated_at = ? WHERE id = ?",
      )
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
    const session = await this.getSession(sessionId);
    if (session.conversionStatus === "ready") return session;
    validateSubmissionAssets(imported.assets);
    const allowedAssets = imported.assets.map(
      ({ path: assetPath }) => assetPath,
    );
    validateMarkdown(imported.markdown, allowedAssets);
    const base = this.submissionBase(
      session.assignmentId,
      session.batchId,
      session.studentKey,
    );
    const metadataPath = `${base}/metadata.json`;
    const metadata = JSON.parse(
      await this.filesystem.readText(metadataPath),
    ) as { originalHash: string; [key: string]: unknown };
    const assetHashes: string[] = [];
    for (const asset of imported.assets) {
      await this.filesystem.writeBytes(
        `${base}/converted/${asset.path}`,
        asset.bytes,
      );
      assetHashes.push(`${asset.path}:${sha256(Buffer.from(asset.bytes))}`);
    }
    const submissionVersion = 1;
    await this.filesystem.writeText(
      `${base}/converted/submission-v1.md`,
      imported.markdown,
    );
    const submissionHash = hashSubmission(
      metadata.originalHash,
      imported.markdown,
      assetHashes,
    );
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
    const gradingStatus: GradingStatus = session.autoStartAfterConversion
      ? "queued"
      : "not_started";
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
    return this.getSession(sessionId);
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
    await this.getSession(sessionId);
    const message = failure.message.trim();
    if (!message || message.length > 300)
      throw new GradingSessionError(
        "Conversion error message must contain 1 to 300 characters",
      );
    if ((failure.status === "waiting_for_converter" && !failure.retryable)
      || (failure.status === "result_rejected" && failure.retryable))
      throw new GradingSessionError(
        "Only converter availability failures can be retried",
      );
    if (failure.nextRetryAt && failure.status !== "waiting_for_converter")
      throw new GradingSessionError(
        "Only retryable conversion failures can have a next retry time",
      );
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
    return this.getSession(sessionId);
  }

  async retryConversion(sessionId: string): Promise<GradingSession> {
    return this.withSessionMutation(sessionId, () => this.retryConversionUnlocked(sessionId));
  }

  private async retryConversionUnlocked(sessionId: string): Promise<GradingSession> {
    const session = await this.getSession(sessionId);
    if (
      !["waiting_for_converter", "conversion_failed"].includes(session.conversionStatus) ||
      !session.conversionError?.retryable
    )
      throw new GradingConflictError(
        "This conversion failure cannot be retried",
      );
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
    return this.getSession(sessionId);
  }

  async readSubmission(sessionId: string): Promise<string> {
    const session = await this.getSession(sessionId);
    if (!session.submissionVersion)
      throw new GradingSessionError("Submission conversion is not ready");
    return this.filesystem.readText(
      `${this.submissionBase(session.assignmentId, session.batchId, session.studentKey)}/converted/submission-v${session.submissionVersion}.md`,
    );
  }

  async readSubmissionAsset(
    sessionId: string,
    assetPath: string,
  ): Promise<Uint8Array> {
    const session = await this.getSession(sessionId);
    validateSubmissionAssetPath(assetPath);
    return new Uint8Array(
      await this.filesystem.readBytes(
        `${this.submissionBase(session.assignmentId, session.batchId, session.studentKey)}/converted/${assetPath}`,
      ),
    );
  }

  async getLockedSubmission(sessionId: string): Promise<LockedSubmission> {
    const session = await this.getSession(sessionId);
    if (
      !session.submissionVersion ||
      !session.submissionHash ||
      session.conversionStatus !== "ready"
    )
      throw new GradingSessionError("Submission conversion is not ready");
    const markdown = await this.readSubmission(sessionId);
    const base = this.submissionBase(
      session.assignmentId,
      session.batchId,
      session.studentKey,
    );
    const metadata = JSON.parse(
      await this.filesystem.readText(`${base}/metadata.json`),
    ) as {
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
      ...(metadata.documentMeta?.lowTextPages !== undefined ? { lowTextPages: metadata.documentMeta.lowTextPages } : {}),
    };
  }

  async setGradingStatus(
    sessionId: string,
    status: GradingStatus,
    activeRunId?: string,
  ): Promise<GradingSession> {
    const session = await this.getSession(sessionId);
    const allowed: Record<GradingStatus, GradingStatus[]> = {
      not_started: ["not_started", "queued"],
      queued: [
        "queued",
        "running",
        "waiting_for_teacher",
        "draft_ready",
        "needs_review",
        "failed",
        "cancelled",
      ],
      running: [
        "running",
        "waiting_for_teacher",
        "draft_ready",
        "needs_review",
        "failed",
        "cancelled",
      ],
      waiting_for_teacher: [
        "waiting_for_teacher",
        "draft_ready",
        "needs_review",
        "failed",
        "cancelled",
      ],
      draft_ready: [
        "draft_ready",
        "needs_review",
        "waiting_for_teacher",
        "confirmed",
      ],
      needs_review: [
        "needs_review",
        "draft_ready",
        "waiting_for_teacher",
        "confirmed",
      ],
      confirmed: ["confirmed"],
      failed: ["failed", "queued"],
      cancelled: ["cancelled", "queued"],
    };
    if (!allowed[session.gradingStatus].includes(status))
      throw new GradingConflictError(
        `Invalid grading status transition from ${session.gradingStatus} to ${status}`,
      );
    const updated = this.database
      .prepare(
        "UPDATE grading_sessions SET grading_status = ?, active_run_id = ?, updated_at = ? WHERE id = ? AND grading_status = ?",
      )
      .run(
        status,
        activeRunId ?? null,
        this.now(),
        sessionId,
        session.gradingStatus,
      );
    if (updated.changes !== 1)
      throw new GradingConflictError("Grading status changed concurrently");
    return this.getSession(sessionId);
  }

  async setActiveRun(
    sessionId: string,
    activeRunId?: string,
  ): Promise<GradingSession> {
    await this.getSession(sessionId);
    this.database
      .prepare(
        "UPDATE grading_sessions SET active_run_id = ?, updated_at = ? WHERE id = ?",
      )
      .run(activeRunId ?? null, this.now(), sessionId);
    return this.getSession(sessionId);
  }

  async clearActiveRun(
    sessionId: string,
    runId: string,
  ): Promise<GradingSession> {
    await this.getSession(sessionId);
    this.database
      .prepare(
        "UPDATE grading_sessions SET active_run_id = NULL, updated_at = ? WHERE id = ? AND active_run_id = ?",
      )
      .run(this.now(), sessionId, runId);
    return this.getSession(sessionId);
  }

  async saveSubmission(
    sessionId: string,
    expectedVersion: number,
    markdown: string,
  ): Promise<GradingSession> {
    return this.withSessionMutation(sessionId, () =>
      this.saveSubmissionUnlocked(sessionId, expectedVersion, markdown),
    );
  }

  private async saveSubmissionUnlocked(
    sessionId: string,
    expectedVersion: number,
    markdown: string,
  ): Promise<GradingSession> {
    const session = await this.getSession(sessionId);
    if (session.gradingStatus !== "not_started")
      throw new GradingConflictError(
        "The submission is locked after grading starts",
      );
    if (
      session.conversionStatus !== "ready" ||
      session.submissionVersion === undefined
    )
      throw new GradingSessionError("Submission conversion is not ready");
    if (session.submissionVersion !== expectedVersion)
      throw new GradingConflictError();
    const metadataForValidation = JSON.parse(
      await this.filesystem.readText(
        `${this.submissionBase(session.assignmentId, session.batchId, session.studentKey)}/metadata.json`,
      ),
    ) as { assets?: string[] };
    validateMarkdown(markdown, metadataForValidation.assets ?? []);
    const nextVersion = expectedVersion + 1;
    const metadata = JSON.parse(
      await this.filesystem.readText(
        `${this.submissionBase(session.assignmentId, session.batchId, session.studentKey)}/metadata.json`,
      ),
    ) as { originalHash: string; assets?: string[] };
    const assetHashes: string[] = [];
    for (const assetPath of metadata.assets ?? [])
      assetHashes.push(
        `${assetPath}:${sha256(Buffer.from(await this.readSubmissionAsset(sessionId, assetPath)))}`,
      );
    const submissionHash = hashSubmission(
      metadata.originalHash,
      markdown,
      assetHashes,
    );
    await this.filesystem.writeText(
      `${this.submissionBase(session.assignmentId, session.batchId, session.studentKey)}/converted/submission-v${nextVersion}.md`,
      markdown,
    );
    const updatedAt = this.now();
    const update = this.database.prepare(
      "UPDATE grading_sessions SET submission_version = ?, submission_hash = ?, updated_at = ? WHERE id = ? AND submission_version = ? AND grading_status = 'not_started'",
    );
    const result = update.run(
      nextVersion,
      submissionHash,
      updatedAt,
      sessionId,
      expectedVersion,
    );
    if (result.changes !== 1) throw new GradingConflictError();
    return this.getSession(sessionId);
  }

  async lockSubmissionForGrading(
    sessionId: string,
    options: { allowBatchReservation?: boolean; resumeWaitingForTeacher?: boolean } = {},
  ): Promise<GradingSession> {
    const session = await this.getSession(sessionId);
    if (
      session.conversionStatus !== "ready" ||
      session.submissionVersion === undefined
    )
      throw new GradingSessionError("Submission conversion is not ready");
    if (session.gradingStatus === "queued") return session;
    const allowedStatuses = [
      "not_started",
      "failed",
      "cancelled",
      ...(options.resumeWaitingForTeacher ? ["waiting_for_teacher"] : []),
      ...(options.allowBatchReservation ? ["draft_ready", "needs_review"] : []),
    ];
    if (!allowedStatuses.includes(session.gradingStatus))
      throw new GradingConflictError(
        "The submission cannot be queued in its current state",
      );
    const reserve = this.database.transaction(() => {
      if (!options.allowBatchReservation) {
        const hasBatchJobs = this.database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'grading_batch_jobs'").get();
        if (hasBatchJobs && this.database.prepare("SELECT 1 FROM grading_batch_jobs WHERE session_id = ? LIMIT 1").get(sessionId))
          throw new GradingConflictError("This grading session is reserved by a batch");
      }
      return this.database.prepare(
        "UPDATE grading_sessions SET grading_status = 'queued', active_run_id = NULL, updated_at = ? WHERE id = ? AND grading_status = ?",
      ).run(this.now(), sessionId, session.gradingStatus);
    });
    const result = reserve.immediate();
    if (result.changes !== 1) throw new GradingConflictError();
    return this.getSession(sessionId);
  }

  close(): void {
    if (this.database.open) this.database.close();
  }

  private async withSessionMutation<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.sessionMutationTails.get(sessionId) ??
      Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.sessionMutationTails.set(sessionId, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.sessionMutationTails.get(sessionId) === tail)
        this.sessionMutationTails.delete(sessionId);
    }
  }

  private submissionBase(
    assignmentId: string,
    batchId: string,
    studentKey: string,
  ): string {
    return `assignments/${assignmentId}/submissions/${batchId}/${studentKey}`;
  }
}
