import { displayConfidencePercent } from "../components/grading/grading-result-model.js";

export type BatchJobCounts = {
  pending: number;
  running: number;
  waiting_for_teacher: number;
  needs_review: number;
  completed: number;
  failed: number;
  cancelled: number;
};

export class UploadDraftRequestTracker {
  private draftId: string | undefined;

  set(draftId: string | undefined): void {
    this.draftId = draftId;
  }

  matches(draftId: string): boolean {
    return this.draftId === draftId;
  }
}

export function applyUploadDraftResponse<T extends { id: string }>(
  tracker: UploadDraftRequestTracker,
  requestId: string,
  response: T,
  apply: (response: T) => void,
): boolean {
  if (!tracker.matches(requestId) || response.id !== requestId) return false;
  apply(response);
  return true;
}

export function completeCommittedUploadDraftRestore(
  draft: { id: string; status: string; committedBatchId?: string },
  tracker: UploadDraftRequestTracker,
  actions: {
    invalidateRequests: () => void;
    removeStoredDraft: () => void;
    clearDraft: () => void;
    selectBatch: (id: string | undefined) => void;
  },
): boolean {
  if (draft.status !== "committed") return false;
  actions.removeStoredDraft();
  tracker.set(undefined);
  actions.invalidateRequests();
  actions.clearDraft();
  actions.selectBatch(draft.committedBatchId);
  return true;
}

export type BatchReviewJob = {
  status: string;
  attemptCount: number;
  maxAttempts: number;
  resultVersion?: number;
  reviewStatus?: "needs_review" | "confirmed";
  confirmationMode?: "auto" | "manual";
  requiresReview?: boolean;
  reviewReasons?: string[];
  score?: { earned: number; possible: number };
  confidence?: { overall: number };
};

export function batchJobStatusLabel(
  job: Pick<BatchReviewJob, "status" | "reviewStatus" | "confirmationMode">,
): string {
  if (job.reviewStatus === "confirmed") {
    if (job.confirmationMode === "auto") return "已自动确认";
    if (job.confirmationMode === "manual") return "已人工确认";
    return "成绩已确认";
  }
  return batchStatusLabel(job.status);
}

export function batchJobStatusTone(
  job: Pick<BatchReviewJob, "status" | "reviewStatus" | "confirmationMode">,
): string {
  if (job.reviewStatus === "confirmed") {
    return job.confirmationMode === "auto" ? "auto-confirmed" : "completed";
  }
  return job.status;
}

export function formatBatchScore(job: Pick<BatchReviewJob, "score">): string {
  return job.score ? `${job.score.earned}/${job.score.possible}` : "—";
}

export function formatBatchConfidence(job: Pick<BatchReviewJob, "confidence">): string {
  return job.confidence ? `${displayConfidencePercent(job.confidence.overall)}%` : "—";
}

export function canRetryBatchJob(job: Pick<BatchReviewJob, "status" | "attemptCount" | "maxAttempts">): boolean {
  return ["failed", "needs_review"].includes(job.status) && job.attemptCount < job.maxAttempts;
}

export function canConfirmBatchJob(job: Pick<BatchReviewJob, "resultVersion" | "reviewStatus">): boolean {
  return job.reviewStatus === "needs_review" && Number.isInteger(job.resultVersion);
}

export function canConfirmFromBatchList<T extends Pick<BatchReviewJob, "status" | "resultVersion" | "reviewStatus" | "requiresReview" | "reviewReasons">>(
  job: T,
): job is T & { resultVersion: number } {
  return job.status === "needs_review" && job.reviewStatus === "needs_review"
    && job.requiresReview === false && job.reviewReasons?.length === 0 && Number.isInteger(job.resultVersion);
}

export function batchReviewHref(batchId: string, sessionId?: string): string {
  const params = new URLSearchParams({ batch: batchId });
  if (sessionId) params.set("session", sessionId);
  return `/grading/batches/review?${params.toString()}`;
}

export function batchExportHref(batchId: string, rubricKey?: string): string {
  const params = new URLSearchParams({
    from: "batch",
    scope: "batch",
    batch: batchId,
  });
  if (rubricKey) params.set("rubric", rubricKey);
  return `/grading/exports?${params.toString()}`;
}

export function batchProgress(batch: { totalJobs: number; counts: BatchJobCounts }) {
  const settled = batch.counts.waiting_for_teacher + batch.counts.needs_review + batch.counts.completed + batch.counts.failed + batch.counts.cancelled;
  return { settled, percent: batch.totalJobs ? Math.round(settled / batch.totalJobs * 100) : 0 };
}

export function batchActions(batch: { status: string; totalJobs: number; counts: BatchJobCounts }) {
  return {
    canStart: batch.status === "draft" && batch.totalJobs >= 1,
    canPause: batch.status === "running",
    canResume: batch.status === "paused" && batch.counts.pending > 0,
    canExport: batch.counts.needs_review + batch.counts.completed > 0,
  };
}

export function shouldPollBatch(batch: {
  status: string;
  counts: Pick<BatchJobCounts, "running">;
  jobs?: Array<{ status: string }>;
}): boolean {
  if (batch.status === "running") return true;
  const hasRunningJobs = batch.counts.running > 0 || Boolean(batch.jobs?.some((job) => job.status === "running"));
  if (batch.status === "paused") return hasRunningJobs;
  return hasRunningJobs;
}

export function shouldPollBatchUpload(upload: { status: string; items: Array<{ status: string }> }): boolean {
  return upload.status === "draft" && upload.items.some(({ status }) => ["pending", "converting", "naming"].includes(status));
}

export interface DuplicateBatchUploadStudent {
  studentNumber: string;
  filenames: string[];
}

export function findDuplicateBatchUploadStudents(
  items: ReadonlyArray<{ studentNumber?: string; filename?: string }>,
): DuplicateBatchUploadStudent[] {
  const byNumber = new Map<string, string[]>();
  for (const item of items) {
    const normalized = item.studentNumber?.trim();
    if (!normalized) continue;
    const filenames = byNumber.get(normalized) ?? [];
    filenames.push(item.filename ?? "未命名文件");
    byNumber.set(normalized, filenames);
  }
  return [...byNumber.entries()]
    .filter(([, filenames]) => filenames.length > 1)
    .map(([studentNumber, filenames]) => ({ studentNumber, filenames }));
}

export function canCommitBatchUpload(upload: {
  status: string;
  items: Array<{ status: string; studentNumber?: string; filename?: string }>;
}): boolean {
  return upload.status === "draft"
    && upload.items.length > 0
    && upload.items.every(({ status }) => status === "ready")
    && findDuplicateBatchUploadStudents(upload.items).length === 0;
}

export function batchUploadItemStatusLabel(status: string): string {
  return ({
    pending: "等待处理",
    identity_required: "待补填身份",
    converting: "正在转换",
    naming: "正在识别名称",
    ready: "已就绪",
    failed: "失败",
    committed: "已创建批次",
  } as Record<string, string>)[status] ?? status;
}

export function batchStatusLabel(status: string): string {
  return ({
    draft: "待启动",
    running: "批改中",
    paused: "已暂停",
    completed: "本轮已结束",
    pending: "等待中",
    waiting_for_teacher: "等待教师",
    needs_review: "待复核",
    failed: "失败",
    cancelled: "已取消",
  } as Record<string, string>)[status] ?? status;
}

export interface BatchUploadSessionState {
  id: string;
  conversionStatus: string;
  submissionTitleStatus: string;
}

export async function waitForBatchSessionsReady(
  sessionIds: string[],
  readSession: (id: string) => Promise<BatchUploadSessionState>,
  options: { delay?: () => Promise<void>; maxPolls?: number } = {},
): Promise<BatchUploadSessionState[]> {
  const delay = options.delay ?? (() => new Promise((resolve) => setTimeout(resolve, 800)));
  const maxPolls = options.maxPolls ?? 750;
  const terminalFailures = new Set(["conversion_failed", "result_rejected"]);
  for (let poll = 0; poll < maxPolls; poll += 1) {
    const states = await Promise.all(sessionIds.map(readSession));
    const failed = states.find((state) => terminalFailures.has(state.conversionStatus) || state.submissionTitleStatus === "failed");
    if (failed) throw new Error(`${failed.id} 转换失败，请在单份批改页检查并重试`);
    if (states.every((state) => state.conversionStatus === "ready" && ["provided", "resolved"].includes(state.submissionTitleStatus))) return states;
    await delay();
  }
  throw new Error("等待作业转换超时；已上传的会话仍保留，可在单份批改页检查状态");
}


export type BatchDetailJobFilter =
  | "all"
  | "needs_review"
  | "waiting_for_teacher"
  | "failed"
  | "confirmed";

export function filterBatchDetailJobs<
  T extends {
    studentName: string;
    studentNumber: string;
    submissionTitle: string;
    status: string;
    reviewStatus?: "needs_review" | "confirmed";
  },
>(jobs: T[], statusFilter: BatchDetailJobFilter, query: string): T[] {
  const normalizedQuery = query.trim().toLowerCase();
  return jobs.filter((job) => {
    if (statusFilter === "needs_review" && job.reviewStatus !== "needs_review") return false;
    if (statusFilter === "confirmed" && job.reviewStatus !== "confirmed") return false;
    if (statusFilter === "waiting_for_teacher" && job.status !== "waiting_for_teacher") return false;
    if (statusFilter === "failed" && !["failed", "interrupted"].includes(job.status)) return false;
    if (!normalizedQuery) return true;
    return `${job.studentName} ${job.studentNumber} ${job.submissionTitle}`
      .toLowerCase()
      .includes(normalizedQuery);
  });
}

export function countBatchDetailJobsByFilter<
  T extends { status: string; reviewStatus?: "needs_review" | "confirmed" },
>(jobs: readonly T[]): Record<BatchDetailJobFilter, number> {
  const counts: Record<BatchDetailJobFilter, number> = {
    all: jobs.length,
    needs_review: 0,
    waiting_for_teacher: 0,
    failed: 0,
    confirmed: 0,
  };
  for (const job of jobs) {
    if (job.reviewStatus === "confirmed") counts.confirmed += 1;
    else if (job.reviewStatus === "needs_review") counts.needs_review += 1;
    if (job.status === "waiting_for_teacher") counts.waiting_for_teacher += 1;
    if (job.status === "failed" || job.status === "interrupted") counts.failed += 1;
  }
  return counts;
}

export type BatchReviewSort = "default" | "confidence_asc" | "score_asc";

export function sortBatchReviewJobs<
  T extends {
    confidence?: { overall: number };
    score?: { earned: number; possible: number };
  },
>(jobs: readonly T[], sortBy: BatchReviewSort): T[] {
  if (sortBy === "default") return [...jobs];
  const copy = [...jobs];
  if (sortBy === "confidence_asc") {
    return copy.sort(
      (left, right) => (left.confidence?.overall ?? Infinity) - (right.confidence?.overall ?? Infinity),
    );
  }
  return copy.sort((left, right) => {
    const leftRate = left.score && left.score.possible > 0 ? left.score.earned / left.score.possible : Infinity;
    const rightRate = right.score && right.score.possible > 0 ? right.score.earned / right.score.possible : Infinity;
    return leftRate - rightRate;
  });
}
