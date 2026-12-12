import {
  inferCriterionStep,
  normalizeRubric,
  toUnits,
  validateStepAligned,
  type AnyRubricLike,
  type NormalizedScoreCap,
  type ScoreStep,
} from "../../../../src/schemas/rubric-engine.js";
import { rubricLevelLabel } from "../../pages/rubric-page-model.js";

export type RubricMode = "additive" | "deductive" | "hybrid";
export type ScoringType = "levels" | "scored";
export type RulePolicy = "fixed" | "per-occurrence" | "range";

export interface DiscreteLevel {
  id: string;
  label?: string;
  score: number;
  condition: string;
}

export interface ScoredLevel {
  id: string;
  label?: string;
  minScore: number;
  maxScore: number;
  condition: string;
}

export type RubricCriterionV2 =
  | {
      id: string;
      name: string;
      description: string;
      maxScore: number;
      scoringType: "levels";
      evidenceRequired: boolean;
      levels: DiscreteLevel[];
    }
  | {
      id: string;
      name: string;
      description: string;
      maxScore: number;
      scoringType: "scored";
      step: ScoreStep;
      evidenceRequired: boolean;
      levels?: ScoredLevel[];
    };

export type AdjustmentRuleV2 =
  | {
      id: string;
      name: string;
      condition: string;
      policy: "fixed";
      amount: number;
      evidenceRequired: boolean;
      overlapGroup?: string;
    }
  | {
      id: string;
      name: string;
      condition: string;
      policy: "per-occurrence";
      unitAmount: number;
      maxAmount: number;
      evidenceRequired: boolean;
      overlapGroup?: string;
    }
  | {
      id: string;
      name: string;
      condition: string;
      policy: "range";
      minAmount?: number;
      maxAmount: number;
      step: ScoreStep;
      evidenceRequired: boolean;
      overlapGroup?: string;
    };

export interface OverlapGroup {
  id: string;
  aggregation: "highest-only" | "sum";
}

export type RubricV2Value =
  | {
      schemaVersion: "2.0";
      mode: "additive";
      totalScore: number;
      criteria: RubricCriterionV2[];
      scoreCaps?: NormalizedScoreCap[];
    }
  | {
      schemaVersion: "2.0";
      mode: "deductive";
      totalScore: number;
      rules: AdjustmentRuleV2[];
      scoreCaps?: NormalizedScoreCap[];
      overlapGroups: OverlapGroup[];
    }
  | {
      schemaVersion: "2.0";
      mode: "hybrid";
      totalScore: number;
      criteria: RubricCriterionV2[];
      bonusRules: AdjustmentRuleV2[];
      deductionRules: AdjustmentRuleV2[];
      scoreCaps?: NormalizedScoreCap[];
      overlapGroups: OverlapGroup[];
    };

export type RubricValue = AnyRubricLike;

export interface RubricEditFocusTarget {
  key: string;
  nonce: number;
}

export const modeLabel: Record<RubricMode, string> = { additive: "加分制", deductive: "减分制", hybrid: "混合制" };
export const scoringTypeLabel: Record<ScoringType, string> = { levels: "按档定分", scored: "区间打分" };
export const STEP_OPTIONS: ScoreStep[] = [1, 0.5, 0.1, 0.01];

export function toEditableV2(rubric: AnyRubricLike): RubricV2Value {
  if (rubric.schemaVersion === "2.0") return rubric as RubricV2Value;
  const normalized = normalizeRubric(rubric);
  const criteria: RubricCriterionV2[] = normalized.criteria.map((criterion) => {
    if (criterion.binaryOnly) {
      return {
        id: criterion.id,
        name: criterion.name,
        description: criterion.description,
        maxScore: criterion.maxScore,
        scoringType: "levels",
        evidenceRequired: criterion.evidenceRequired,
        levels: [
          { id: `${criterion.id}_full`, label: "达标", score: criterion.maxScore, condition: "完整达到本项目全部要求" },
          { id: `${criterion.id}_zero`, label: "未达标", score: 0, condition: "未满足本项目要求" },
        ],
      };
    }
    if (criterion.scoringType === "levels") {
      return {
        id: criterion.id,
        name: criterion.name,
        description: criterion.description,
        maxScore: criterion.maxScore,
        scoringType: "levels",
        evidenceRequired: criterion.evidenceRequired,
        levels: criterion.levels.map((level) => ({
          id: level.id,
          ...(level.label ? { label: level.label } : {}),
          score: level.minScore,
          condition: level.condition,
        })),
      };
    }
    const step = inferCriterionStep(criterion.maxScore, criterion.levels);
    return {
      id: criterion.id,
      name: criterion.name,
      description: criterion.description,
      maxScore: criterion.maxScore,
      scoringType: "scored",
      step,
      evidenceRequired: criterion.evidenceRequired,
      ...(criterion.levels.length > 0 ? { levels: criterion.levels } : {}),
    };
  });
  const mapRule = (rule: ReturnType<typeof normalizeRubric>["deductionRules"][number]): AdjustmentRuleV2 => {
    const base = {
      id: rule.id,
      name: rule.name,
      condition: rule.condition,
      evidenceRequired: rule.evidenceRequired,
      ...(rule.overlapGroup ? { overlapGroup: rule.overlapGroup } : {}),
    };
    if (rule.policy === "fixed") return { ...base, policy: "fixed", amount: rule.amount };
    if (rule.policy === "per-occurrence") return { ...base, policy: "per-occurrence", unitAmount: rule.unitAmount, maxAmount: rule.maxAmount };
    return { ...base, policy: "range", minAmount: rule.minAmount, maxAmount: rule.maxAmount, step: rule.step };
  };
  const caps = normalized.scoreCaps.length > 0 ? { scoreCaps: normalized.scoreCaps } : {};
  if (normalized.mode === "additive") {
    return { schemaVersion: "2.0", mode: "additive", totalScore: normalized.totalScore, criteria, ...caps };
  }
  if (normalized.mode === "deductive") {
    return {
      schemaVersion: "2.0",
      mode: "deductive",
      totalScore: normalized.totalScore,
      rules: normalized.deductionRules.map(mapRule),
      overlapGroups: normalized.overlapGroups,
      ...caps,
    };
  }
  return {
    schemaVersion: "2.0",
    mode: "hybrid",
    totalScore: normalized.totalScore,
    criteria,
    bonusRules: normalized.bonusRules.map(mapRule),
    deductionRules: normalized.deductionRules.map(mapRule),
    overlapGroups: normalized.overlapGroups,
    ...caps,
  };
}

export function switchCriterionScoringType(criterion: RubricCriterionV2, nextType: ScoringType): RubricCriterionV2 {
  if (criterion.scoringType === nextType) return criterion;
  if (criterion.scoringType === "scored") {
    const existing = (criterion.levels ?? []).map((level) => ({
      id: level.id,
      ...(level.label ? { label: level.label } : {}),
      score: level.maxScore,
      condition: level.condition,
    }));
    return {
      id: criterion.id,
      name: criterion.name,
      description: criterion.description,
      maxScore: criterion.maxScore,
      scoringType: "levels",
      evidenceRequired: criterion.evidenceRequired,
      levels: existing.length > 0 ? existing : buildBinaryLevelsTemplate(criterion.id, criterion.maxScore),
    };
  }
  const step: ScoreStep = validateStepAligned(criterion.maxScore, 0.5) ? 0.5 : 0.01;
  return {
    id: criterion.id,
    name: criterion.name,
    description: criterion.description,
    maxScore: criterion.maxScore,
    scoringType: "scored",
    step,
    evidenceRequired: criterion.evidenceRequired,
    levels: buildFiveTierScoredTemplate(criterion.id, criterion.maxScore, step),
  };
}

export function switchRulePolicy(rule: AdjustmentRuleV2, nextPolicy: RulePolicy): AdjustmentRuleV2 {
  if (rule.policy === nextPolicy) return rule;
  const base = {
    id: rule.id,
    name: rule.name,
    condition: rule.condition,
    evidenceRequired: rule.evidenceRequired,
    ...(rule.overlapGroup ? { overlapGroup: rule.overlapGroup } : {}),
  };
  const currentMax = rule.policy === "fixed" ? rule.amount : rule.maxAmount;
  const currentUnit = rule.policy === "fixed" ? rule.amount : rule.policy === "per-occurrence" ? rule.unitAmount : Math.min(1, rule.maxAmount);
  if (nextPolicy === "fixed") return { ...base, policy: "fixed", amount: currentUnit };
  if (nextPolicy === "per-occurrence") return { ...base, policy: "per-occurrence", unitAmount: currentUnit, maxAmount: Math.max(currentUnit, currentMax) };
  const step: ScoreStep = validateStepAligned(currentMax, 0.5) ? 0.5 : 0.01;
  return { ...base, policy: "range", maxAmount: currentMax, step };
}

export function buildBinaryLevelsTemplate(criterionId: string, maxScore: number): DiscreteLevel[] {
  const prefix = criterionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 20) || "item";
  return [
    { id: `${prefix}_full`, label: "达标", score: maxScore, condition: "完整满足本项目全部要求" },
    { id: `${prefix}_zero`, label: "未达标", score: 0, condition: "未满足本项目要求" },
  ];
}

export function applyFiveTierTemplate(criterion: RubricCriterionV2): RubricCriterionV2 {
  if (criterion.scoringType === "levels") {
    const prefix = criterion.id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 20) || "item";
    const maxUnits = Math.max(100, toUnits(criterion.maxScore));
    const specs = [
      { suffix: "excellent", label: "优秀", ratio: 1, condition: "全面满足全部要求，表现突出" },
      { suffix: "good", label: "良好", ratio: 0.8, condition: "满足主要要求，质量较好" },
      { suffix: "medium", label: "中等", ratio: 0.6, condition: "基本符合要求，部分细节待完善" },
      { suffix: "pass", label: "合格", ratio: 0.4, condition: "勉强达到基本要求" },
      { suffix: "fail", label: "不合格", ratio: 0, condition: "未达基本要求或严重缺失" },
    ];
    return {
      ...criterion,
      levels: specs.map((spec) => ({
        id: `${prefix}_${spec.suffix}`,
        label: spec.label,
        score: Number((Math.round(maxUnits * spec.ratio) / 100).toFixed(2)),
        condition: spec.condition,
      })),
    };
  }
  return {
    ...criterion,
    levels: buildFiveTierScoredTemplate(criterion.id, criterion.maxScore, criterion.step),
  };
}

function buildFiveTierScoredTemplate(criterionId: string, maxScore: number, step: ScoreStep): ScoredLevel[] {
  const prefix = criterionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 20) || "item";
  const stepUnits = toUnits(step);
  const maxUnits = Math.max(stepUnits, toUnits(maxScore));
  const snap = (rawUnits: number) => Math.max(0, Math.min(maxUnits, Math.round(rawUnits / stepUnits) * stepUnits));
  const cuts = [0.2, 0.4, 0.6, 0.8].map((r) => snap(maxUnits * r));
  const specs = [
    { suffix: "excellent", label: "优秀", minU: Math.min(maxUnits, cuts[3]! + stepUnits), maxU: maxUnits, condition: "表现优秀，逻辑清晰完整，重点突出" },
    { suffix: "good", label: "良好", minU: Math.min(maxUnits, cuts[2]! + stepUnits), maxU: cuts[3]!, condition: "表现良好，覆盖主要要求，表述较清晰" },
    { suffix: "medium", label: "中等", minU: Math.min(maxUnits, cuts[1]! + stepUnits), maxU: cuts[2]!, condition: "达到中等水平，核心内容基本合理" },
    { suffix: "pass", label: "合格", minU: Math.min(maxUnits, cuts[0]! + stepUnits), maxU: cuts[1]!, condition: "勉强及格，内容较单薄或存在明显疏漏" },
    { suffix: "fail", label: "不合格", minU: 0, maxU: cuts[0]!, condition: "不合格，内容严重缺失或偏离要求" },
  ];
  return specs
    .filter((spec) => spec.minU <= spec.maxU)
    .map((spec) => ({
      id: `${prefix}_${spec.suffix}`,
      label: spec.label,
      minScore: Number((spec.minU / 100).toFixed(2)),
      maxScore: Number((spec.maxU / 100).toFixed(2)),
      condition: spec.condition,
    }));
}

export function addLevelToCriterion(criterion: RubricCriterionV2): RubricCriterionV2 {
  const count = criterion.levels?.length ?? 0;
  if (criterion.scoringType === "levels") {
    return {
      ...criterion,
      levels: [
        ...criterion.levels,
        { id: `level_${count + 1}`, score: 0, condition: "请填写该档位的可观察条件。" },
      ],
    };
  }
  return {
    ...criterion,
    levels: [
      ...(criterion.levels ?? []),
      { id: `level_${count + 1}`, minScore: 0, maxScore: criterion.maxScore, condition: "请填写该分数段的可观察条件。" },
    ],
  };
}

export function updateScoredLevelBound(
  levels: ScoredLevel[],
  levelIndex: number,
  field: "minScore" | "maxScore",
  nextValue: number,
  step: ScoreStep,
  maxScore: number,
): ScoredLevel[] {
  const stepUnits = toUnits(step);
  const maxUnits = toUnits(maxScore);
  const next = levels.map((item, idx) => (idx === levelIndex ? { ...item, [field]: nextValue } : { ...item }));
  // Auto-cascade adjacent bound by +step when levels are in ascending or descending order
  if (field === "maxScore" && Number.isFinite(nextValue)) {
    const nextMinUnits = Math.min(maxUnits, toUnits(nextValue) + stepUnits);
    const prevItem = next[levelIndex - 1];
    const nextItem = next[levelIndex + 1];
    if (nextItem && toUnits(nextItem.maxScore) > toUnits(nextValue)) {
      next[levelIndex + 1] = { ...nextItem, minScore: Number((nextMinUnits / 100).toFixed(2)) };
    } else if (prevItem && toUnits(prevItem.maxScore) > toUnits(nextValue)) {
      next[levelIndex - 1] = { ...prevItem, minScore: Number((nextMinUnits / 100).toFixed(2)) };
    }
  }
  return next;
}

export function checkCriterionInlineIssue(criterion: RubricCriterionV2): string | undefined {
  if (criterion.scoringType === "levels") {
    if (criterion.levels.length === 0) return "按档定分至少需要 1 个档位（可点击“仅 0 / 满分”或“套用 5 档模板”）。";
    const seenIds = new Set<string>();
    const seenScores = new Set<number>();
    for (const level of criterion.levels) {
      if (seenIds.has(level.id)) return `档位标识“${level.id}”重复。`;
      seenIds.add(level.id);
      if (level.score > criterion.maxScore) return `档位“${level.label ?? rubricLevelLabel(level.id)}”的分值超出上限 ${criterion.maxScore}。`;
      const units = toUnits(level.score);
      if (seenScores.has(units)) return `存在相同分值（${level.score} 分）的重复档位。`;
      seenScores.add(units);
    }
    return undefined;
  }

  if (!validateStepAligned(criterion.maxScore, criterion.step)) {
    return `最高分 ${criterion.maxScore} 与步长 ${criterion.step} 不对齐。`;
  }
  const levels = criterion.levels ?? [];
  if (levels.length === 0) return undefined;
  const seenIds = new Set<string>();
  for (const level of levels) {
    if (seenIds.has(level.id)) return `档位标识“${level.id}”重复。`;
    seenIds.add(level.id);
    if (level.minScore > level.maxScore || level.maxScore > criterion.maxScore) {
      return `分档“${level.label ?? rubricLevelLabel(level.id)}”区间 [${level.minScore}, ${level.maxScore}] 超出上限 ${criterion.maxScore}。`;
    }
    if (!validateStepAligned(level.minScore, criterion.step) || !validateStepAligned(level.maxScore, criterion.step)) {
      return `分档“${level.label ?? rubricLevelLabel(level.id)}”边界与步长 ${criterion.step} 不对齐。`;
    }
  }
  const sorted = [...levels].sort((a, b) => a.minScore - b.minScore);
  for (let i = 1; i < sorted.length; i += 1) {
    if (toUnits(sorted[i - 1]!.maxScore) >= toUnits(sorted[i]!.minScore)) {
      return `参考分档存在重叠（${sorted[i - 1]!.maxScore} 与 ${sorted[i]!.minScore}）。`;
    }
  }
  return undefined;
}

export function withOverlapGroup<T extends { overlapGroup?: string }>(rule: T, overlapGroup: string): T {
  const trimmed = overlapGroup.trim();
  if (trimmed) return { ...rule, overlapGroup: trimmed };
  const copy = { ...rule };
  delete copy.overlapGroup;
  return copy;
}
