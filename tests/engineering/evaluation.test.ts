import { expect, it } from "vitest";
import { assessAnswer, summarizeGrades, percentile } from "../../evals/metrics.js";
import { readConsensus } from "../../evals/review.js";
import { samples } from "../../evals/fixtures/course.js";

it("requires exact citation ranges and no citations for unknown questions", () => {
  const expected = { path: "lesson.md", startLine: 2, endLine: 2 };
  const citation = { type: "knowledge" as const, ...expected };
  const code = "LAB-1-100";
  const answer = { answer: code, insufficient: false, citations: [citation] };
  expect(assessAnswer(answer, expected, code)).toBeNull();
  expect(assessAnswer({ ...answer, citations: [] }, expected, code)).toBe("citation");
  const extra = { ...answer, citations: [citation, { ...citation, endLine: 3 }] };
  expect(assessAnswer(extra, expected, code)).toBe("citation");
  expect(assessAnswer({ ...answer, insufficient: true }, null, code)).toBe("insufficient");
});

it("requires the complete archive code and rejects conflicting codes even with a valid citation", () => {
  const expected = { path: "unit-1.md", startLine: 2, endLine: 2 };
  const citations = [{ type: "knowledge" as const, ...expected }];
  const check = (answer: string, refs = citations) =>
    assessAnswer({ answer, insufficient: false, citations: refs }, expected, "LAB-1-100");
  expect(check("LAB-1-1000")).toBe("answer");
  expect(check("XLAB-1-100")).toBe("answer");
  expect(check("LAB-1-100-A")).toBe("answer");
  expect(check("LAB-1-100 或 LAB-1-101")).toBe("answer");
  expect(check("LAB-1-1000", [])).toBe("answer-and-citation");
  expect(check("归档编号为LAB-1-100。")).toBeNull();
  expect(check("**LAB-1-100**")).toBeNull();
});

it("does not let good repeats hide a round that fails the 20-sample threshold", () => {
  const grades = samples.map(({ id, ref }, index) => ({
    id,
    ref,
    attempts: [1, 2, 3].map((repeat) => ({
      repeat,
      auto: false,
      scores: repeat === 1 && index < 3 ? [ref.scores[0]! + 2, ref.scores[1]!] : ref.scores,
    })),
  }));
  const summary = summarizeGrades(grades);
  expect(summary.over10).toBe(0.05);
  expect(summary.passed).toBe(false);
});

it("keeps repeats out of the sample count and measures normalized errors, review risk and jitter", () => {
  const ref = {
    scores: [3, 4],
    ranges: [
      [2, 3],
      [4, 4],
    ],
    review: true,
  };
  const report = summarizeGrades([
    {
      id: "g1",
      ref,
      attempts: [
        { scores: [4, 5], auto: true, repeat: 1 },
        { scores: [2, 4], auto: false, repeat: 2 },
      ],
    },
  ]);
  expect(report).toMatchObject({
    samples: 1,
    mae: 15,
    over10: 0.5,
    inRange: 0.5,
    falseAuto: 1,
    maxSpread: 30,
    passed: false,
  });
  expect(percentile([9, 3, 1, 4], 0.5)).toBe(3);
  expect(percentile([9, 3, 1, 4], 0.95)).toBe(9);
});

it("rejects missing, duplicate or inconsistent teacher reviews", () => {
  const rows = samples.map(({ id }) => ({
    id,
    a: [4, 3],
    b: [3, 3],
    scores: [4, 3],
    ranges: [
      [3, 4],
      [3, 3],
    ],
    review: false,
  }));
  const data = { fixtures: "a".repeat(64), reviewers: ["T01", "T02"], rows };
  expect(readConsensus(data, data.fixtures).size).toBe(20);
  for (const bad of [
    { fixtures: "b".repeat(64) },
    { reviewers: ["T01", "T01"] },
    { rows: rows.slice(1) },
    { rows: rows.map(() => rows[0]) },
    { rows: rows.map((row) => ({ ...row, scores: [1, 1] })) },
  ])
    expect(() => readConsensus({ ...data, ...bad }, data.fixtures)).toThrow();
});
