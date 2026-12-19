import { describe, expect, it } from "vitest";
import { finalizeGradingDraft, isHighConfidenceAutoConfirmEligible } from "../../../src/schemas/grading.js";
import { computeDecisionScorePreview } from "../../../src/schemas/rubric-engine.js";
import type { Rubric } from "../../../src/schemas/rubric.js";

const submission = {
  path: "submission.md",
  lines: ["本报告未附测试截图", "未提交调试记录", "结构松散"],
  lineCount: 3,
  hash: "e".repeat(64),
};
const proof = (line: number) => ({
  kind: "text",
  path: submission.path,
  heading: "实验",
  startLine: line,
  endLine: line,
  quote: submission.lines[line - 1],
});
const names = [
  "缺少验证过程",
  "验证过程缺少测试截图",
  "验证过程不完整",
  "验证过程质量一般",
  "验证过程缺少调试记录",
  "背景质量一般",
];
const weights = [40, 15, 10, 5, 8, 5];
const analysis = {
  kind: "analysis",
  observation: "未附",
  rubricBasis: "要求提供",
  scoreJustification: "缺少必要材料",
};
function run(
  ids: number[],
  options: {
    group?: "sum" | "highest-only";
    hybrid?: boolean;
    source?: "legacy" | "teacher" | "agent";
    analysisOnly?: boolean;
    compact?: boolean;
    includeAmounts?: boolean;
    quote?: string;
  } = {},
) {
  const rules = names.map((name, i) => ({
    id: "r" + i,
    name,
    condition: name,
    policy: "fixed" as const,
    amount: weights[i]!,
    evidenceRequired: true,
    ...(options.group ? { overlapGroup: "g" } : {}),
  }));
  const base = {
    schemaVersion: "2.0" as const,
    totalScore: 100,
    overlapGroups: options.group ? [{ id: "g", aggregation: options.group }] : [],
  };
  const rubric: Rubric = options.hybrid
    ? {
        ...base,
        mode: "hybrid",
        criteria: [
          {
            id: "a",
            name: "主体",
            description: "综合",
            step: 1,
            scoringType: "scored",
            maxScore: 100,
            evidenceRequired: false,
          },
        ],
        bonusRules: [],
        deductionRules: rules,
      }
    : { ...base, mode: "deductive", rules };
  const draft = {
    schemaVersion: "1.0",
    mode: rubric.mode,
    criteria: [{ criterionId: "a", score: 100, reason: "符合", confidence: 0.99, evidence: [] }],
    bonuses: [],
    strengths: [],
    improvements: [],
    warnings: [],
    deductions: rules.map(({ id, amount }, i) => ({
      ruleId: id,
      triggered: ids.includes(i),
      reason: ids.includes(i) ? names[i] + (options.includeAmounts ? "，扣" + amount + "分" : "") : "无",
      confidence: 0.99,
      ...(options.compact
        ? ids.includes(i)
          ? { quote: options.quote ?? submission.lines[0] }
          : {}
        : {
            deduction: ids.includes(i) ? amount : 0,
            evidence: !ids.includes(i)
              ? []
              : options.analysisOnly
                ? [analysis]
                : [proof(i === 4 ? 2 : i === 5 ? 3 : 1)],
          }),
    })),
  };
  const result = finalizeGradingDraft({ rubric, draft, submission, source: options.source ?? "agent" });
  expect(computeDecisionScorePreview(rubric, result.decisions).earned).toBe(result.score.earned);
  return result;
}
describe("deduction overlap and automatic publication", () => {
  it("checks original reasons against the proposed amount before resolving overlaps", () => {
    const r = run([1, 2], { includeAmounts: true });
    expect(r.review.reasons).toContain("DEDUCTION_OVERLAP");
    expect(r.review.reasons).not.toContain("SCORE_CONFLICT");
  });
  it("flags a repeated excerpt without merging distinct missing elements", () => {
    const r = run([1, 4], { compact: true });
    expect(r.score.earned).toBe(77);
    expect(r.review.reasons).toContain("DEDUCTION_OVERLAP");
    expect(() => run([1], { compact: true, quote: "不存在的引文" })).toThrow(/quote/);
  });
  it.each([false, true])("keeps specific losses once and exposes the suppressed reasons (hybrid=%s)", (hybrid) => {
    const r = run([1, 2, 3, 4], { hybrid });
    expect(r.score.earned).toBe(77);
    if (r.decisions.mode === "additive") throw Error();
    expect(r.decisions.deductions.filter((d) => d.triggered).map((d) => d.ruleId)).toEqual(["r1", "r4"]);
    expect(r.decisions.deductions[2]?.reason).toContain("暂不重复扣分");
    expect(r.review.reasons).toContain("DEDUCTION_OVERLAP");
    expect(isHighConfidenceAutoConfirmEligible(r)).toBe(false);
  });
  it("does not stack a whole-section absence with detail or quality losses", () => {
    expect(run([0, 1, 2, 3, 4]).score.earned).toBe(60);
    expect(run([2, 3]).score.earned).toBe(90);
    expect(run([1, 5]).score.earned).toBe(80);
  });
  it("keeps explicit aggregation, teacher decisions and old totals authoritative", () => {
    expect(run([1, 2, 3], { group: "sum" }).score.earned).toBe(70);
    expect(run([1, 2, 3], { group: "highest-only" }).score.earned).toBe(85);
    for (const source of ["teacher", "legacy"] as const) {
      const r = run([1, 2, 3], { source });
      expect(r.score.earned).toBe(70);
      expect(r.review.reasons).toContain("DEDUCTION_OVERLAP");
    }
  });
  it("blocks qualitative or unsupported penalties but keeps independent documented penalties eligible", () => {
    expect(run([3]).review.reasons).toContain("QUALITATIVE_DEDUCTION");
    expect(run([1], { analysisOnly: true }).review.reasons).toContain("EVIDENCE_INSUFFICIENT");
    expect(isHighConfidenceAutoConfirmEligible(run([1, 4]))).toBe(true);
  });
  it("derives fixed deductions and locations from compact semantic decisions", () => {
    const r = run([1], { compact: true });
    expect(r.score.earned).toBe(85);
    if (r.decisions.mode === "additive") throw Error();
    expect(r.decisions.deductions[1]?.evidence[0]).toMatchObject({ kind: "text", startLine: 1 });
    expect(isHighConfidenceAutoConfirmEligible(r)).toBe(true);
  });
  it("routes very low scores to review regardless of criterion position or total confidence", () => {
    for (const scores of [
      [1, 5],
      [5, 1],
      [0, 5],
      [1.5, 5],
    ]) {
      const rubric: Rubric = {
        schemaVersion: "2.0",
        mode: "additive",
        totalScore: 10,
        criteria: scores.map((_, i) => ({
          id: "X" + i,
          name: "项目" + i,
          description: "综合",
          maxScore: 5,
          scoringType: "scored",
          step: 0.5,
          evidenceRequired: true,
        })),
      };
      const r = finalizeGradingDraft({
        rubric,
        submission,
        draft: {
          schemaVersion: "1.0",
          mode: "additive",
          strengths: [],
          improvements: [],
          warnings: [],
          criteria: scores.map((score, i) => ({
            criterionId: "X" + i,
            score,
            reason: "综合评价",
            confidence: 1,
            evidence: [proof(i + 1)],
          })),
        },
      });
      expect(r.review.reasons.includes("LOW_SCORE")).toBe(Math.min(...scores) <= 1);
      expect(isHighConfidenceAutoConfirmEligible(r, { threshold: 0, minimumThreshold: 0 })).toBe(
        Math.min(...scores) > 1,
      );
    }
  });
});
