import { z } from "zod";
import type { GradingDraft, LockedSubmission, ReviewReason } from "./grading.js";
import type { NormalizedAdjustmentRule } from "./rubric-engine.js";

type Decision = Extract<GradingDraft, { mode: "deductive" }>["deductions"][number];

// A fixed penalty needs a semantic judgment, not a model-calculated amount.
// Expand at the input boundary so that stored drafts, exports and teacher edits use the usual schema.
export function expandFixedDeductions(
  raw: unknown,
  rules: NormalizedAdjustmentRule[],
  submission: LockedSubmission,
) {
  if (!rules.length || !rules.every((r) => r.policy === "fixed")) return raw;
  const input = z
    .looseObject({
      deductions: z
        .array(
          z.looseObject({
            ruleId: z.string().trim(),
            triggered: z.boolean(),
            quote: z.string().trim().max(500).optional(),
          }),
        )
        .max(80),
    })
    .parse(raw);
  const byId = new Map(rules.map((r) => [r.id, r]));
  return {
    ...input,
    deductions: input.deductions.map((d) => {
      const rule = byId.get(d.ruleId);
      if (!rule || rule.policy !== "fixed") return d;
      const evidence = d.evidence === undefined ? [] : z.array(z.unknown()).max(20).parse(d.evidence);
      if (d.quote) {
        const index = submission.lines.findIndex((line) => line.includes(d.quote!));
        if (index < 0) throw Error("Deduction quote must occur in a single locked submission line");
        evidence.push({
          kind: "text",
          path: submission.path,
          heading: rule.name,
          startLine: index + 1,
          endLine: index + 1,
          quote: d.quote,
        });
      }
      return {
        ...d,
        deduction: d.deduction === undefined ? (d.triggered ? rule.amount : 0) : d.deduction,
        evidence,
        ...(d.triggered && d.evidence === undefined && !evidence.length ? { evidenceInsufficient: true } : {}),
      };
    }),
  };
}

const qualitative =
  /质量(?:一般|较差|不高|偏低)|不完整|不全面|有缺漏|存在问题|不够(?:深入|充分|清晰|突出)|浅显|薄弱|欠佳|不清晰|不合理|较差|不充分|深度不足|逻辑混乱|表述模糊|不规范|不严谨/u;

// Only infer alternatives for ungrouped, recognizably named rules. Teacher-defined
// highest-only and sum groups always follow the frozen scoring engine.
function classify(name: string) {
  const text = name.replace(/\s/g, "");
  const whole = /^(?:缺少|缺失|未提供|没有)(.+)$|^(.+?)(?:完全缺失|整体缺失|缺失)$/u.exec(text);
  if (whole) return { subject: whole[1] ?? whole[2]!, kind: "whole" as const };
  const detail = /^(.+?)(?:缺少|缺失|未提供|没有)(.+)$/u.exec(text);
  if (detail) return { subject: detail[1]!, kind: "detail" as const };
  const partial = /^(.+?)(?:内容)?(?:不完整|不全面|有缺漏)$/u.exec(text);
  if (partial) return { subject: partial[1]!, kind: "partial" as const };
  const weak = /^(.+?)(?:内容)?(?:质量一般|质量较差|质量不高|浅显|不够深入|深度不足|质量欠佳)$/u.exec(text);
  if (weak) return { subject: weak[1]!, kind: "weak" as const };
  return undefined;
}

export function deductionFamilies(rules: NormalizedAdjustmentRule[]) {
  const groups = new Map<string, Array<{ id: string; kind: "whole" | "detail" | "partial" | "weak" }>>();
  for (const rule of rules) {
    if (rule.overlapGroup) continue;
    const part = classify(rule.name);
    if (!part) continue;
    const subject = part.subject.replace(/的/gu, "");
    if (subject.length < 2) continue;
    const members = groups.get(subject) ?? [];
    members.push({ id: rule.id, kind: part.kind });
    groups.set(subject, members);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

export function reviewDeductions(
  rules: NormalizedAdjustmentRule[],
  decisions: Decision[],
  agent: boolean,
  reasons: Set<ReviewReason>,
): Decision[] {
  const byId = new Map(decisions.map((d) => [d.ruleId, d]));
  const names = new Map(rules.map((r) => [r.id, r.name]));
  const suppressed = new Map<string, string>();
  for (const family of deductionFamilies(rules)) {
    const active = family.filter((m) => byId.get(m.id)?.triggered);
    if (active.length < 2) continue;
    const whole = active.find((m) => m.kind === "whole");
    const detail = active.find((m) => m.kind === "detail");
    const partial = active.find((m) => m.kind === "partial");
    const primary = whole ?? detail ?? partial;
    if (!primary) {
      reasons.add("DEDUCTION_OVERLAP");
      continue;
    }
    for (const m of active) {
      if (m.kind === primary.kind) continue;
      suppressed.set(m.id, names.get(primary.id)!);
      reasons.add("DEDUCTION_OVERLAP");
    }
  }
  const seen = new Set<string>();
  for (const rule of rules) {
    const decision = byId.get(rule.id);
    if (!decision?.triggered) continue;
    if (qualitative.test(rule.name + " " + rule.condition)) reasons.add("QUALITATIVE_DEDUCTION");
    if (rule.overlapGroup) continue;
    // An identical observation on unrelated items is a reason to inspect, not to silently drop a loss.
    const keys = new Set(
      decision.evidence.map((e) =>
        e.kind === "text"
          ? JSON.stringify([e.startLine, e.endLine, e.quote])
          : e.kind === "analysis"
            ? e.observation
            : undefined,
      ),
    );
    for (const key of keys) {
      if (!key) continue;
      if (seen.has(key)) reasons.add("DEDUCTION_OVERLAP");
      seen.add(key);
    }
  }
  if (!agent || !suppressed.size) return decisions;
  return decisions.map((d) => {
    const primary = suppressed.get(d.ruleId);
    if (!primary) return d;
    const { occurrences: _occurrences, ...rest } = d;
    const prefix = "与「" + primary + "」可能重叠，暂不重复扣分。原判断（" + d.deduction + " 分）";
    return { ...rest, triggered: false, deduction: 0, reason: prefix + d.reason.slice(0, 4000 - prefix.length) };
  });
}
