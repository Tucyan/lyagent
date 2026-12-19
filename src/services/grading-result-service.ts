import { createHash } from "node:crypto";
import { SafeFilesystem } from "../core/safe-filesystem.js";
import {
  AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD,
  AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD,
  finalizeGradingDraft,
  formatAutoConfirmReviewNote,
  gradingDraftSchema,
  isHighConfidenceAutoConfirmEligible,
  REVIEW_REASONS,
  type GradingDraft,
  type GradingResult,
  type ReviewReason,
} from "../schemas/grading.js";
import { normalizeRubric } from "../schemas/rubric-engine.js";
import type { GradingSession, GradingSessionService } from "./grading-session-service.js";
import type { RubricService } from "./rubric-service.js";

export interface StoredGradingDraft {
  version: number;
  result: GradingResult;
  updatedAt: string;
  reviewPolicyVersion?: 2 | 3 | 4;
}

export interface GradingActor {
  type: "agent" | "teacher";
  id: string;
  note?: string;
}

export type ConfirmationMode = "auto" | "manual";

export interface ConfirmedGradingResult {
  reviewStatus: "confirmed";
  confirmationMode?: ConfirmationMode;
  version: number;
  result: GradingResult;
  reviewNote: string;
  acknowledgedReasons: ReviewReason[];
  confirmedAt: string;
  resultHash: string;
}

export class GradingResultServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GradingResultServiceError";
  }
}

export class GradingDraftConflictError extends GradingResultServiceError {
  constructor() {
    super("Grading draft version has changed; refresh before editing");
    this.name = "GradingDraftConflictError";
  }
}

export class GradingReviewRequiredError extends GradingResultServiceError {
  constructor() {
    super("Review note and acknowledgement of every review reason are required");
    this.name = "GradingReviewRequiredError";
  }
}

export interface AutoConfirmConfig {
  enabled: boolean;
  overallThreshold: number;
  minimumThreshold: number;
}

export class GradingResultService {
  private readonly filesystem: SafeFilesystem;
  private readonly now: () => string;
  private readonly resolveAutoConfirmConfig?: ((sessionId: string) => AutoConfirmConfig | undefined) | undefined;
  private readonly sessionLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly root: string,
    private readonly sessions: GradingSessionService,
    private readonly rubrics: RubricService,
    options: {
      now?: () => string;
      resolveAutoConfirmConfig?: (sessionId: string) => AutoConfirmConfig | undefined;
    } = {},
  ) {
    this.filesystem = new SafeFilesystem(root, { allowedExtensions: new Set([".json", ".jsonl", ".md"]) });
    this.now = options.now ?? (() => new Date().toISOString());
    this.resolveAutoConfirmConfig = options.resolveAutoConfirmConfig;
  }

  private effectiveAutoConfirmConfig(session: GradingSession): AutoConfirmConfig {
    const resolved = this.resolveAutoConfirmConfig?.(session.id);
    if (resolved) return resolved;
    return {
      enabled: session.autoConfirmHighConfidence,
      overallThreshold: session.autoConfirmOverallThreshold ?? AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD,
      minimumThreshold: session.autoConfirmMinimumThreshold ?? AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD,
    };
  }

  async readDraft(sessionId: string): Promise<StoredGradingDraft | undefined> {
    const session = await this.sessions.getSession(sessionId);
    let draft: StoredGradingDraft;
    try {
      draft = JSON.parse(await this.filesystem.readText(this.draftPath(session))) as StoredGradingDraft;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (draft.reviewPolicyVersion === 4 || session.gradingStatus === "confirmed") return draft;
    // Older drafts stored a rounded confidence. Rebuild review metadata from
    // the locked decisions in memory, without rewriting history or the version.
    const original = draft.result;
    const evaluated = await this.evaluateDraft(session, original.decisions, "legacy");
    if (original.submissionHash !== evaluated.submissionHash) {
      throw new GradingResultServiceError("Draft does not match the locked submission");
    }
    if (original.score.earned !== evaluated.score.earned || original.score.possible !== evaluated.score.possible) {
      throw new GradingResultServiceError("Draft score does not match the frozen rubric and decisions");
    }
    const review = {
      requiresReview: original.review.requiresReview || evaluated.review.requiresReview,
      reasons: [...new Set([...original.review.reasons, ...evaluated.review.reasons])],
    };
    return { ...draft, result: { ...original, confidence: evaluated.confidence, review } };
  }

  private async evaluateDraft(session: GradingSession, draft: unknown, source: GradingActor["type"] | "legacy"): Promise<GradingResult> {
    const frozen = await this.rubrics.getVersion(session.assignmentId, session.rubricVersion);
    if (frozen.hash !== session.rubricHash) throw new GradingResultServiceError("Frozen rubric hash does not match the grading session");
    const autoConfig = this.effectiveAutoConfirmConfig(session);
    return finalizeGradingDraft({
      rubric: frozen.rubric,
      submission: await this.sessions.getLockedSubmission(session.id),
      draft,
      source,
      lowConfidenceThreshold: autoConfig.enabled
        ? Math.min(AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD, autoConfig.minimumThreshold)
        : AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD,
    });
  }

  async submitDraft(sessionId: string, expectedVersion: number, draft: unknown, actor: GradingActor): Promise<StoredGradingDraft> {
    return this.withSessionLock(sessionId, async () => {
    const session = await this.sessions.getSession(sessionId);
    if (session.gradingStatus === "confirmed") throw new GradingResultServiceError("Confirmed grading results are immutable");
    if (!["queued", "running", "waiting_for_teacher", "draft_ready", "needs_review"].includes(session.gradingStatus)) throw new GradingResultServiceError("Grading draft cannot be changed in the current session state");
    const existing = await this.readDraft(sessionId);
    if ((existing?.version ?? 0) !== expectedVersion) throw new GradingDraftConflictError();
    const result = await this.evaluateDraft(session, draft, actor.type);
    const stored: StoredGradingDraft = { version: expectedVersion + 1, result, updatedAt: this.now(), reviewPolicyVersion: 4 };
    await this.filesystem.writeText(this.draftPath(session), stringify(stored));
    if (actor.type === "teacher") {
      await this.appendAudit(session, {
        timestamp: stored.updatedAt,
        actor: { type: actor.type, id: actor.id },
        ...(actor.note ? { note: actor.note } : {}),
        beforeHash: existing ? hashJson(existing.result) : null,
        afterHash: hashJson(stored.result),
        expectedVersion,
        newVersion: stored.version,
        patch: { before: existing?.result.decisions ?? null, after: stored.result.decisions },
      });
    }
    await this.sessions.setGradingStatus(sessionId, result.review.requiresReview ? "needs_review" : "draft_ready");
    return stored;
    });
  }

  async confirm(
    sessionId: string,
    input: { expectedVersion: number; reviewNote: string; acknowledgedReasons: ReviewReason[]; confirmationMode?: ConfirmationMode },
  ): Promise<ConfirmedGradingResult> {
    return this.withSessionLock(sessionId, async () => {
      const session = await this.sessions.getSession(sessionId);
      const existing = await this.readConfirmed(session);
      if (existing) {
        if (existing.version !== input.expectedVersion) throw new GradingDraftConflictError();
        await this.finishConfirmation(session, existing);
        return existing;
      }
      const draft = await this.readDraft(sessionId);
      if (!draft || draft.version !== input.expectedVersion) throw new GradingDraftConflictError();
      const confirmationMode = input.confirmationMode ?? "manual";
      const autoConfig = this.effectiveAutoConfirmConfig(session);
      if (
        confirmationMode === "auto"
        && (!autoConfig.enabled || !isHighConfidenceAutoConfirmEligible(draft.result, {
          gradingStatus: session.gradingStatus,
          threshold: autoConfig.overallThreshold,
          minimumThreshold: autoConfig.minimumThreshold,
        }))
      ) {
        throw new GradingReviewRequiredError();
      }
      const defaultAutoNote = formatAutoConfirmReviewNote(autoConfig.overallThreshold, autoConfig.minimumThreshold);
      const reviewNote = input.reviewNote.trim() || (confirmationMode === "auto" ? defaultAutoNote : "");
      const missingReasons = draft.result.review.reasons.filter((reason) => !input.acknowledgedReasons.includes(reason));
      if (draft.result.review.requiresReview && (!reviewNote || missingReasons.length > 0)) throw new GradingReviewRequiredError();
      const confirmed = await this.publishConfirmation(session, draft, confirmationMode, reviewNote, input.acknowledgedReasons);
      await this.finishConfirmation(session, confirmed);
      return confirmed;
    });
  }

  async tryAutoConfirm(
    sessionId: string,
    expectedVersion: number,
    overrides: { overallThreshold?: number; minimumThreshold?: number } = {},
  ): Promise<ConfirmedGradingResult | undefined> {
    return this.withSessionLock(sessionId, async () => {
      const session = await this.sessions.getSession(sessionId);
      if (session.gradingStatus === "waiting_for_teacher") return undefined;
      const existing = await this.readConfirmed(session);
      if (existing) return existing;
      const draft = await this.readDraft(sessionId);
      if (!draft || draft.version !== expectedVersion) return undefined;
      const autoConfig = this.effectiveAutoConfirmConfig(session);
      if (!autoConfig.enabled) return undefined;
      const overallThreshold = overrides.overallThreshold ?? autoConfig.overallThreshold;
      const minimumThreshold = overrides.minimumThreshold ?? autoConfig.minimumThreshold;
      if (
        !isHighConfidenceAutoConfirmEligible(draft.result, {
          gradingStatus: session.gradingStatus,
          threshold: overallThreshold,
          minimumThreshold,
        })
      ) return undefined;

      // Leave a saved draft available for manual confirmation if publishing the JSON fails.
      const autoNote = formatAutoConfirmReviewNote(overallThreshold, minimumThreshold);
      const confirmed = await this.publishConfirmation(session, draft, "auto", autoNote, [])
        .catch(() => undefined);
      if (confirmed) await this.repairConfirmation(session, confirmed);
      return confirmed;
    });
  }

  async readConfirmedResult(
    sessionId: string,
    options: { repair?: boolean } = {},
  ): Promise<ConfirmedGradingResult | undefined> {
    if (options.repair === false) return this.readConfirmed(await this.sessions.getSession(sessionId));
    return this.withSessionLock(sessionId, async () => {
      const session = await this.sessions.getSession(sessionId);
      const confirmed = await this.readConfirmed(session);
      if (confirmed) await this.repairConfirmation(session, confirmed);
      return confirmed;
    });
  }

  async readConfirmedMarkdown(sessionId: string): Promise<string> {
    const session = await this.sessions.getSession(sessionId);
    if (!await this.readConfirmedResult(sessionId)) throw new GradingResultServiceError("Confirmed grading result was not found");
    return this.filesystem.readText(this.confirmedMarkdownPath(session));
  }

  private async readConfirmed(session: GradingSession): Promise<ConfirmedGradingResult | undefined> {
    try {
      const parsed = JSON.parse(await this.filesystem.readText(this.confirmedJsonPath(session))) as unknown;
      if (!isConfirmedGradingResult(parsed))
        throw new GradingResultServiceError("Confirmed grading result is invalid or its hash does not match");
      const { resultHash, ...withoutHash } = parsed;
      if (hashJson(withoutHash) !== resultHash)
        throw new GradingResultServiceError("Confirmed grading result hash does not match its contents");
      return parsed;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async appendAudit(session: GradingSession, event: Record<string, unknown>): Promise<void> {
    const auditPath = this.auditPath(session);
    let existing = "";
    try {
      existing = await this.filesystem.readText(auditPath);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await this.filesystem.writeText(auditPath, `${existing}${JSON.stringify(event)}\n`);
  }

  private async publishConfirmation(
    session: GradingSession,
    draft: StoredGradingDraft,
    confirmationMode: ConfirmationMode,
    reviewNote: string,
    acknowledgedReasons: ReviewReason[],
  ): Promise<ConfirmedGradingResult> {
    const withoutHash = {
      reviewStatus: "confirmed" as const,
      confirmationMode,
      version: draft.version,
      result: draft.result,
      reviewNote,
      acknowledgedReasons,
      confirmedAt: this.now(),
    };
    const confirmed = { ...withoutHash, resultHash: hashJson(withoutHash) };
    await this.filesystem.writeText(this.confirmCommitPath(session), stringify({ version: draft.version, resultHash: confirmed.resultHash }));
    await this.filesystem.writeText(this.confirmedJsonPath(session), stringify(confirmed));
    return confirmed;
  }

  private async repairConfirmation(session: GradingSession, confirmed: ConfirmedGradingResult): Promise<void> {
    try {
      await this.finishConfirmation(session, confirmed);
    } catch (error: unknown) {
      // The validated JSON remains authoritative while automatic confirmation artifacts await repair.
      if (confirmed.confirmationMode !== "auto") throw error;
    }
  }

  private async finishConfirmation(session: GradingSession, confirmed: ConfirmedGradingResult): Promise<void> {
    if (session.gradingStatus !== "confirmed") await this.sessions.setGradingStatus(session.id, "confirmed");
    await this.ensureConfirmationAudit(session, confirmed);
    const frozen = await this.rubrics.getVersion(session.assignmentId, session.rubricVersion);
    const markdownPath = this.confirmedMarkdownPath(session);
    const feedback = renderStudentFeedback(confirmed, frozen.rubric);
    const existing = await this.filesystem.readText(markdownPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    });
    if (existing !== feedback) await this.filesystem.writeText(markdownPath, feedback);
    await this.removeIfPresent(this.confirmCommitPath(session));
  }

  private async ensureConfirmationAudit(session: GradingSession, confirmed: ConfirmedGradingResult): Promise<void> {
    let existing = "";
    try {
      existing = await this.filesystem.readText(this.auditPath(session));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const alreadyRecorded = existing.split(/\r?\n/).filter(Boolean).some((line) => {
      try { const event = JSON.parse(line) as { action?: unknown; resultHash?: unknown }; return event.action === "confirm" && event.resultHash === confirmed.resultHash; } catch { return false; }
    });
    const mode: ConfirmationMode = confirmed.confirmationMode ?? "manual";
    const actor = mode === "auto"
      ? { type: "system", id: "auto-high-confidence" }
      : { type: "teacher", id: "local-teacher" };
    if (!alreadyRecorded) await this.appendAudit(session, { timestamp: confirmed.confirmedAt, actor, action: "confirm", confirmationMode: mode, version: confirmed.version, resultHash: confirmed.resultHash, reviewNote: confirmed.reviewNote, acknowledgedReasons: confirmed.acknowledgedReasons });
  }

  private async removeIfPresent(relativePath: string): Promise<void> {
    try {
      await this.filesystem.removeFile(relativePath);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async withSessionLock<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    this.sessionLocks.set(sessionId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.sessionLocks.get(sessionId) === tail) this.sessionLocks.delete(sessionId);
    }
  }

  private resultBase(session: GradingSession): string {
    return `assignments/${session.assignmentId}/results/${session.batchId}`;
  }

  private draftPath(session: GradingSession): string { return `${this.resultBase(session)}/${session.studentKey}.draft.json`; }
  private confirmedJsonPath(session: GradingSession): string { return `${this.resultBase(session)}/${session.studentKey}.json`; }
  private confirmedMarkdownPath(session: GradingSession): string { return `${this.resultBase(session)}/${session.studentKey}.md`; }
  private confirmCommitPath(session: GradingSession): string { return `${this.resultBase(session)}/${session.studentKey}.confirm-commit.json`; }
  private auditPath(session: GradingSession): string { return `${this.resultBase(session)}/audit/${session.studentKey}.jsonl`; }
}

function isConfirmedGradingResult(value: unknown): value is ConfirmedGradingResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const confirmed = value as Record<string, unknown>;
  if (confirmed.reviewStatus !== "confirmed"
    || (confirmed.confirmationMode !== undefined && !["auto", "manual"].includes(String(confirmed.confirmationMode)))
    || !Number.isInteger(confirmed.version) || (confirmed.version as number) < 1
    || typeof confirmed.reviewNote !== "string"
    || typeof confirmed.confirmedAt !== "string" || !Number.isFinite(Date.parse(confirmed.confirmedAt))
    || typeof confirmed.resultHash !== "string" || !/^[a-f0-9]{64}$/u.test(confirmed.resultHash)
    || !Array.isArray(confirmed.acknowledgedReasons)) return false;
  const validReasons = new Set<ReviewReason>(REVIEW_REASONS);
  if (!confirmed.acknowledgedReasons.every((reason) => validReasons.has(reason as ReviewReason))) return false;
  if (!confirmed.result || typeof confirmed.result !== "object" || Array.isArray(confirmed.result)) return false;
  const result = confirmed.result as Record<string, unknown>;
  if (result.schemaVersion !== "1.0" || !["additive", "deductive", "hybrid"].includes(String(result.mode))
    || typeof result.submissionHash !== "string" || !/^[a-f0-9]{64}$/u.test(result.submissionHash)) return false;
  const score = result.score as Record<string, unknown> | null;
  const confidence = result.confidence as Record<string, unknown> | null;
  const review = result.review as Record<string, unknown> | null;
  if (!score || !Number.isFinite(score.earned) || !Number.isFinite(score.possible)
    || (score.earned as number) < 0 || (score.possible as number) < 0 || (score.earned as number) > (score.possible as number)
    || !confidence || !Number.isFinite(confidence.overall) || !Number.isFinite(confidence.minimum)
    || !Number.isInteger(confidence.lowCount) || (confidence.overall as number) < 0 || (confidence.overall as number) > 1
    || (confidence.minimum as number) < 0 || (confidence.minimum as number) > 1 || (confidence.lowCount as number) < 0
    || !review || typeof review.requiresReview !== "boolean" || !Array.isArray(review.reasons)
    || !review.reasons.every((reason) => validReasons.has(reason as ReviewReason))) return false;
  try {
    const decisions = gradingDraftSchema.parse(result.decisions);
    return decisions.mode === result.mode;
  } catch {
    return false;
  }
}

function renderStudentFeedback(confirmed: ConfirmedGradingResult, rubric: Awaited<ReturnType<RubricService["getVersion"]>>["rubric"]): string {
  const result = confirmed.result;
  const normalized = normalizeRubric(rubric);
  const lines = ["# 作业评分反馈", "", `## 总分：${result.score.earned}/${result.score.possible}`, ""];
  if (result.decisions.mode === "additive") {
    lines.push("## 逐项评分", "");
    for (const decision of result.decisions.criteria) lines.push(`- **${normalized.criteria.find(({ id }) => id === decision.criterionId)?.name ?? decision.criterionId}**：${decision.score} 分。当前评分理由：${decision.reason}`);
  } else if (result.decisions.mode === "deductive") {
    lines.push("## 扣分判断", "");
    for (const decision of result.decisions.deductions) lines.push(`- **${normalized.deductionRules.find(({ id }) => id === decision.ruleId)?.name ?? decision.ruleId}**：${decision.triggered ? `扣 ${decision.deduction} 分` : "未扣分"}。当前评分理由：${decision.reason}`);
  } else if (result.decisions.mode === "hybrid") {
    lines.push("## 综合评分", "");
    for (const decision of result.decisions.criteria) lines.push(`- **${normalized.criteria.find(({ id }) => id === decision.criterionId)?.name ?? decision.criterionId}**：${decision.score} 分。当前评分理由：${decision.reason}`);
    for (const decision of result.decisions.bonuses) lines.push(`- **${normalized.bonusRules.find(({ id }) => id === decision.ruleId)?.name ?? decision.ruleId}**：${decision.triggered ? `加 ${decision.bonus} 分` : "未加分"}。当前评分理由：${decision.reason}`);
    for (const decision of result.decisions.deductions) lines.push(`- **${normalized.deductionRules.find(({ id }) => id === decision.ruleId)?.name ?? decision.ruleId}**：${decision.triggered ? `扣 ${decision.deduction} 分` : "未扣分"}。当前评分理由：${decision.reason}`);
  }
  if (result.decisions.scoreCaps && result.decisions.scoreCaps.length > 0) {
    lines.push("", "## 条件总分封顶", "");
    for (const decision of result.decisions.scoreCaps) {
      const cap = normalized.scoreCaps.find(({ id }) => id === decision.ruleId);
      lines.push(`- **${cap?.name ?? decision.ruleId}**：${decision.triggered ? `已触发（总分不超过 ${cap?.maxTotalScore ?? "?"} 分）` : "未触发"}。当前评分理由：${decision.reason}`);
    }
  }
  const decisions = [
    ...(result.decisions.mode === "additive"
      ? result.decisions.criteria
      : result.decisions.mode === "deductive"
        ? result.decisions.deductions
        : [...result.decisions.criteria, ...result.decisions.bonuses, ...result.decisions.deductions]),
    ...(result.decisions.scoreCaps ?? []),
  ];
  const analyses = decisions.flatMap((decision) => decision.evidence
    .filter((item): item is Extract<typeof item, { kind: "analysis" }> => item.kind === "analysis")
    .map((item) => ({ id: "criterionId" in decision ? decision.criterionId : decision.ruleId, item })));
  if (analyses.length > 0) {
    lines.push("", "## 评分分析依据", "", "以下评分草稿分析供参考，当前分值和理由见上方逐项结果。", "");
    for (const { id, item } of analyses) {
      lines.push(`### ${id}`, "", `- **作业表现：** ${item.observation}`, `- **标准对应：** ${item.rubricBasis}`, `- **草稿分值理由：** ${item.scoreJustification}`, "");
    }
  }
  lines.push("", "## 主要优点", "", ...result.decisions.strengths.map((item) => `- ${item}`), "", "## 改进建议", "", ...result.decisions.improvements.map((item) => `- ${item}`), "");
  return lines.join("\n");
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function stringify(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
