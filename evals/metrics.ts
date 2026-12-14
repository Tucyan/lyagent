import { matchesKnowledgeCitation, type CourseAnswer, type KnowledgeCitation } from "../src/schemas/qa-stream.js";
import { rubric } from "./fixtures/course.js";

export function assessAnswer(
  answer: CourseAnswer,
  expected: Omit<KnowledgeCitation, "type"> | null,
  expectedCode: string,
) {
  if (!expected) return answer.insufficient && answer.citations.length === 0 ? null : "insufficient";
  const cited =
    !answer.insufficient &&
    answer.citations.length > 0 &&
    answer.citations.every((c) => matchesKnowledgeCitation(c, expected));
  const codes = answer.answer.match(/(?<![\w-])LAB-[\w-]+/g);
  if (!codes || codes.some((code) => code !== expectedCode)) return cited ? "answer" : "answer-and-citation";
  return cited ? null : "citation";
}

export function percentile(values: number[], p: number) {
  return values.slice().sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? null;
}

export type Attempt = { scores: number[]; auto: boolean; repeat: number };
export type Reference = { scores: number[]; ranges: number[][]; review: boolean };
export type Grade = { id: string; ref: Reference; attempts: Attempt[] };

const total = (scores: number[]) => (scores.reduce((s, n) => s + n, 0) * 100) / rubric.totalScore;
export const rounds = [1, 2, 3];

function measure(grades: Grade[]) {
  let error = 0,
    over = 0,
    inside = 0,
    items = 0,
    count = 0,
    auto = 0,
    falseAuto = 0,
    maxSpread = 0;
  const deviations = [];
  for (const { id, ref, attempts } of grades) {
    const totals = attempts.map((a) => total(a.scores));
    if (totals.length > 1) maxSpread = Math.max(maxSpread, Math.max(...totals) - Math.min(...totals));
    for (const [index, attempt] of attempts.entries()) {
      const delta = totals[index]! - total(ref.scores);
      const outside = ref.ranges.flatMap(([lo, hi], i) =>
        attempt.scores[i]! >= lo! && attempt.scores[i]! <= hi! ? [] : [i],
      );
      const unsafe = attempt.auto && (ref.review || outside.length > 0 || Math.abs(delta) > 10);
      if (delta || outside.length || unsafe)
        deviations.push({ id, repeat: attempt.repeat, delta, outside, unsafe });
      count++;
      error += Math.abs(delta);
      if (Math.abs(delta) > 10) over++;
      items += ref.ranges.length;
      inside += ref.ranges.length - outside.length;
      if (attempt.auto) auto++;
      if (unsafe) falseAuto++;
    }
  }
  const mae = count ? error / count : null,
    over10 = count ? over / count : null,
    inRange = items ? inside / items : null;
  return {
    samples: grades.length,
    count,
    mae,
    over10,
    inRange,
    maxSpread,
    auto,
    falseAuto,
    falseAutoRate: auto ? falseAuto / auto : null,
    deviations,
    passed:
      mae !== null &&
      mae <= 5 &&
      over10 !== null &&
      over10 <= 0.1 &&
      inRange !== null &&
      inRange >= 0.85 &&
      falseAuto === 0,
  };
}

export function summarizeGrades(grades: Grade[]) {
  const summary = measure(grades);
  const byRound = rounds.map((repeat) => {
    const group = grades.map((g) => ({ ...g, attempts: g.attempts.filter((a) => a.repeat === repeat) }));
    const { mae, over10, inRange, passed, count } = measure(group);
    return { repeat, count, mae, over10, inRange, passed: passed && group.every((g) => g.attempts.length === 1) };
  });
  const distinct = new Set(grades.map((g) => g.id)).size;
  return {
    ...summary,
    byRound,
    passed:
      distinct >= 20 &&
      distinct === grades.length &&
      summary.count === distinct * rounds.length &&
      summary.passed &&
      byRound.every((r) => r.passed),
  };
}
