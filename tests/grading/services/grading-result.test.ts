import { describe, expect, it } from "vitest";
import type { Rubric } from "../../../src/schemas/rubric.js";
import {
  GradingResultValidationError,
  finalizeGradingDraft,
  gradingDraftSchema,
  isHighConfidenceAutoConfirmEligible,
} from "../../../src/schemas/grading.js";

const evidence = (startLine: number, endLine = startLine) => ({
  kind: "text" as const,
  path: "submission-v1.md",
  heading: "开发实现过程",
  startLine,
  endLine,
  quote: "合成报告中的短证据",
});

const deductiveRubric: Rubric = {
  schemaVersion: "1.0",
  mode: "deductive",
  totalScore: 100,
  rules: [
    { id: "background_missing", name: "缺少问题背景", condition: "未描述背景", deduction: 20, maxDeduction: 20, occurrence: "once", evidenceRequired: true },
    { id: "background_incomplete", name: "背景不完整", condition: "背景覆盖不完整", deduction: 10, maxDeduction: 10, occurrence: "once", evidenceRequired: true, overlapGroup: "background" },
    { id: "background_weak", name: "背景质量一般", condition: "背景重点不突出", deduction: 5, maxDeduction: 5, occurrence: "once", evidenceRequired: true, overlapGroup: "background" },
    { id: "process_no_output", name: "缺少系统输出", condition: "没有系统输出", deduction: 15, maxDeduction: 15, occurrence: "once", evidenceRequired: true },
  ],
  overlapGroups: [{ id: "background", aggregation: "highest-only" }],
};

describe("grading result schemas and deterministic calculation", () => {
  it("checks weighted confidence before display rounding and requires review for unsupported partial credit", () => {
    const rubric: Rubric = {
      schemaVersion: "2.0", mode: "additive", totalScore: 10,
      criteria: [4, 6].map((maxScore, i) => ({
        id: "c" + i, name: "项目" + i, description: "完整", maxScore, scoringType: "scored" as const, step: 1, evidenceRequired: false,
      })),
    };
    const grade = (score: number, confidence: number, supported: boolean) => finalizeGradingDraft({
      rubric,
      submission: { path: "submission-v1.md", lineCount: 1, lines: ["合成报告中的短证据"], hash: "a".repeat(64) },
      draft: {
        schemaVersion: "1.0", mode: "additive", strengths: [], improvements: [], warnings: [],
        criteria: [
          { criterionId: "c0", score, reason: "有说明", evidence: supported ? [evidence(1)] : [], confidence },
          { criterionId: "c1", score: 6, reason: "符合", evidence: [], confidence: 0.88 },
        ],
      },
    });
    const below = grade(3, 0.795, true);
    expect(below.confidence.overall).toBeCloseTo(0.846, 10);
    expect(isHighConfidenceAutoConfirmEligible(below)).toBe(false);
    expect(isHighConfidenceAutoConfirmEligible(grade(4, 0.95, false))).toBe(true);
    const unsupported = grade(3, 0.95, false);
    expect(unsupported.review).toEqual({ requiresReview: true, reasons: ["EVIDENCE_INSUFFICIENT"] });
    expect(isHighConfidenceAutoConfirmEligible(unsupported)).toBe(false);
    expect(grade(4, 0.6, false).review.reasons).toContain("EVIDENCE_INSUFFICIENT");
  });

  it("calculates a deductive result and applies overlap groups in program code", () => {
    const result = finalizeGradingDraft({
      rubric: deductiveRubric,
      submission: { path: "submission-v1.md", lineCount: 80, lines: Array(80).fill("合成报告中的短证据"), hash: "a".repeat(64) },
      draft: {
        schemaVersion: "1.0",
        mode: "deductive",
        deductions: [
          { ruleId: "background_missing", triggered: false, deduction: 0, reason: "背景完整", evidence: [evidence(5, 12)], confidence: 0.94 },
          { ruleId: "background_incomplete", triggered: true, deduction: 10, reason: "意义说明较少", evidence: [evidence(10)], confidence: 0.8 },
          { ruleId: "background_weak", triggered: true, deduction: 5, reason: "重点不够突出", evidence: [evidence(11)], confidence: 0.9 },
          { ruleId: "process_no_output", triggered: true, deduction: 15, reason: "只写了提示词", evidence: [evidence(40, 45)], confidence: 0.55 },
        ],
        strengths: ["结构清晰"],
        improvements: ["补充系统输出"],
        warnings: [],
      },
    });

    expect(result.score).toEqual({ earned: 75, possible: 100 });
    expect(result.confidence.overall).toBeCloseTo(0.791, 10);
    expect(result.confidence.minimum).toBe(0.55);
    expect(result.confidence.lowCount).toBe(1);
    expect(result.review.requiresReview).toBe(true);
    expect(result.review.reasons).toContain("LOW_CONFIDENCE");
  });

  it("rejects unknown rule IDs and evidence outside the locked submission", () => {
    expect(() => finalizeGradingDraft({
      rubric: deductiveRubric,
      submission: { path: "submission-v1.md", lineCount: 20, lines: Array(20).fill("合成报告中的短证据"), hash: "b".repeat(64) },
      draft: {
        schemaVersion: "1.0",
        mode: "deductive",
        deductions: [
          { ruleId: "unknown", triggered: true, deduction: 5, reason: "无效规则", evidence: [evidence(1)], confidence: 0.9 },
        ],
        strengths: [], improvements: [], warnings: [],
      },
    })).toThrow(GradingResultValidationError);

    expect(() => finalizeGradingDraft({
      rubric: deductiveRubric,
      submission: { path: "submission-v1.md", lineCount: 20, lines: Array(20).fill("合成报告中的短证据"), hash: "c".repeat(64) },
      draft: {
        schemaVersion: "1.0",
        mode: "deductive",
        deductions: deductiveRubric.rules.map((rule) => ({
          ruleId: rule.id,
          triggered: false,
          deduction: 0,
          reason: "未触发",
          evidence: [{ ...evidence(21), path: "../other-session/submission.md" }],
          confidence: 0.9,
        })),
        strengths: [], improvements: [], warnings: [],
      },
    })).toThrow(/current locked submission/i);
  });

  it("requires one decision for every deductive rule, including rules not triggered", () => {
    const parsed = gradingDraftSchema.safeParse({
      schemaVersion: "1.0",
      mode: "deductive",
      deductions: [],
      strengths: [], improvements: [], warnings: [],
    });
    expect(parsed.success).toBe(true);
    expect(() => finalizeGradingDraft({
      rubric: deductiveRubric,
      submission: { path: "submission-v1.md", lineCount: 10, lines: Array(10).fill("合成报告中的短证据"), hash: "d".repeat(64) },
      draft: parsed.data!,
    })).toThrow(/every rubric rule/i);
  });

  it("supports additive and hybrid drafts while keeping the score program-owned", () => {
    const additive: Rubric = {
      schemaVersion: "1.0", mode: "additive", totalScore: 10, partialCreditAllowed: true,
      criteria: [{ id: "quality", name: "质量", description: "成果质量", maxScore: 10, scorePolicy: "continuous", evidenceRequired: true }],
    };
    const additiveResult = finalizeGradingDraft({
      rubric: additive,
      submission: { path: "submission-v1.md", lineCount: 5, lines: Array(5).fill("合成报告中的短证据"), hash: "e".repeat(64) },
      draft: { schemaVersion: "1.0", mode: "additive", criteria: [{ criterionId: "quality", score: 8, reason: "完成良好", evidence: [evidence(2)], confidence: 0.8 }], strengths: [], improvements: [], warnings: [] },
    });
    expect(additiveResult.score.earned).toBe(8);

    const hybrid: Rubric = {
      schemaVersion: "1.0", mode: "hybrid", totalScore: 10, partialCreditAllowed: true,
      criteria: additive.criteria,
      bonusRules: [{ id: "bonus", name: "创新", condition: "有创新", bonus: 2, maxBonus: 2, occurrence: "once", evidenceRequired: true }],
      deductionRules: [{ id: "late", name: "迟交", condition: "迟交", deduction: 1, maxDeduction: 1, occurrence: "once", evidenceRequired: false }],
      overlapGroups: [],
    };
    const hybridResult = finalizeGradingDraft({
      rubric: hybrid,
      submission: { path: "submission-v1.md", lineCount: 5, lines: Array(5).fill("合成报告中的短证据"), hash: "f".repeat(64) },
      draft: {
        schemaVersion: "1.0", mode: "hybrid",
        criteria: [{ criterionId: "quality", score: 8, reason: "完成良好", evidence: [evidence(2)], confidence: 0.8 }],
        bonuses: [{ ruleId: "bonus", triggered: true, bonus: 2, reason: "方案创新", evidence: [evidence(3)], confidence: 0.9 }],
        deductions: [{ ruleId: "late", triggered: true, deduction: 1, reason: "迟交", evidence: [], confidence: 1 }],
        strengths: [], improvements: [], warnings: [],
      },
    });
    expect(hybridResult.score.earned).toBe(9);
    expect(hybridResult.review.reasons).toContain("EVIDENCE_INSUFFICIENT");
  });

  it("auto-derives range selectedLevelId while enforcing exact-level and rule occurrence increments", () => {
    const additive: Rubric = {
      schemaVersion: "1.0", mode: "additive", totalScore: 10, partialCreditAllowed: true,
      criteria: [{ id: "quality", name: "质量", description: "成果质量", maxScore: 10, scorePolicy: "range", evidenceRequired: false, levels: [
        { id: "low", minScore: 0, maxScore: 4, condition: "较弱" },
        { id: "high", minScore: 5, maxScore: 10, condition: "良好" },
      ] }],
    };
    const submission = { path: "submission-v1.md", lineCount: 5, lines: Array(5).fill("合成报告中的短证据"), hash: "1".repeat(64) };
    const base = { schemaVersion: "1.0" as const, mode: "additive" as const, strengths: [], improvements: [], warnings: [] };
    // Auto-derives selectedLevelId even if omitted or stale after cross-band score edit
    const resynced = finalizeGradingDraft({ rubric: additive, submission, draft: { ...base, criteria: [{ criterionId: "quality", selectedLevelId: "low", score: 8, reason: "跨档改分", evidence: [], confidence: 1 }] } });
    expect(resynced.score.earned).toBe(8);
    expect(resynced.decisions.mode === "additive" && resynced.decisions.criteria[0]?.selectedLevelId).toBe("high");
    const omitted = finalizeGradingDraft({ rubric: additive, submission, draft: { ...base, criteria: [{ criterionId: "quality", score: 3, reason: "自动归档", evidence: [], confidence: 1 }] } });
    expect(omitted.decisions.mode === "additive" && omitted.decisions.criteria[0]?.selectedLevelId).toBe("low");
    expect(() => finalizeGradingDraft({ rubric: additive, submission, draft: { ...base, criteria: [{ criterionId: "quality", selectedLevelId: "low", score: 0.009, reason: "精度过高", evidence: [], confidence: 1 }] } })).toThrow(/two decimal/i);

    const exactRubric: Rubric = {
      schemaVersion: "1.0", mode: "additive", totalScore: 10, partialCreditAllowed: true,
      criteria: [{ id: "quality", name: "质量", description: "成果质量", maxScore: 10, scorePolicy: "exact-level", evidenceRequired: false, levels: [
        { id: "low", minScore: 0, maxScore: 0, condition: "未达标" },
        { id: "high", minScore: 10, maxScore: 10, condition: "达标" },
      ] }],
    };
    expect(() => finalizeGradingDraft({ rubric: exactRubric, submission, draft: { ...base, criteria: [{ criterionId: "quality", selectedLevelId: "low", score: 10, reason: "等级与分值冲突", evidence: [], confidence: 1 }] } })).toThrow(/exact level/i);
    expect(() => finalizeGradingDraft({ rubric: exactRubric, submission, draft: { ...base, criteria: [{ criterionId: "quality", score: 5, reason: "非法中间分", evidence: [], confidence: 1 }] } })).toThrow(/valid level/i);

    const perOccurrence: Rubric = { schemaVersion: "1.0", mode: "deductive", totalScore: 20, overlapGroups: [], rules: [
      { id: "error", name: "错误", condition: "每处错误", deduction: 3, maxDeduction: 9, occurrence: "per-occurrence", evidenceRequired: false },
    ] };
    expect(() => finalizeGradingDraft({ rubric: perOccurrence, submission, draft: { schemaVersion: "1.0", mode: "deductive", deductions: [{ ruleId: "error", triggered: true, deduction: 4, reason: "任意扣分", evidence: [], confidence: 1 }], strengths: [], improvements: [], warnings: [] } })).toThrow(/increment/i);
    expect(finalizeGradingDraft({ rubric: perOccurrence, submission, draft: { schemaVersion: "1.0", mode: "deductive", deductions: [{ ruleId: "error", triggered: true, deduction: 6, occurrences: 2, reason: "两处错误", evidence: [], confidence: 1 }], strengths: [], improvements: [], warnings: [] } }).score.earned).toBe(14);
  });

  it("allows integer range deductions while preserving legacy fixed deductions", () => {
    const submission = { path: "submission-v1.md", lineCount: 1, lines: ["report"], hash: "3".repeat(64) };
    const rangeRubric: Rubric = { schemaVersion: "1.0", mode: "deductive", totalScore: 20, overlapGroups: [], rules: [
      { id: "severity", name: "Severity", condition: "Weak quality", amountPolicy: "range", maxDeduction: 20, occurrence: "once", evidenceRequired: false },
    ] };
    const rangeDraft = (deduction: number) => ({
      schemaVersion: "1.0" as const,
      mode: "deductive" as const,
      deductions: [{ ruleId: "severity", triggered: true, deduction, reason: "Severity-based deduction", evidence: [], confidence: 1 }],
      strengths: [], improvements: [], warnings: [],
    });

    expect(finalizeGradingDraft({ rubric: rangeRubric, submission, draft: rangeDraft(4) }).score.earned).toBe(16);
    expect(() => finalizeGradingDraft({ rubric: rangeRubric, submission, draft: rangeDraft(4.5) })).toThrow(/integer/i);
    expect(() => finalizeGradingDraft({ rubric: rangeRubric, submission, draft: rangeDraft(21) })).toThrow(/maximum/i);

    const legacyFixed: Rubric = { schemaVersion: "1.0", mode: "deductive", totalScore: 20, overlapGroups: [], rules: [
      { id: "fixed", name: "Fixed", condition: "Missing", deduction: 20, maxDeduction: 20, occurrence: "once", evidenceRequired: false },
    ] };
    const fixedDraft = { ...rangeDraft(4), deductions: [{ ...rangeDraft(4).deductions[0]!, ruleId: "fixed" }] };
    expect(() => finalizeGradingDraft({ rubric: legacyFixed, submission, draft: fixedDraft })).toThrow(/fixed/i);
  });

  it("rejects a fabricated quote even when its path and line range are valid", () => {
    expect(() => finalizeGradingDraft({
      rubric: deductiveRubric,
      submission: { path: "submission-v1.md", lineCount: 80, lines: Array(80).fill("真实正文"), hash: "2".repeat(64) },
      draft: {
        schemaVersion: "1.0", mode: "deductive",
        deductions: deductiveRubric.rules.map((rule) => ({ ruleId: rule.id, triggered: false, deduction: 0, reason: "未触发", evidence: [{ ...evidence(1), quote: "伪造引文" }], confidence: 0.9 })),
        strengths: [], improvements: [], warnings: [],
      },
    })).toThrow(/quote must occur/i);
  });

  it("accepts a structured grading argument as required evidence without a verbatim quote", () => {
    const draft = {
      schemaVersion: "1.0" as const,
      mode: "deductive" as const,
      deductions: deductiveRubric.rules.map((rule) => ({
        ruleId: rule.id,
        triggered: rule.id === "background_incomplete",
        deduction: rule.id === "background_incomplete" ? 10 : 0,
        reason: "根据完成度作出判断",
        evidence: [{
          kind: "analysis" as const,
          observation: "报告提到了问题背景，但意义部分只有一句概括。",
          rubricBasis: "该规则要求完整呈现背景、待解决问题和意义。",
          scoreJustification: "三项中有一项明显不充分，因此触发中等程度扣分10分。",
        }],
        confidence: 0.9,
      })),
      strengths: [], improvements: [], warnings: [],
    };

    expect(finalizeGradingDraft({ rubric: deductiveRubric, submission: { path: "submission-v1.md", lineCount: 80, lines: Array(80).fill("合成报告中的短证据"), hash: "a".repeat(64) }, draft }).score).toEqual({ earned: 90, possible: 100 });
  });

  it("enforces v2.0 step-aligned range deductions, bonuses, and scoreCaps in program code", () => {
    const v2Rubric: Rubric = {
      schemaVersion: "2.0",
      mode: "hybrid",
      totalScore: 100,
      criteria: [
        { id: "c1", name: "内容", description: "核心内容", maxScore: 100, scoringType: "scored", step: 0.5, evidenceRequired: false, levels: [
          { id: "low", minScore: 0, maxScore: 59.5, condition: "较弱" },
          { id: "high", minScore: 60, maxScore: 100, condition: "达标" },
        ] },
      ],
      bonusRules: [
        { id: "b1", name: "亮点", condition: "有深度亮点", policy: "range", maxAmount: 5, step: 0.5, evidenceRequired: false },
      ],
      deductionRules: [
        { id: "d1", name: "表达", condition: "表达瑕疵", policy: "range", maxAmount: 2.5, step: 0.5, evidenceRequired: false },
      ],
      scoreCaps: [
        { id: "short", name: "字数不足封顶", condition: "不足300字", maxTotalScore: 30, evidenceRequired: false },
      ],
      overlapGroups: [],
    };
    const submission = { path: "submission-v1.md", lineCount: 5, lines: Array(5).fill("正文"), hash: "4".repeat(64) };

    const capped = finalizeGradingDraft({
      rubric: v2Rubric,
      submission,
      draft: {
        schemaVersion: "1.0",
        mode: "hybrid",
        criteria: [{ criterionId: "c1", score: 85.5, reason: "分析较好", evidence: [], confidence: 0.9 }],
        bonuses: [{ ruleId: "b1", triggered: true, bonus: 1.5, reason: "有一定亮点", evidence: [], confidence: 0.9 }],
        deductions: [{ ruleId: "d1", triggered: true, deduction: 1.5, reason: "轻微格式问题", evidence: [], confidence: 0.9 }],
        scoreCaps: [{ ruleId: "short", triggered: true, reason: "篇幅不足300字", evidence: [], confidence: 0.95 }],
        strengths: [],
        improvements: [],
        warnings: [],
      },
    });
    expect(capped.score).toEqual({ earned: 30, possible: 100 });
    expect(isHighConfidenceAutoConfirmEligible(capped)).toBe(false);
    expect(capped.decisions.mode === "hybrid" && capped.decisions.criteria[0]?.selectedLevelId).toBe("high");

    // Step mismatch rejected (0.3 is not aligned to step 0.5)
    expect(() => finalizeGradingDraft({
      rubric: v2Rubric,
      submission,
      draft: {
        schemaVersion: "1.0",
        mode: "hybrid",
        criteria: [{ criterionId: "c1", score: 85.3, reason: "步长不对齐", evidence: [], confidence: 0.9 }],
        bonuses: [{ ruleId: "b1", triggered: false, bonus: 0, reason: "无", evidence: [], confidence: 0.9 }],
        deductions: [{ ruleId: "d1", triggered: false, deduction: 0, reason: "无", evidence: [], confidence: 0.9 }],
        scoreCaps: [{ ruleId: "short", triggered: false, reason: "字数达标", evidence: [], confidence: 0.95 }],
        strengths: [],
        improvements: [],
        warnings: [],
      },
    })).toThrow(/step 0.5/i);
  });
});
