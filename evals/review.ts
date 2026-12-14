import { z } from "zod";
import { samples } from "./fixtures/course.js";

const point = z.number().int().min(0).max(5);
const pair = z.tuple([point, point]);
const sheet = z.strictObject({
  fixtures: z.string().regex(/^[a-f0-9]{64}$/),
  reviewers: z.tuple([z.string().regex(/^T[0-9]{2,4}$/), z.string().regex(/^T[0-9]{2,4}$/)]),
  rows: z
    .array(
      z.strictObject({
        id: z.string(),
        a: pair,
        b: pair,
        scores: pair,
        ranges: z.tuple([pair, pair]),
        review: z.boolean(),
      }),
    )
    .length(samples.length),
});

export function readConsensus(input: unknown, digest: string) {
  const { fixtures, reviewers, rows } = sheet.parse(input);
  const refs = new Map(rows.map((row) => [row.id, row]));
  if (
    fixtures !== digest ||
    reviewers[0] === reviewers[1] ||
    samples.some((s) => !refs.has(s.id)) ||
    rows.some((row) => row.ranges.some(([min, max], i) => min > row.scores[i]! || max < row.scores[i]!))
  )
    throw Error("invalid consensus");
  return refs;
}
