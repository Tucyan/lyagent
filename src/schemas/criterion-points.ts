import { z } from "zod";
import { fromUnits, toUnits, validateStepAligned, type NormalizedCriterion } from "./rubric-engine.js";

const chineseDigits = "零一二三四五六七八九十";
const numberOf = (value: string) => (chineseDigits.includes(value) ? chineseDigits.indexOf(value) : Number(value));
export type CriterionPoint = { label: string; points: number };

// Only compile exhaustive, unambiguous lists. Never infer weights from the number of nouns.
export function criterionPoints(criterion: NormalizedCriterion): CriterionPoint[] | undefined {
  if (criterion.scoringType !== "scored" || criterion.binaryOnly || criterion.levels.length) return;
  const header = /^[^、，,。；;]{0,60}?(?:共|满分)\s*(\d+(?:\.\d{1,2})?)\s*分[，,：:。]\s*/u.exec(
    criterion.description.trim(),
  );
  if (header && Number(header[1]) !== criterion.maxScore) return;
  const text = criterion.description
    .trim()
    .slice(header?.[0].length ?? 0)
    .replace(/^(?:评分要点|得分点|要点|评分标准)\s*[：:]\s*/u, "")
    .replace(/[。.]$/u, "")
    .replace(
      /[，,。；;]\s*(?:按(?:明确)?出现的要点计分[，,]?)?(?:缺少|缺失|缺项|未出现)(?:的要点)?不(?:给|得)分$/u,
      "",
    );
  const equal = /^(.+?)\s*(?:各|每项|每个要点)\s*([一二三四五六七八九十]|\d+(?:\.\d{1,2})?)\s*分$/u.exec(text);
  const labels = (equal?.[1] ?? text).replace(/[，,]$/u, "").split(/[、，,；;]/u);
  if (labels.length < 2 || labels.length > 20) return;
  const result: CriterionPoint[] = [];
  for (const token of labels) {
    const pair = /^(.+?)\s*[（(]\s*([一二三四五六七八九十]|\d+(?:\.\d{1,2})?)\s*分\s*[）)]$/u.exec(token.trim());
    const label = (equal ? token : pair?.[1])?.trim();
    const amount = equal?.[2] ?? pair?.[2];
    if (
      !label ||
      label.length > 60 ||
      /[。！？：:（）()\n]|(?:任选|酌情|最多|至少|每次|扣分|可选)/u.test(label) ||
      !amount ||
      result.some((p) => p.label === label)
    )
      return;
    const points = numberOf(amount);
    if (points <= 0 || !validateStepAligned(points, criterion.step)) return;
    result.push({ label, points });
  }
  if (result.reduce((n, p) => n + toUnits(p.points), 0) === toUnits(criterion.maxScore)) return result;
}

export const pointChecksSchema = z
  .array(
    z.strictObject({
      label: z.string().trim().min(1).max(60),
      met: z.boolean(),
      quote: z.string().trim().max(500).optional(),
    }),
  )
  .min(2)
  .max(20);

export function scoreChecks(points: CriterionPoint[], raw: unknown, lines: string[], path: string) {
  const checks = pointChecksSchema.parse(raw);
  const byLabel = new Map(checks.map((c) => [c.label, c]));
  if (
    checks.length !== points.length ||
    byLabel.size !== checks.length ||
    points.some((p) => !byLabel.has(p.label))
  ) {
    throw Error("pointChecks must cover each frozen label exactly once");
  }
  const pointChecks = points.map((p) => byLabel.get(p.label)!);
  let units = 0;
  let insufficient = false;
  const awardedQuotes = new Set<string>();
  const evidence = [];
  const parts = [];
  for (const { label, points: weight } of points) {
    const { met, quote } = byLabel.get(label)!;
    parts.push(label + (met ? " +" + weight : " 未得分"));
    if (met) units += toUnits(weight);
    if (quote) {
      const index = lines.findIndex((line) => line.includes(quote));
      if (index < 0) throw Error("Point quote must be a verbatim single-line excerpt from the locked submission");
      if (met && awardedQuotes.has(quote)) insufficient = true;
      if (met) awardedQuotes.add(quote);
      evidence.push({ kind: "text", path, heading: label, startLine: index + 1, endLine: index + 1, quote });
    } else if (met) insufficient = true;
  }
  const score = fromUnits(units);
  const reason = parts.join("，") + "。合计" + score + "分。";
  return { pointChecks, score, reason, evidence, insufficient: insufficient || !evidence.length };
}

// Recognize explicit claims about the item, not the score of an individual subpart.
export function contradictsAmount(
  text: string,
  value: number,
  kind: "score" | "deduction" | "bonus",
  maximum?: number,
) {
  const pattern =
    kind === "score"
      ? /(?:合计|总计|共计|共得|计|(?<!各)得(?:分)?|给(?:予)?|评为|实得)(?:为|是|了|满)?\s*[:：]?\s*([零一二三四五六七八九十]|\d+(?:\.\d+)?)\s*(?:分|\/\s*\d+)/gu
      : kind === "deduction"
        ? /(?:扣除?|扣分|减分?)(?:为|是|了|满)?\s*[:：]?\s*([零一二三四五六七八九十]|\d+(?:\.\d+)?)\s*分/gu
        : /(?:加分?|奖励)(?:为|是|了)?\s*[:：]?\s*([零一二三四五六七八九十]|\d+(?:\.\d+)?)\s*分/gu;
  const claims = [...text.matchAll(pattern)];
  const totals = claims.filter((m) => /^(?:合计|总计|共计|共得|实得)/u.test(m[0]));
  if (kind === "deduction" && value > 0 && /(?:不扣分|无需扣分|未触发扣分)/u.test(text)) return true;
  if (kind === "bonus" && value > 0 && /(?:不加分|未触发加分)/u.test(text)) return true;
  if (kind === "score" && value > 0 && /(?:本项不得分|本项未得分)/u.test(text)) return true;
  if (
    kind === "score" &&
    maximum !== undefined &&
    value !== maximum &&
    /(?:^|[，。；,\s]|本项)(?:(?:应|可)?(?:得|给|给予|评为))?满分(?:$|[，。；！,\s])/u.test(text)
  )
    return true;
  const arithmetic =
    /([一二三四五六七八九十]|\d+)\s*(?:个)?(?:要点|项|点)各(?:得|计)?\s*([一二三四五六七八九十]|\d+(?:\.\d+)?)\s*分/u.exec(
      text,
    );
  if (arithmetic && toUnits(numberOf(arithmetic[1]!) * numberOf(arithmetic[2]!)) !== toUnits(value)) return true;
  return (totals.length ? totals : claims).some((m) => toUnits(numberOf(m[1]!)) !== toUnits(value));
}
