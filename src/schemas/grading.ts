import { z } from "zod";
import type { Rubric } from "./rubric.js";
import { criterionPoints, pointChecksSchema, scoreChecks, contradictsAmount } from "./criterion-points.js";
import { expandFixedDeductions, reviewDeductions } from "./deduction-review.js";
import {
  calculateNormalizedRubricScore,
  normalizeRubric,
  resolveCriterionLevelId,
  toUnits,
  validateStepAligned,
  type NormalizedAdjustmentRule,
  type NormalizedCriterion,
} from "./rubric-engine.js";

const identifierSchema = z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const scoreSchema = z.number().finite().nonnegative().refine((value) => Math.abs(Math.round(value * 100) - value * 100) < 1e-8, "Scores support at most two decimal places");
const confidenceSchema = z.number().finite().min(0).max(1);
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const explanationSchema = z.string().trim().min(1).max(4_000);

export const textEvidenceSchema = z.object({
  kind: z.literal("text"),
  path: z.string().trim().min(1).max(240),
  heading: z.string().trim().min(1).max(240),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  quote: z.string().trim().min(1).max(500),
});

export const imageEvidenceSchema = z.object({
  kind: z.literal("image"),
  path: z.string().trim().min(1).max(240),
  explanation: explanationSchema,
});

export const analysisEvidenceSchema = z.object({
  kind: z.literal("analysis"),
  observation: explanationSchema,
  rubricBasis: explanationSchema,
  scoreJustification: explanationSchema,
});

export const gradingEvidenceSchema = z.discriminatedUnion("kind", [analysisEvidenceSchema, textEvidenceSchema, imageEvidenceSchema]);

const commonDecision = {
  reason: explanationSchema,
  evidence: z.array(gradingEvidenceSchema).max(20),
  evidenceInsufficient: z.boolean().optional(),
  confidence: confidenceSchema,
  confidenceReason: z.string().trim().min(1).max(1_000).optional(),
};

export const criterionDecisionSchema = z.object({
  criterionId: identifierSchema,
  pointChecks: pointChecksSchema.optional(),
  selectedLevelId: identifierSchema.optional(),
  score: scoreSchema,
  ...commonDecision,
});

export const deductionDecisionSchema = z.object({
  ruleId: identifierSchema,
  triggered: z.boolean(),
  deduction: scoreSchema,
  occurrences: z.number().int().positive().max(1_000).optional(),
  ...commonDecision,
});

export const bonusDecisionSchema = z.object({
  ruleId: identifierSchema,
  triggered: z.boolean(),
  bonus: scoreSchema,
  occurrences: z.number().int().positive().max(1_000).optional(),
  ...commonDecision,
});

export const scoreCapDecisionSchema = z.object({
  ruleId: identifierSchema,
  triggered: z.boolean(),
  ...commonDecision,
});

const narrativeFields = {
  strengths: z.array(z.string().trim().min(1).max(1_000)).max(20),
  improvements: z.array(z.string().trim().min(1).max(1_000)).max(20),
  warnings: z.array(z.string().trim().min(1).max(1_000)).max(20),
};

const additiveDraftSchema = z.object({
  schemaVersion: z.literal("1.0"),
  mode: z.literal("additive"),
  criteria: z.array(criterionDecisionSchema).max(40),
  scoreCaps: z.array(scoreCapDecisionSchema).max(20).optional(),
  ...narrativeFields,
});

const deductiveDraftSchema = z.object({
  schemaVersion: z.literal("1.0"),
  mode: z.literal("deductive"),
  deductions: z.array(deductionDecisionSchema).max(80),
  scoreCaps: z.array(scoreCapDecisionSchema).max(20).optional(),
  ...narrativeFields,
});

const hybridDraftSchema = z.object({
  schemaVersion: z.literal("1.0"),
  mode: z.literal("hybrid"),
  criteria: z.array(criterionDecisionSchema).max(40),
  bonuses: z.array(bonusDecisionSchema).max(40),
  deductions: z.array(deductionDecisionSchema).max(80),
  scoreCaps: z.array(scoreCapDecisionSchema).max(20).optional(),
  ...narrativeFields,
});

export const gradingDraftSchema = z.discriminatedUnion("mode", [additiveDraftSchema, deductiveDraftSchema, hybridDraftSchema]);

export type GradingEvidence = z.infer<typeof gradingEvidenceSchema>;
export type GradingDraft = z.infer<typeof gradingDraftSchema>;

export interface LockedSubmission {
  path: string;
  lineCount: number;
  hash: string;
  lines: string[];
  assetPaths?: string[];
  originalExtension?: string;
  pageCount?: number;
  lowTextPages?: number[];
}

export interface GradingResult {
  schemaVersion: "1.0";
  mode: Rubric["mode"];
  submissionHash: string;
  score: { earned: number; possible: number };
  confidence: { overall: number; minimum: number; lowCount: number };
  review: { requiresReview: boolean; reasons: ReviewReason[] };
  decisions: GradingDraft;
}

export const REVIEW_REASONS = [
  "LOW_CONFIDENCE", "EVIDENCE_INSUFFICIENT", "CONVERSION_WARNING", "NEAR_PASSING_BOUNDARY",
  "SCORE_CONFLICT", "LOW_SCORE", "DEDUCTION_OVERLAP", "QUALITATIVE_DEDUCTION",
] as const;
export type ReviewReason = typeof REVIEW_REASONS[number];

export const AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD = 0.85;
export const AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD = 0.7;
export const AUTO_CONFIRM_REVIEW_NOTE = "高置信度自动复核确认（整体置信度 ≥ 85%，无待教师回答或人工复核事项）";

export function normalizeAutoConfirmThreshold(
  value: number | undefined,
  fallback: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new GradingResultValidationError(`${label} must be between 0 and 1`);
  }
  return Math.round(value * 10_000) / 10_000;
}

export function formatAutoConfirmReviewNote(
  overallThreshold = AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD,
  minimumThreshold = AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD,
): string {
  const overall = normalizeAutoConfirmThreshold(overallThreshold, AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD, "overallThreshold");
  const minimum = normalizeAutoConfirmThreshold(minimumThreshold, AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD, "minimumThreshold");
  if (
    overall === AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD
    && minimum === AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD
  ) {
    return AUTO_CONFIRM_REVIEW_NOTE;
  }
  return `高置信度自动复核确认（整体置信度 ≥ ${Math.round(overall * 100)}%，单项 ≥ ${Math.round(minimum * 100)}%，无待教师回答或人工复核事项）`;
}

export function isHighConfidenceAutoConfirmEligible(
  result: GradingResult,
  input: {
    gradingStatus?: string | undefined;
    threshold?: number | undefined;
    minimumThreshold?: number | undefined;
  } = {},
): boolean {
  if (input.gradingStatus === "waiting_for_teacher") return false;
  if (result.review.requiresReview || result.review.reasons.length > 0) return false;
  if (result.decisions.warnings.length > 0) return false;
  if (result.confidence.lowCount > 0) return false;
  const minimumThreshold = input.minimumThreshold ?? AUTO_CONFIRM_MINIMUM_CONFIDENCE_THRESHOLD;
  if (result.confidence.minimum < minimumThreshold) return false;
  return result.confidence.overall >= (input.threshold ?? AUTO_CONFIRM_HIGH_CONFIDENCE_THRESHOLD);
}

export class GradingResultValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GradingResultValidationError";
  }
}

export function finalizeGradingDraft(input: {
  rubric: Rubric;
  submission: LockedSubmission;
  draft: unknown;
  lowConfidenceThreshold?: number;
  passingScore?: number;
  nearPassingMargin?: number;
  source?: "agent" | "teacher" | "legacy";
}): GradingResult {
  const normalized = normalizeRubric(input.rubric);
  const submission = parseSubmission(input.submission);
  const reasons = new Set<ReviewReason>();
  const source = input.source ?? "agent";
  const prepared = preparePointDecisions(input.draft, normalized.criteria, submission, source, reasons);
  let expanded = prepared;
  if (source === "agent") {
    try {
      expanded = expandFixedDeductions(prepared, normalized.deductionRules, submission);
    } catch (error) {
      throw new GradingResultValidationError(error instanceof Error ? error.message : "Invalid deductions");
    }
  }
  const parsedDraft = gradingDraftSchema.parse(expanded);
  if (parsedDraft.mode !== normalized.mode) throw new GradingResultValidationError("Grading draft mode does not match the frozen rubric");
  const threshold = input.lowConfidenceThreshold ?? 0.7;

  const scoreCapDecisions = parsedDraft.scoreCaps ?? [];
  if (normalized.scoreCaps.length > 0 || scoreCapDecisions.length > 0) {
    assertCompleteIds(
      normalized.scoreCaps.map(({ id }) => id),
      scoreCapDecisions.map(({ ruleId }) => ruleId),
      "every score cap rule",
    );
    const capMap = new Map(scoreCapDecisions.map((decision) => [decision.ruleId, decision]));
    for (const cap of normalized.scoreCaps) {
      const decision = capMap.get(cap.id)!;
      validateDecisionEvidence(decision, cap.evidenceRequired && decision.triggered, submission);
    }
  }
  const scoreCapsInput = Object.fromEntries(scoreCapDecisions.map((decision) => [decision.ruleId, decision.triggered]));
  const scoreCapWeights = normalized.scoreCaps.map((cap) => {
    const decision = scoreCapDecisions.find(({ ruleId }) => ruleId === cap.id)!;
    return { confidence: decision.confidence, weight: Math.max(1, normalized.totalScore - cap.maxTotalScore) };
  });

  let draft: GradingDraft = parsedDraft;
  let earned: number;
  let weightedConfidence: Array<{ confidence: number; weight: number }>;
  if (normalized.mode === "additive" && parsedDraft.mode === "additive") {
    assertCompleteIds(normalized.criteria.map(({ id }) => id), parsedDraft.criteria.map(({ criterionId }) => criterionId), "every rubric criterion");
    const decisions = new Map(parsedDraft.criteria.map((decision) => [decision.criterionId, decision]));
    const resolvedCriteria = parsedDraft.criteria.map((decision) => {
      const criterion = normalized.criteria.find(({ id }) => id === decision.criterionId)!;
      const resolved = validateAndResolveCriterionDecision(criterion, decision);
      validateDecisionEvidence(resolved, criterion.evidenceRequired, submission);
      return resolved;
    });
    draft = { ...parsedDraft, criteria: resolvedCriteria };
    earned = calculateNormalizedRubricScore(normalized, {
      criteria: Object.fromEntries(resolvedCriteria.map((decision) => [decision.criterionId, decision.score])),
      scoreCaps: scoreCapsInput,
    });
    weightedConfidence = [
      ...normalized.criteria.map((criterion) => ({ confidence: decisions.get(criterion.id)!.confidence, weight: criterion.maxScore })),
      ...scoreCapWeights,
    ];
  } else if (normalized.mode === "deductive" && parsedDraft.mode === "deductive") {
    assertCompleteIds(normalized.deductionRules.map(({ id }) => id), parsedDraft.deductions.map(({ ruleId }) => ruleId), "every rubric rule");
    const decisions = new Map(parsedDraft.deductions.map((decision) => [decision.ruleId, decision]));
    for (const rule of normalized.deductionRules) {
      const decision = decisions.get(rule.id)!;
      validateAdjustmentAmount(decision.triggered, decision.deduction, decision.occurrences, rule);
      validateDecisionEvidence(decision, rule.evidenceRequired && decision.triggered, submission);
    }
    const resolved = reviewDeductions(normalized.deductionRules, parsedDraft.deductions, source === "agent", reasons);
    draft = { ...parsedDraft, deductions: resolved };
    earned = calculateNormalizedRubricScore(normalized, {
      deductions: Object.fromEntries(resolved.map((decision) => [decision.ruleId, decision.triggered ? decision.deduction : 0])),
      scoreCaps: scoreCapsInput,
    });
    weightedConfidence = [
      ...normalized.deductionRules.map((rule) => ({ confidence: decisions.get(rule.id)!.confidence, weight: rule.maxAmount })),
      ...scoreCapWeights,
    ];
  } else if (normalized.mode === "hybrid" && parsedDraft.mode === "hybrid") {
    assertCompleteIds(normalized.criteria.map(({ id }) => id), parsedDraft.criteria.map(({ criterionId }) => criterionId), "every rubric criterion");
    assertCompleteIds(normalized.bonusRules.map(({ id }) => id), parsedDraft.bonuses.map(({ ruleId }) => ruleId), "every bonus rule");
    assertCompleteIds(normalized.deductionRules.map(({ id }) => id), parsedDraft.deductions.map(({ ruleId }) => ruleId), "every deduction rule");
    const criteriaMap = new Map(parsedDraft.criteria.map((decision) => [decision.criterionId, decision]));
    const bonuses = new Map(parsedDraft.bonuses.map((decision) => [decision.ruleId, decision]));
    const deductions = new Map(parsedDraft.deductions.map((decision) => [decision.ruleId, decision]));
    const resolvedCriteria = parsedDraft.criteria.map((decision) => {
      const criterion = normalized.criteria.find(({ id }) => id === decision.criterionId)!;
      const resolved = validateAndResolveCriterionDecision(criterion, decision);
      validateDecisionEvidence(resolved, criterion.evidenceRequired, submission);
      return resolved;
    });
    for (const rule of normalized.bonusRules) {
      const decision = bonuses.get(rule.id)!;
      validateAdjustmentAmount(decision.triggered, decision.bonus, decision.occurrences, rule);
      validateDecisionEvidence(decision, rule.evidenceRequired && decision.triggered, submission);
    }
    for (const rule of normalized.deductionRules) {
      const decision = deductions.get(rule.id)!;
      validateAdjustmentAmount(decision.triggered, decision.deduction, decision.occurrences, rule);
      validateDecisionEvidence(decision, rule.evidenceRequired && decision.triggered, submission);
    }
    const resolved = reviewDeductions(normalized.deductionRules, parsedDraft.deductions, source === "agent", reasons);
    draft = { ...parsedDraft, criteria: resolvedCriteria, deductions: resolved };
    earned = calculateNormalizedRubricScore(normalized, {
      criteria: Object.fromEntries(resolvedCriteria.map((decision) => [decision.criterionId, decision.score])),
      bonuses: Object.fromEntries(parsedDraft.bonuses.map((decision) => [decision.ruleId, decision.triggered ? decision.bonus : 0])),
      deductions: Object.fromEntries(resolved.map((decision) => [decision.ruleId, decision.triggered ? decision.deduction : 0])),
      scoreCaps: scoreCapsInput,
    });
    weightedConfidence = [
      ...normalized.criteria.map((rule) => ({ confidence: criteriaMap.get(rule.id)!.confidence, weight: rule.maxScore })),
      ...normalized.bonusRules.map((rule) => ({ confidence: bonuses.get(rule.id)!.confidence, weight: rule.maxAmount })),
      ...normalized.deductionRules.map((rule) => ({ confidence: deductions.get(rule.id)!.confidence, weight: rule.maxAmount })),
      ...scoreCapWeights,
    ];
  } else {
    throw new GradingResultValidationError("Grading draft mode does not match the frozen rubric");
  }

  const confidences = weightedConfidence.map(({ confidence }) => confidence);
  const weightTotal = weightedConfidence.reduce((sum, item) => sum + item.weight, 0);
  const overall = weightTotal === 0 ? 0 : weightedConfidence.reduce((sum, item) => sum + item.confidence * item.weight, 0) / weightTotal;
  const lowCount = confidences.filter((confidence) => confidence < threshold).length;
  // A suppressed deduction retains the original rationale, including the proposed amount.
  if (allDecisions(parsedDraft).some(decision => {
    const kind = "criterionId" in decision ? "score" : "deduction" in decision ? "deduction" : "bonus" in decision ? "bonus" : undefined;
    const value = "criterionId" in decision ? decision.score : "deduction" in decision ? decision.deduction : "bonus" in decision ? decision.bonus : 0;
    if (!kind || typeof value !== "number") return false;
    const texts = [decision.reason];
    if (input.source !== "teacher") {
      for (const evidence of decision.evidence) if (evidence.kind === "analysis") texts.push(evidence.scoreJustification);
    }
    const maximum = "criterionId" in decision ? normalized.criteria.find(c => c.id === decision.criterionId)?.maxScore : undefined;
    return texts.some(text => contradictsAmount(text, value, kind, maximum));
  })) reasons.add("SCORE_CONFLICT");
  if (lowCount > 0) reasons.add("LOW_CONFIDENCE");
  // A high total can mask a near-zero result on an individual criterion.
  const lowItem = draft.mode !== "deductive" && draft.criteria.some(d => {
    const item = normalized.criteria.find(c => c.id === d.criterionId)!;
    return toUnits(d.score) * 5 <= toUnits(item.maxScore);
  });
  if (lowItem || toUnits(earned) * 5 <= toUnits(normalized.totalScore)) reasons.add("LOW_SCORE");
  // Optional evidence permits saving the draft, but an unsupported loss of
  // credit or low-confidence judgment must be acknowledged by a teacher.
  const needsEvidenceReview = allDecisions(draft).some((decision) => {
    if (decision.evidenceInsufficient) return true;
    if ("triggered" in decision && decision.triggered && "deduction" in decision
      && !decision.evidence.some(e => e.kind === "text" || e.kind === "image")) return true;
    if (decision.evidence.length > 0) return false;
    if (decision.confidence < threshold) return true;
    if ("criterionId" in decision) {
      const criterion = normalized.criteria.find((item) => item.id === decision.criterionId)!;
      return decision.score < criterion.maxScore;
    }
    return decision.triggered && !("bonus" in decision);
  });
  if (needsEvidenceReview) reasons.add("EVIDENCE_INSUFFICIENT");
  if (draft.warnings.length > 0) reasons.add("CONVERSION_WARNING");
  if (input.passingScore !== undefined && Math.abs(earned - input.passingScore) <= (input.nearPassingMargin ?? 2)) reasons.add("NEAR_PASSING_BOUNDARY");

  return {
    schemaVersion: "1.0",
    mode: draft.mode,
    submissionHash: submission.hash,
    score: { earned, possible: normalized.totalScore },
    confidence: { overall, minimum: Math.min(...confidences), lowCount },
    review: { requiresReview: reasons.size > 0, reasons: [...reasons] },
    decisions: draft,
  };
}

function preparePointDecisions(
  raw: unknown, criteria: NormalizedCriterion[], submission: LockedSubmission,
  source: "agent" | "teacher" | "legacy", reasons: Set<ReviewReason>,
) {
  if (!criteria.length) return raw;
  const draft = z.looseObject({ criteria: z.array(z.looseObject({ criterionId: identifierSchema })).max(40) }).parse(raw);
  const plans = new Map(criteria.map(c => [c.id, criterionPoints(c)]));
  return { ...draft, criteria: draft.criteria.map(item => {
    const points = plans.get(item.criterionId);
    if (!points) {
      if (item.pointChecks !== undefined) throw new GradingResultValidationError("Unexpected pointChecks for criterion");
      return item;
    }
    if (item.pointChecks === undefined) {
      if (source === "agent") throw new GradingResultValidationError("Missing pointChecks for " + item.criterionId);
      reasons.add("SCORE_CONFLICT");
      return item;
    }
    let computed;
    try {
      computed = scoreChecks(points, item.pointChecks, submission.lines, submission.path);
    } catch (error) {
      throw new GradingResultValidationError(error instanceof Error ? error.message : "Invalid pointChecks");
    }
    if (item.score !== undefined && item.score !== computed.score) {
      reasons.add("SCORE_CONFLICT");
      // A teacher can override the machine score. Retain the prior checks in the audit patch only.
      if (source === "teacher") return { ...item, pointChecks: undefined };
    }
    if (source === "teacher") return item;
    if (item.reason !== undefined && item.reason !== computed.reason) reasons.add("SCORE_CONFLICT");
    if (item.evidence !== undefined) {
      const supplied = z.array(gradingEvidenceSchema).max(20).parse(item.evidence);
      if (supplied.some(e => e.kind === "analysis" && contradictsAmount(e.scoreJustification, computed.score, "score"))) reasons.add("SCORE_CONFLICT");
    }
    return {
      ...item, pointChecks: computed.pointChecks, score: computed.score, reason: computed.reason,
      evidence: computed.evidence, evidenceInsufficient: computed.insufficient || item.evidenceInsufficient === true,
    };
  }) };
}

function parseSubmission(submission: LockedSubmission): LockedSubmission & { assetPaths: string[] } {
  if (!submission.path || !Number.isInteger(submission.lineCount) || submission.lineCount < 1 || submission.lines.length !== submission.lineCount || !hashSchema.safeParse(submission.hash).success) {
    throw new GradingResultValidationError("Locked submission metadata is invalid");
  }
  return { ...submission, assetPaths: submission.assetPaths ?? [] };
}

function validateAndResolveCriterionDecision(
  criterion: NormalizedCriterion,
  decision: z.infer<typeof criterionDecisionSchema>,
): z.infer<typeof criterionDecisionSchema> {
  if (decision.score > criterion.maxScore) {
    throw new GradingResultValidationError(`Score for ${criterion.id} exceeds its maximum`);
  }
  if (criterion.scoringType === "levels") {
    if (decision.selectedLevelId) {
      const level = criterion.levels.find(({ id }) => id === decision.selectedLevelId);
      if (!level) throw new GradingResultValidationError(`Selected level for ${criterion.id} is not in the frozen rubric`);
      if (toUnits(decision.score) !== toUnits(level.minScore)) {
        throw new GradingResultValidationError(`Score for ${criterion.id} must equal its exact level score`);
      }
      return decision;
    }
    const matched = resolveCriterionLevelId(criterion, decision.score);
    if (!matched) throw new GradingResultValidationError(`A valid level is required for ${criterion.id}`);
    return { ...decision, selectedLevelId: matched };
  }

  if (criterion.binaryOnly && toUnits(decision.score) !== 0 && toUnits(decision.score) !== toUnits(criterion.maxScore)) {
    throw new GradingResultValidationError(`Partial credit is not allowed for ${criterion.id}`);
  }
  if (!validateStepAligned(decision.score, criterion.step)) {
    throw new GradingResultValidationError(`Score for ${criterion.id} must align with step ${criterion.step}`);
  }
  const resolvedLevelId = resolveCriterionLevelId(criterion, decision.score);
  const { selectedLevelId: _ignored, ...rest } = decision;
  return resolvedLevelId ? { ...rest, selectedLevelId: resolvedLevelId } : rest;
}

function validateAdjustmentAmount(
  triggered: boolean,
  amount: number,
  occurrences: number | undefined,
  rule: NormalizedAdjustmentRule,
): void {
  if ((!triggered && amount !== 0) || amount > rule.maxAmount) {
    throw new GradingResultValidationError(`Amount for ${rule.id} is inconsistent with its triggered state or maximum`);
  }
  if (!triggered) {
    if (occurrences !== undefined) {
      throw new GradingResultValidationError(`Occurrences for ${rule.id} must be omitted when not triggered`);
    }
    return;
  }
  if (rule.policy === "fixed") {
    if (toUnits(amount) !== toUnits(rule.amount)) {
      throw new GradingResultValidationError(`Amount for ${rule.id} does not match the frozen fixed amount`);
    }
    return;
  }
  if (rule.policy === "per-occurrence") {
    if (amount === 0 || toUnits(amount) % toUnits(rule.unitAmount) !== 0) {
      throw new GradingResultValidationError(`Amount for ${rule.id} does not match the frozen occurrence increment`);
    }
    if (occurrences !== undefined) {
      const expectedUnits = Math.min(toUnits(rule.unitAmount) * occurrences, toUnits(rule.maxAmount));
      if (toUnits(amount) !== expectedUnits) {
        throw new GradingResultValidationError(`Occurrences for ${rule.id} does not match its submitted amount`);
      }
    }
    return;
  }
  // range
  if (amount <= 0 || toUnits(amount) < toUnits(rule.minAmount) || !validateStepAligned(amount, rule.step)) {
    throw new GradingResultValidationError(
      rule.step === 1
        ? `Amount for ${rule.id} must be a positive integer within the frozen range`
        : `Amount for ${rule.id} must be within the frozen range with step ${rule.step}`,
    );
  }
}

function validateDecisionEvidence(decision: { evidence: GradingEvidence[]; evidenceInsufficient?: boolean | undefined }, required: boolean, submission: LockedSubmission & { assetPaths: string[] }): void {
  if (required && decision.evidence.length === 0 && decision.evidenceInsufficient !== true) {
    throw new GradingResultValidationError("Required evidence must be supplied or marked insufficient");
  }
  for (const item of decision.evidence) {
    if (item.kind === "text") {
      if (item.path !== submission.path || item.startLine > item.endLine || item.endLine > submission.lineCount) {
        throw new GradingResultValidationError("Text evidence must belong to the current locked submission and valid line range");
      }
      const citedLines = submission.lines.slice(item.startLine - 1, item.endLine).join("\n");
      if (!citedLines.includes(item.quote)) throw new GradingResultValidationError("Text evidence quote must occur in the cited submission lines");
    } else if (item.kind === "image" && !submission.assetPaths.includes(item.path)) {
      throw new GradingResultValidationError("Image evidence must belong to the current locked submission");
    }
  }
}

function assertCompleteIds(expected: string[], actual: string[], label: string): void {
  if (new Set(actual).size !== actual.length || expected.length !== actual.length || expected.some((id) => !actual.includes(id))) {
    throw new GradingResultValidationError(`A decision is required for ${label}`);
  }
}

function allDecisions(draft: GradingDraft) {
  const caps = draft.scoreCaps ?? [];
  if (draft.mode === "additive") return [...draft.criteria, ...caps];
  if (draft.mode === "deductive") return [...draft.deductions, ...caps];
  return [...draft.criteria, ...draft.bonuses, ...draft.deductions, ...caps];
}
