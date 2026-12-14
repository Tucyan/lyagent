import type { RubricValue } from "../RubricPreviewEditor.js";
import type { BatchJobCounts } from "../../pages/grading-batch-page-model.js";

export type BatchFrozenRubric = {
  assignmentId: string;
  courseId?: string;
  title: string;
  version: number;
  sessionCount?: number;
  confirmedCount?: number;
};

export type BatchJob = {
  id: string;
  sessionId: string;
  studentName: string;
  studentNumber: string;
  submissionTitle: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  lastErrorCode?: string;
  question?: string;
  resultVersion?: number;
  score?: { earned: number; possible: number };
  confidence?: { overall: number; minimum: number; lowCount: number };
  reviewStatus?: "needs_review" | "confirmed";
  confirmationMode?: "auto" | "manual";
  requiresReview?: boolean;
  reviewReasons?: string[];
};

export type BatchRecord = {
  id: string;
  title: string;
  assignmentId: string;
  rubricVersion: number;
  status: string;
  concurrency?: number;
  autoConfirmHighConfidence?: boolean;
  autoConfirmOverallThreshold?: number;
  autoConfirmMinimumThreshold?: number;
  totalJobs?: number;
  counts: BatchJobCounts;
  jobs?: BatchJob[];
};

export type BatchUploadItem = {
  id: string;
  filename: string;
  status: string;
  studentName?: string;
  studentNumber?: string;
  sessionId?: string;
  errorCode?: string;
  errorMessage?: string;
};

export type BatchUpload = {
  id: string;
  title: string;
  assignmentId: string;
  rubricVersion: number;
  concurrency: number;
  autoConfirmHighConfidence?: boolean;
  autoConfirmOverallThreshold?: number;
  autoConfirmMinimumThreshold?: number;
  status: string;
  committedBatchId?: string;
  items: BatchUploadItem[];
};

export type BatchReviewDraft = {
  version: number;
  result: {
    score: { earned: number; possible: number };
    confidence: { overall: number; minimum: number; lowCount?: number; lowConfidenceCount?: number };
    review: { requiresReview: boolean; reasons: string[] };
    decisions: Record<string, unknown>;
  };
};

export type BatchReviewSessionDetail = {
  rubric: RubricValue;
  id: string;
  originalFilename?: string;
  originalExtension?: string;
  studentName: string;
  studentNumber: string;
  submissionTitle?: string;
  submissionVersion?: number;
  autoConfirmOverallThreshold?: number;
  autoConfirmMinimumThreshold?: number;
  submission: { markdown: string; locked: boolean } | null;
  draft: BatchReviewDraft | null;
  confirmed: ({ resultHash: string; confirmationMode?: "auto" | "manual" } & BatchReviewDraft) | null;
};

export type ReviewFilter = "all" | "needs_review" | "unconfirmed" | "confirmed" | "attention";
