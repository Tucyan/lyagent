import { describe, expect, it } from "vitest";
import { finalizeGradingDraft, isHighConfidenceAutoConfirmEligible } from "../../../src/schemas/grading.js";
import type { Rubric } from "../../../src/schemas/rubric.js";

const labels = ["目的", "对象", "变量", "步骤", "对照"];
const checks = labels.map((label, i) =>
  i < 3 ? { label, met: true, quote: label + "说明" } : { label, met: false },
);
const general = {
  score: 2,
  reason: "有两项",
  evidence: [{ kind: "analysis", observation: "两项", rubricBasis: "按要求", scoreJustification: "得2分" }],
};
const description = "目的、对象、变量、步骤、对照各一分，按明确出现的要点计分，缺少不给分。";
function grade(
  fields: object,
  text = description,
  hybrid = false,
  source: "agent" | "legacy" | "teacher" = "agent",
) {
  const base = {
    schemaVersion: "2.0" as const,
    totalScore: 5,
    criteria: [
      {
        id: "method",
        name: "方法",
        description: text,
        scoringType: "scored" as const,
        step: 0.5 as const,
        maxScore: 5,
        evidenceRequired: true,
      },
    ],
  };
  const rubric: Rubric = hybrid
    ? { ...base, mode: "hybrid", bonusRules: [], deductionRules: [], overlapGroups: [] }
    : { ...base, mode: "additive" };
  return finalizeGradingDraft({
    rubric,
    source,
    submission: {
      path: "submission-v1.md",
      hash: "a".repeat(64),
      lineCount: 2,
      lines: ["目的说明、对象说明", "变量说明"],
    },
    draft: {
      schemaVersion: "1.0",
      mode: rubric.mode,
      criteria: [{ criterionId: "method", confidence: 0.96, ...fields }],
      bonuses: [],
      deductions: [],
      strengths: [],
      improvements: [],
      warnings: [],
    },
  });
}

describe("point-based criterion grading", () => {
  it("keeps a legacy subtotal readable without allowing automatic publication", () => {
    const legacy = grade(general, description, false, "legacy");
    expect(legacy.score.earned).toBe(2);
    expect(legacy.review.reasons).toContain("SCORE_CONFLICT");
    expect(isHighConfidenceAutoConfirmEligible(legacy)).toBe(false);
  });
  it("preserves teacher overrides without presenting stale checks as their basis", () => {
    const result = grade({ pointChecks: checks }, description);
    if (result.decisions.mode === "deductive") throw Error();
    const original = result.decisions.criteria[0]!;
    const edited = grade({ ...original, score: 4, reason: "核实后给4分" }, description, false, "teacher");
    expect(edited.score.earned).toBe(4);
    expect(edited.review.reasons).toContain("SCORE_CONFLICT");
    if (edited.decisions.mode === "deductive") throw Error();
    expect(edited.decisions.criteria[0]?.pointChecks).toBeUndefined();
    expect(original.pointChecks).toEqual(checks);
  });
  it.each([false, true])(
    "derives the score and line evidence from complete, unordered judgments (hybrid=%s)",
    (hybrid) => {
      const result = grade({ pointChecks: [...checks].reverse() }, description, hybrid);
      expect(result.score.earned).toBe(3);
      expect(isHighConfidenceAutoConfirmEligible(result)).toBe(true);
      if (result.decisions.mode === "deductive") throw Error();
      const item = result.decisions.criteria[0]!;
      expect(item.pointChecks).toEqual(checks);
      expect(item.reason).toContain("对照");
      expect(item.evidence).toContainEqual(expect.objectContaining({ quote: "变量说明", startLine: 2 }));
    },
  );
  it("supports explicit unequal weights and decimals", () => {
    expect(
      grade({ pointChecks: [checks[0], checks[3], checks[1]] }, "目的（1.5分）、对象（2分）、步骤（1.5分）").score
        .earned,
    ).toBe(3.5);
  });
  it("recognizes a prefixed list with units and short labels", () => {
    expect(
      grade({ pointChecks: checks }, "方法设计共5分，目的、对象、变量、步骤、对照，每项1分。").score.earned,
    ).toBe(3);
  });
  it("withholds unsupported, duplicated and ambiguous awards", () => {
    for (const quote of [undefined, "对象说明"]) {
      const result = grade({ pointChecks: [{ ...checks[0], quote }, ...checks.slice(1)] });
      expect(isHighConfidenceAutoConfirmEligible(result)).toBe(false);
    }
  });
  it("flags explicit full-credit and zero claims even without an Arabic number", () => {
    for (const reason of ["完整，给予满分。", "本项得零分。", "得分为 4/5。", "三点各1分，合计2分。"]) {
      expect(grade({ ...general, reason }, "整体评价").review.reasons).toContain("SCORE_CONFLICT");
    }
  });
  it("rejects aggregate-only, duplicate, missing, unknown or fabricated judgments", () => {
    expect(() => grade(general)).toThrow(/pointChecks/);
    for (const invalid of [
      checks.slice(1),
      [checks[0], ...checks.slice(0, -1)],
      [...checks.slice(1), { label: "新项", met: false }],
      [{ ...checks[0], quote: "编造的引文" }, ...checks.slice(1)],
    ]) {
      expect(() => grade({ pointChecks: invalid })).toThrow(/point|quote/i);
    }
  });
  it("routes inconsistent score claims to review instead of trusting the supplied number", () => {
    const result = grade({ ...general, pointChecks: checks });
    expect(result.score.earned).toBe(3);
    expect(result.review.reasons).toContain("SCORE_CONFLICT");
    expect(isHighConfidenceAutoConfirmEligible(result)).toBe(false);
  });
  it("does not invent a point split for a qualitative or ambiguous criterion", () => {
    for (const text of [
      "综合评价实验设计",
      "目的、步骤各一分，另酌情加分",
      "甲、甲各2.5分",
      "按完整性和合理性评分",
    ]) {
      expect(grade(general, text).score.earned).toBe(2);
    }
  });
  it("blocks explicit conflicting totals in a free-form reason or analysis", () => {
    for (const fields of [
      { ...general, reason: "按要点计3分得2分。" },
      { ...general, reason: "三项各1分，合计4分。" },
      { ...general, evidence: [{ ...general.evidence[0], scoreJustification: "本项得分为 3 分。" }] },
    ])
      expect(grade(fields, "整体评价").review.reasons).toContain("SCORE_CONFLICT");
    expect(grade({ ...general, reason: "两个维度各得1分，合计2分。" }, "整体评价").review.requiresReview).toBe(
      false,
    );
  });
});
