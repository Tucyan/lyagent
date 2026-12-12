import { AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD, AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD } from "../schemas/grading.js";

export type ConversionStatus =
  | "queued"
  | "running"
  | "waiting_for_converter"
  | "ready"
  | "conversion_failed"
  | "result_rejected";
export type ConversionFailureStatus = Extract<
  ConversionStatus,
  "waiting_for_converter" | "conversion_failed" | "result_rejected"
>;
export type ConversionErrorCode =
  | "CONVERTER_UNAVAILABLE"
  | "CONVERSION_TIMEOUT"
  | "CONVERTER_TASK_LOST"
  | "CONVERSION_FAILED"
  | "RESULT_REJECTED"
  | "ORIGINAL_UNAVAILABLE"
  | "INTERNAL_CONVERSION_ERROR"
  | "CONVERSION_RESULT_SAVE_FAILED"
  | "LEGACY_CONVERSION_FAILURE";

export interface ConversionErrorDetails {
  code: ConversionErrorCode;
  message: string;
  retryable: boolean;
  lastFailedAt: string;
  nextRetryAt?: string;
}
export type GradingStatus =
  | "not_started"
  | "queued"
  | "running"
  | "waiting_for_teacher"
  | "draft_ready"
  | "needs_review"
  | "confirmed"
  | "failed"
  | "cancelled";
export type SubmissionTitleStatus =
  "provided" | "pending" | "resolving" | "resolved" | "failed";
export type SubmissionTitleErrorCode =
  | "SUBMISSION_TITLE_MODEL_FAILED"
  | "SUBMISSION_TITLE_TOOL_MISSING"
  | "LEGACY_SUBMISSION_TITLE_FAILURE";
export interface SubmissionTitleErrorDetails {
  code: SubmissionTitleErrorCode;
  message: string;
  lastFailedAt: string;
}

export interface GradingSession {
  id: string;
  courseId: string;
  assignmentId: string;
  rubricVersion: number;
  rubricHash: string;
  batchId: string;
  studentKey: string;
  studentName: string;
  studentNumber: string;
  title: string;
  submissionTitle?: string;
  submissionTitleStatus: SubmissionTitleStatus;
  submissionTitleError?: SubmissionTitleErrorDetails;
  autoStartAfterConversion: boolean;
  autoConfirmHighConfidence: boolean;
  autoConfirmOverallThreshold: number;
  autoConfirmMinimumThreshold: number;
  conversionStatus: ConversionStatus;
  conversionAttemptCount: number;
  conversionError?: ConversionErrorDetails;
  gradingStatus: GradingStatus;
  activeRunId?: string;
  submissionVersion?: number;
  submissionHash?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRow {
  id: string;
  course_id: string;
  assignment_id: string;
  rubric_version: number;
  rubric_hash: string;
  batch_id: string;
  student_key: string;
  student_name: string;
  student_number: string;
  title: string;
  submission_title: string | null;
  submission_title_status: SubmissionTitleStatus;
  submission_title_error_code: SubmissionTitleErrorCode | null;
  submission_title_error_message: string | null;
  submission_title_last_failed_at: string | null;
  auto_start: number;
  auto_confirm_high_confidence: number;
  auto_confirm_overall_threshold: number | null;
  auto_confirm_minimum_threshold: number | null;
  conversion_status: ConversionStatus;
  conversion_attempt_count: number;
  conversion_error_code: ConversionErrorCode | null;
  conversion_error_message: string | null;
  conversion_retryable: number;
  conversion_last_failed_at: string | null;
  conversion_next_retry_at: string | null;
  grading_status: GradingStatus;
  active_run_id: string | null;
  submission_version: number | null;
  submission_hash: string | null;
  created_at: string;
  updated_at: string;
}

export function defaultSessionTitle(
  studentName: string,
  studentNumber: string,
  submissionTitle?: string,
): string {
  const base = submissionTitle?.trim()
    ? `${studentName} · ${submissionTitle.trim()}`
    : `${studentName} · ${studentNumber}`;
  return base.length <= 80 ? base : `${base.slice(0, 79)}…`;
}

export class GradingSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GradingSessionError";
  }
}

export type SubmissionAssetErrorCode =
  | "SUBMISSION_ASSET_MANIFEST_INVALID"
  | "SUBMISSION_ASSET_PATH_INVALID"
  | "SUBMISSION_ASSET_DUPLICATE_PATH"
  | "SUBMISSION_ASSET_TYPE_UNSUPPORTED"
  | "SUBMISSION_ASSET_CONTENT_MISMATCH"
  | "SUBMISSION_ASSET_COUNT_EXCEEDED"
  | "SUBMISSION_ASSET_TOO_LARGE"
  | "SUBMISSION_ASSET_TOTAL_TOO_LARGE"
  | "SUBMISSION_ASSET_MISSING";

export class SubmissionAssetError extends GradingSessionError {
  constructor(
    readonly code: SubmissionAssetErrorCode,
    message: string,
    readonly assetPath = "assets",
  ) {
    super(message);
    this.name = "SubmissionAssetError";
  }
}

export class GradingSessionNotFoundError extends GradingSessionError {
  constructor() {
    super("Grading session was not found");
    this.name = "GradingSessionNotFoundError";
  }
}

export class UnsupportedSubmissionTypeError extends GradingSessionError {
  public readonly code = "UNSUPPORTED_SUBMISSION_TYPE";
  constructor(extension: string) {
    super(
      `Unsupported submission type ${extension || "(none)"}; convert legacy .doc files to .docx or .pdf`,
    );
    this.name = "UnsupportedSubmissionTypeError";
  }
}

export class SubmissionContentMismatchError extends GradingSessionError {
  readonly code = "SUBMISSION_CONTENT_MISMATCH";

  constructor() {
    super("Submission content does not match its filename extension");
    this.name = "SubmissionContentMismatchError";
  }
}

export class SubmissionConverterNotConfiguredError extends GradingSessionError {
  readonly code = "CONVERTER_NOT_CONFIGURED";
  constructor() {
    super("A document converter is required for this file type");
    this.name = "SubmissionConverterNotConfiguredError";
  }
}

export class GradingConflictError extends GradingSessionError {
  constructor(message = "Grading session version has changed") {
    super(message);
    this.name = "GradingConflictError";
  }
}

export interface GradingSessionServiceOptions {
  now?: () => string;
  maxUploadBytes?: number;
}

export interface ConversionJob {
  id: string;
  sessionId: string;
  status: "queued" | "running" | "completed" | "failed";
  externalTaskId?: string;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ConversionJobRow {
  id: string;
  session_id: string;
  status: ConversionJob["status"];
  external_task_id: string | null;
  attempt_count: number;
  created_at: string;
  updated_at: string;
}

export function fromRow(row: SessionRow): GradingSession {
  return {
    id: row.id,
    courseId: row.course_id,
    assignmentId: row.assignment_id,
    rubricVersion: row.rubric_version,
    rubricHash: row.rubric_hash,
    batchId: row.batch_id,
    studentKey: row.student_key,
    studentName: row.student_name,
    studentNumber: row.student_number,
    title: row.title,
    ...(row.submission_title === null
      ? {}
      : { submissionTitle: row.submission_title }),
    submissionTitleStatus: row.submission_title_status,
    ...(row.submission_title_error_code === null ||
    row.submission_title_error_message === null ||
    row.submission_title_last_failed_at === null
      ? {}
      : {
          submissionTitleError: {
            code: row.submission_title_error_code,
            message: row.submission_title_error_message,
            lastFailedAt: row.submission_title_last_failed_at,
          },
        }),
    autoStartAfterConversion: row.auto_start === 1,
    autoConfirmHighConfidence: row.auto_confirm_high_confidence === 1,
    autoConfirmOverallThreshold: row.auto_confirm_overall_threshold ?? AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD,
    autoConfirmMinimumThreshold: row.auto_confirm_minimum_threshold ?? AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD,
    conversionStatus: row.conversion_status,
    conversionAttemptCount: row.conversion_attempt_count,
    ...(row.conversion_error_code === null ||
    row.conversion_error_message === null ||
    row.conversion_last_failed_at === null
      ? {}
      : {
          conversionError: {
            code: row.conversion_error_code,
            message: row.conversion_error_message,
            retryable: row.conversion_retryable === 1,
            lastFailedAt: row.conversion_last_failed_at,
            ...(row.conversion_next_retry_at === null
              ? {}
              : { nextRetryAt: row.conversion_next_retry_at }),
          },
        }),
    gradingStatus: row.grading_status,
    ...(row.active_run_id === null ? {} : { activeRunId: row.active_run_id }),
    ...(row.submission_version === null
      ? {}
      : { submissionVersion: row.submission_version }),
    ...(row.submission_hash === null
      ? {}
      : { submissionHash: row.submission_hash }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function conversionJobFromRow(row: ConversionJobRow): ConversionJob {
  return {
    id: row.id,
    sessionId: row.session_id,
    status: row.status,
    ...(row.external_task_id === null
      ? {}
      : { externalTaskId: row.external_task_id }),
    attemptCount: row.attempt_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
