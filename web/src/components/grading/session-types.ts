import { type ConversationMessage } from "./GradingConversation.js";
import type { RubricValue } from "../RubricPreviewEditor.js";

export type GradingSession = {
  id: string;
  courseId: string;
  studentName: string;
  studentNumber: string;
  title: string;
  submissionTitle?: string;
  submissionTitleStatus:
    | "provided"
    | "pending"
    | "resolving"
    | "resolved"
    | "failed";
  submissionTitleError?: {
    code: string;
    message: string;
    lastFailedAt: string;
  };
  assignmentId: string;
  rubricVersion: number;
  owningBatchId?: string | null;
  conversionStatus: string;
  conversionAttemptCount: number;
  conversionError?: {
    code: string;
    message: string;
    retryable: boolean;
    lastFailedAt: string;
    nextRetryAt?: string;
  };
  gradingStatus: string;
  autoConfirmHighConfidence?: boolean;
  autoConfirmOverallThreshold?: number;
  autoConfirmMinimumThreshold?: number;
  confirmationMode?: "auto" | "manual";
  activeRunId?: string;
  submissionVersion?: number;
};
type Draft = {
  version: number;
  result: {
    score: { earned: number; possible: number };
    confidence: {
      overall: number;
      minimum: number;
      lowCount?: number;
      lowConfidenceCount?: number;
    };
    review: { requiresReview: boolean; reasons: string[] };
    decisions: Record<string, unknown>;
  };
};
export type SessionDetail = GradingSession & {
  originalFilename?: string;
  originalExtension?: string;
  owningBatchId?: string | null;
  rubric: RubricValue;
  submission: { markdown: string; locked: boolean } | null;
  draft: Draft | null;
  confirmed: ({ resultHash: string; confirmationMode?: "auto" | "manual" } & Draft) | null;
  conversation: { messages: ConversationMessage[] };
};
export type FrozenRubric = {
  assignmentId: string;
  courseId?: string;
  title: string;
  version: number;
  hash: string;
  rubric: RubricValue;
  sessionCount?: number;
  confirmedCount?: number;
};
