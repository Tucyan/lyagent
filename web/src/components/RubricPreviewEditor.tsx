import { useEffect, useMemo, useRef, useState } from "react";
import { type NormalizedScoreCap, type ScoreStep } from "../../../src/schemas/rubric-engine.js";
import { rubricLevelLabel, rubricLevelTone } from "../pages/rubric-page-model.js";
import { useToast } from "./ToastProvider.js";
import {
  type RubricValue,
  type RubricV2Value,
  type RubricEditFocusTarget,
  toEditableV2,
  type RubricCriterionV2,
  modeLabel,
  checkCriterionInlineIssue,
  scoringTypeLabel,
  switchCriterionScoringType,
  type ScoringType,
  STEP_OPTIONS,
  buildBinaryLevelsTemplate,
  applyFiveTierTemplate,
  addLevelToCriterion,
  updateScoredLevelBound,
  type AdjustmentRuleV2,
  switchRulePolicy,
  type RulePolicy,
  withOverlapGroup,
  type OverlapGroup,
} from "./rubric/editor-model.js";
export {
  type RubricMode,
  type ScoringType,
  type RulePolicy,
  type DiscreteLevel,
  type ScoredLevel,
  type RubricCriterionV2,
  type AdjustmentRuleV2,
  type OverlapGroup,
  type RubricV2Value,
  type RubricValue,
  type RubricEditFocusTarget,
  toEditableV2,
} from "./rubric/editor-model.js";
export { type RubricDocumentHandle, RubricDocument } from "./rubric/RubricDocument.js";

export function RubricEditor({
  rubric,
  onChange,
  focusTarget,
}: {
  rubric: RubricValue;
  onChange: (rubric: RubricV2Value) => void;
  focusTarget?: RubricEditFocusTarget;
}) {
  const editable = useMemo(() => toEditableV2(rubric), [rubric]);
  const editorRootRef = useRef<HTMLDivElement>(null);
  const toast = useToast();
  const [focusedKey, setFocusedKey] = useState<string>();

  useEffect(() => {
    if (!focusTarget) return;
    setFocusedKey(focusTarget.key);
    const timer = window.setTimeout(() => {
      const targetEl = editorRootRef.current?.querySelector<HTMLElement>(`[data-anchor-key="${CSS.escape(focusTarget.key)}"]`);
      targetEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 30);
    const clearTimer = window.setTimeout(() => setFocusedKey(undefined), 1800);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(clearTimer);
    };
  }, [focusTarget]);

  const updateCriteria = (criteria: RubricCriterionV2[]) => onChange({ ...editable, criteria } as RubricV2Value);
  const updateScoreCaps = (scoreCaps: NormalizedScoreCap[]) => {
    if (scoreCaps.length === 0) {
      const { scoreCaps: _removed, ...rest } = editable;
      onChange(rest as RubricV2Value);
    } else {
      onChange({ ...editable, scoreCaps } as RubricV2Value);
    }
  };
  const removeWithUndo = (label: string, nextRubric: RubricV2Value) => {
    const snapshot = structuredClone(editable);
    onChange(nextRubric);
    toast.info(`已删除“${label}”`, {
      action: { label: "撤销", onClick: () => onChange(snapshot) },
      durationMs: 6000,
    });
  };
  const criteriaTotal = editable.mode === "additive" || editable.mode === "hybrid"
    ? Number(editable.criteria.reduce((sum, item) => sum + (Number.isFinite(item.maxScore) ? item.maxScore : 0), 0).toFixed(2))
    : undefined;
  const totalDiff = criteriaTotal !== undefined ? Number((criteriaTotal - editable.totalScore).toFixed(2)) : 0;

  return <div className="rubric-structured-editor" ref={editorRootRef}>
    <div className="rubric-editor-summary">
      <label>评分制度<input value={modeLabel[editable.mode]} readOnly /></label>
      <label>总分<input value={editable.totalScore} readOnly /></label>
    </div>
    {criteriaTotal !== undefined && <div className={`rubric-total-check ${totalDiff === 0 ? "matched" : "mismatched"}`} role="status">
      <span>当前各评分项最高分合计 <strong>{criteriaTotal}</strong> / {editable.totalScore} 分</span>
      {totalDiff !== 0 && <small>{totalDiff > 0 ? `超出总分 ${totalDiff} 分，请调低分值` : `还差 ${Math.abs(totalDiff)} 分，请补足分值`}</small>}
    </div>}
    {(editable.mode === "additive" || editable.mode === "hybrid") && (
      <CriteriaEditor
        criteria={editable.criteria}
        focusTarget={focusTarget}
        focusedKey={focusedKey}
        onChange={updateCriteria}
        onRemove={(index) => removeWithUndo(editable.criteria[index]?.name || `项目 ${index + 1}`, { ...editable, criteria: editable.criteria.filter((_, itemIndex) => itemIndex !== index) } as RubricV2Value)}
        onRemoveLevel={(criterionIndex, levelIndex) => {
          const targetCriterion = editable.criteria[criterionIndex];
          const targetLevel = targetCriterion?.levels?.[levelIndex];
          const nextCriteria = editable.criteria.map((criterion, idx) => {
            if (idx !== criterionIndex) return criterion;
            if (criterion.scoringType === "levels") {
              return { ...criterion, levels: criterion.levels.filter((_, lIdx) => lIdx !== levelIndex) };
            }
            const nextLevels = (criterion.levels ?? []).filter((_, lIdx) => lIdx !== levelIndex);
            return { ...criterion, ...(nextLevels.length > 0 ? { levels: nextLevels } : {}) };
          });
          removeWithUndo(targetLevel?.label || targetLevel?.id || `等级 ${levelIndex + 1}`, { ...editable, criteria: nextCriteria } as RubricV2Value);
        }}
      />
    )}
    {editable.mode === "deductive" && <AdjustmentRulesEditor
      kind="deduction"
      title="扣分规则"
      rules={editable.rules}
      focusTarget={focusTarget}
      focusedKey={focusedKey}
      onChange={(rules) => onChange({ ...editable, rules })}
      onRemove={(index) => removeWithUndo(editable.rules[index]?.name || `规则 ${index + 1}`, { ...editable, rules: editable.rules.filter((_, itemIndex) => itemIndex !== index) })}
    />}
    {editable.mode === "hybrid" && <>
      <AdjustmentRulesEditor
        kind="bonus"
        title="加分规则"
        rules={editable.bonusRules}
        focusTarget={focusTarget}
        focusedKey={focusedKey}
        onChange={(bonusRules) => onChange({ ...editable, bonusRules })}
        onRemove={(index) => removeWithUndo(editable.bonusRules[index]?.name || `加分规则 ${index + 1}`, { ...editable, bonusRules: editable.bonusRules.filter((_, itemIndex) => itemIndex !== index) })}
      />
      <AdjustmentRulesEditor
        kind="deduction"
        title="扣分规则"
        rules={editable.deductionRules}
        focusTarget={focusTarget}
        focusedKey={focusedKey}
        onChange={(deductionRules) => onChange({ ...editable, deductionRules })}
        onRemove={(index) => removeWithUndo(editable.deductionRules[index]?.name || `扣分规则 ${index + 1}`, { ...editable, deductionRules: editable.deductionRules.filter((_, itemIndex) => itemIndex !== index) })}
      />
    </>}
    <ScoreCapsEditor
      caps={editable.scoreCaps ?? []}
      totalScore={editable.totalScore}
      focusTarget={focusTarget}
      focusedKey={focusedKey}
      onChange={updateScoreCaps}
      onRemove={(index) => {
        const list = editable.scoreCaps ?? [];
        const nextCaps = list.filter((_, itemIndex) => itemIndex !== index);
        const nextRubric = nextCaps.length > 0 ? { ...editable, scoreCaps: nextCaps } : (() => { const { scoreCaps: _s, ...rest } = editable; return rest; })();
        removeWithUndo(list[index]?.name || `封顶规则 ${index + 1}`, nextRubric as RubricV2Value);
      }}
    />
    {editable.mode !== "additive" && <OverlapGroupsEditor
      groups={editable.overlapGroups}
      focusedKey={focusedKey}
      onChange={(overlapGroups) => onChange({ ...editable, overlapGroups } as RubricV2Value)}
      onRemove={(index) => removeWithUndo(editable.overlapGroups[index]?.id || `重叠组 ${index + 1}`, { ...editable, overlapGroups: editable.overlapGroups.filter((_, itemIndex) => itemIndex !== index) } as RubricV2Value)}
    />}
  </div>;
}

function CriteriaEditor({
  criteria,
  focusTarget,
  focusedKey,
  onChange,
  onRemove,
  onRemoveLevel,
}: {
  criteria: RubricCriterionV2[];
  focusTarget?: RubricEditFocusTarget | undefined;
  focusedKey?: string | undefined;
  onChange: (criteria: RubricCriterionV2[]) => void;
  onRemove(index: number): void;
  onRemoveLevel(criterionIndex: number, levelIndex: number): void;
}) {
  const [collapsedMap, setCollapsedMap] = useState<Record<number, boolean>>(() => {
    const initial: Record<number, boolean> = {};
    if (criteria.length > 2) {
      for (let i = 1; i < criteria.length; i += 1) initial[i] = true;
    }
    return initial;
  });

  useEffect(() => {
    if (!focusTarget?.key.startsWith("criterion:")) return;
    const idx = Number.parseInt(focusTarget.key.slice("criterion:".length), 10);
    if (Number.isInteger(idx) && idx >= 0 && idx < criteria.length) {
      setCollapsedMap((prev) => ({ ...prev, [idx]: false }));
    }
  }, [focusTarget, criteria.length]);

  const allCollapsed = useMemo(
    () => criteria.length > 0 && criteria.every((_, idx) => Boolean(collapsedMap[idx])),
    [criteria, collapsedMap],
  );

  const update = (index: number, value: RubricCriterionV2) =>
    onChange(criteria.map((criterion, itemIndex) => (itemIndex === index ? value : criterion)));

  const moveCriterion = (from: number, to: number) => {
    if (to < 0 || to >= criteria.length) return;
    const next = [...criteria];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item!);
    onChange(next);
    setCollapsedMap({});
  };

  const toggleAll = () => {
    const nextState = !allCollapsed;
    const nextMap: Record<number, boolean> = {};
    for (let i = 0; i < criteria.length; i += 1) nextMap[i] = nextState;
    setCollapsedMap(nextMap);
  };

  const addCriterion = () => {
    const nextIndex = criteria.length;
    onChange([
      ...criteria,
      {
        id: `criterion_${nextIndex + 1}`,
        name: "新评分项目",
        description: "评价核心要点与表达质量。",
        maxScore: 10,
        scoringType: "scored",
        step: 0.5,
        evidenceRequired: true,
      },
    ]);
    setCollapsedMap((prev) => ({ ...prev, [nextIndex]: false }));
  };

  return <section className="rubric-editor-section">
    <div className="rubric-editor-section-heading">
      <h4>评分项目 ({criteria.length})</h4>
      <div className="rubric-section-actions">
        {criteria.length > 1 && (
          <button type="button" className="rubric-ghost-btn" onClick={toggleAll}>
            {allCollapsed ? "全部展开" : "全部收起"}
          </button>
        )}
        <button type="button" onClick={addCriterion}>＋ 添加项目</button>
      </div>
    </div>

    {criteria.map((criterion, index) => {
      const isCollapsed = Boolean(collapsedMap[index]);
      const levelCount = criterion.levels?.length ?? 0;
      const issueHint = checkCriterionInlineIssue(criterion);
      const anchorKey = `criterion:${index}`;
      return <article
        className={`rubric-editor-card ${isCollapsed ? "is-collapsed" : ""} ${focusedKey === anchorKey ? "is-jump-focused" : ""}`}
        data-anchor-key={anchorKey}
        key={`${criterion.id}-${index}`}
      >
        <div className="rubric-editor-card-heading">
          <button
            type="button"
            className="rubric-collapse-trigger"
            aria-expanded={!isCollapsed}
            onClick={() => setCollapsedMap((prev) => ({ ...prev, [index]: !isCollapsed }))}
          >
            <span className="rubric-collapse-caret" aria-hidden="true">{isCollapsed ? "▸" : "▾"}</span>
            <strong>{criterion.name || `项目 ${index + 1}`}</strong>
            <span className="rubric-card-meta-pill">
              {criterion.maxScore} 分 · {scoringTypeLabel[criterion.scoringType]}
              {criterion.scoringType === "scored" ? ` · 步长 ${criterion.step}` : ""}
              {levelCount > 0 ? ` · ${levelCount} 档` : ""}
            </span>
            {issueHint && <span className="rubric-inline-issue-pill" title={issueHint}>需调整</span>}
          </button>
          <div className="rubric-card-toolbar">
            <button type="button" className="rubric-mini-btn" disabled={index === 0} title="上移项目" onClick={() => moveCriterion(index, index - 1)}>↑</button>
            <button type="button" className="rubric-mini-btn" disabled={index === criteria.length - 1} title="下移项目" onClick={() => moveCriterion(index, index + 1)}>↓</button>
            <button type="button" className="rubric-mini-btn danger" onClick={() => onRemove(index)}>删除</button>
          </div>
        </div>

        {!isCollapsed && <div className="rubric-editor-card-body">
          <div className="rubric-editor-grid">
            <Field className="rubric-field-full" label="名称" value={criterion.name} onChange={(name) => update(index, { ...criterion, name })} />
            <NumberField label="最高分" value={criterion.maxScore} step={criterion.scoringType === "scored" ? String(criterion.step) : "0.01"} onChange={(maxScore) => update(index, { ...criterion, maxScore })} />
            <label>评分方式
              <select
                value={criterion.scoringType}
                onChange={(event) => update(index, switchCriterionScoringType(criterion, event.target.value as ScoringType))}
              >
                <option value="scored">区间打分</option>
                <option value="levels">按档定分</option>
              </select>
            </label>
            {criterion.scoringType === "scored" && (
              <label>分值步长
                <select
                  value={criterion.step}
                  onChange={(event) => update(index, { ...criterion, step: Number(event.target.value) as ScoreStep })}
                >
                  {STEP_OPTIONS.map((step) => (
                    <option key={step} value={step}>{step} 分</option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {levelCount > 0 ? (
            <details className="rubric-advanced-field">
              <summary>评分说明与技术标识（已分档，可选展开）</summary>
              <div className="rubric-advanced-stack">
                <label>总体评分说明<textarea rows={2} value={criterion.description} onChange={(event) => update(index, { ...criterion, description: event.target.value })} /></label>
                <Field label="技术标识（自动生成）" value={criterion.id} onChange={(id) => update(index, { ...criterion, id })} />
              </div>
            </details>
          ) : (
            <>
              <label>评分说明<textarea rows={2} value={criterion.description} onChange={(event) => update(index, { ...criterion, description: event.target.value })} /></label>
              <details className="rubric-advanced-field"><summary>高级设置（技术标识：{criterion.id}）</summary><Field label="技术标识（自动生成）" value={criterion.id} onChange={(id) => update(index, { ...criterion, id })} /></details>
            </>
          )}

          <label className="rubric-checkbox"><input type="checkbox" checked={criterion.evidenceRequired} onChange={(event) => update(index, { ...criterion, evidenceRequired: event.target.checked })} />评分时必须提供分析依据</label>

          {issueHint && <div className="rubric-inline-warning" role="status">{issueHint}</div>}

          <div className="rubric-levels">
            <div className="rubric-levels-toolbar">
              <strong>{criterion.scoringType === "levels" ? `固定评分档位 (${levelCount})` : `参考分档 (${levelCount})`}</strong>
              <div className="rubric-section-actions">
                {criterion.scoringType === "levels" && (
                  <button
                    type="button"
                    className="rubric-ghost-btn"
                    title="一键设为“0 分 / 满分”两档（全对才给分）"
                    onClick={() => update(index, { ...criterion, levels: buildBinaryLevelsTemplate(criterion.id, criterion.maxScore) })}
                  >
                    仅 0 / 满分
                  </button>
                )}
                <button
                  type="button"
                  className="rubric-ghost-btn"
                  title="一键生成优/良/中/合格/不合格 5 档模板"
                  onClick={() => update(index, applyFiveTierTemplate(criterion))}
                >
                  套用 5 档模板
                </button>
                <button
                  type="button"
                  onClick={() => update(index, addLevelToCriterion(criterion))}
                >
                  ＋ 添加档位
                </button>
              </div>
            </div>

            {criterion.scoringType === "levels"
              ? criterion.levels.map((level, levelIndex) => {
                  const tone = rubricLevelTone({ id: level.id, minScore: level.score, maxScore: level.score }, criterion.maxScore);
                  return <div className={`rubric-level-editor-card compact ${tone}`} key={levelIndex}>
                    <div className="rubric-level-compact-row">
                      <span className="rubric-level-badge">{level.label ?? rubricLevelLabel(level.id)}</span>
                      <div className="rubric-level-score-inline">
                        <span>分值</span>
                        <input
                          type="number"
                          min="0"
                          max={criterion.maxScore}
                          step="0.01"
                          aria-label="等级分值"
                          value={level.score}
                          onChange={(e) => {
                            const nextLevels = criterion.levels.map((item, lIdx) => lIdx === levelIndex ? { ...item, score: Number(e.target.value) } : item);
                            update(index, { ...criterion, levels: nextLevels });
                          }}
                        />
                        <span>分</span>
                      </div>
                      <button type="button" className="rubric-level-delete" onClick={() => onRemoveLevel(index, levelIndex)}>删除</button>
                    </div>
                    <textarea
                      className="rubric-level-condition-input"
                      rows={2}
                      aria-label="达成条件"
                      placeholder="请填写该档位的可观察达成条件…"
                      value={level.condition}
                      onChange={(event) => {
                        const nextLevels = criterion.levels.map((item, lIdx) => lIdx === levelIndex ? { ...item, condition: event.target.value } : item);
                        update(index, { ...criterion, levels: nextLevels });
                      }}
                    />
                    <details className="rubric-level-tech">
                      <summary>标识：{level.id}</summary>
                      <input
                        aria-label="等级标识"
                        value={level.id}
                        onChange={(event) => {
                          const nextLevels = criterion.levels.map((item, lIdx) => lIdx === levelIndex ? { ...item, id: event.target.value } : item);
                          update(index, { ...criterion, levels: nextLevels });
                        }}
                      />
                    </details>
                  </div>;
                })
              : (criterion.levels ?? []).map((level, levelIndex) => {
                  const tone = rubricLevelTone(level, criterion.maxScore);
                  return <div className={`rubric-level-editor-card compact ${tone}`} key={levelIndex}>
                    <div className="rubric-level-compact-row">
                      <span className="rubric-level-badge">{level.label ?? rubricLevelLabel(level.id)}</span>
                      <div className="rubric-level-score-inline">
                        <input
                          type="number"
                          min="0"
                          max={criterion.maxScore}
                          step={criterion.step}
                          aria-label="最低分"
                          value={level.minScore}
                          onChange={(e) => {
                            const nextLevels = updateScoredLevelBound(criterion.levels ?? [], levelIndex, "minScore", Number(e.target.value), criterion.step, criterion.maxScore);
                            update(index, { ...criterion, levels: nextLevels });
                          }}
                        />
                        <span>–</span>
                        <input
                          type="number"
                          min="0"
                          max={criterion.maxScore}
                          step={criterion.step}
                          aria-label="最高分"
                          value={level.maxScore}
                          onChange={(e) => {
                            const nextLevels = updateScoredLevelBound(criterion.levels ?? [], levelIndex, "maxScore", Number(e.target.value), criterion.step, criterion.maxScore);
                            update(index, { ...criterion, levels: nextLevels });
                          }}
                        />
                        <span>分</span>
                      </div>
                      <button type="button" className="rubric-level-delete" onClick={() => onRemoveLevel(index, levelIndex)}>删除</button>
                    </div>
                    <textarea
                      className="rubric-level-condition-input"
                      rows={2}
                      aria-label="达成条件"
                      placeholder="请填写该分数段的可观察参考标准…"
                      value={level.condition}
                      onChange={(event) => {
                        const nextLevels = (criterion.levels ?? []).map((item, lIdx) => lIdx === levelIndex ? { ...item, condition: event.target.value } : item);
                        update(index, { ...criterion, levels: nextLevels });
                      }}
                    />
                    <details className="rubric-level-tech">
                      <summary>标识：{level.id}</summary>
                      <input
                        aria-label="等级标识"
                        value={level.id}
                        onChange={(event) => {
                          const nextLevels = (criterion.levels ?? []).map((item, lIdx) => lIdx === levelIndex ? { ...item, id: event.target.value } : item);
                          update(index, { ...criterion, levels: nextLevels });
                        }}
                      />
                    </details>
                  </div>;
                })}
          </div>
        </div>}
      </article>;
    })}
  </section>;
}

function AdjustmentRulesEditor({
  kind,
  title,
  rules,
  focusTarget,
  focusedKey,
  onChange,
  onRemove,
}: {
  kind: "deduction" | "bonus";
  title: string;
  rules: AdjustmentRuleV2[];
  focusTarget?: RubricEditFocusTarget | undefined;
  focusedKey?: string | undefined;
  onChange: (rules: AdjustmentRuleV2[]) => void;
  onRemove(index: number): void;
}) {
  const action = kind === "deduction" ? "扣分" : "加分";
  const prefix = kind === "deduction" ? "deduction:" : "bonus:";
  const [collapsedMap, setCollapsedMap] = useState<Record<number, boolean>>({});

  useEffect(() => {
    if (!focusTarget?.key.startsWith(prefix)) return;
    const idx = Number.parseInt(focusTarget.key.slice(prefix.length), 10);
    if (Number.isInteger(idx) && idx >= 0 && idx < rules.length) {
      setCollapsedMap((prev) => ({ ...prev, [idx]: false }));
    }
  }, [focusTarget, prefix, rules.length]);

  const update = (index: number, value: AdjustmentRuleV2) =>
    onChange(rules.map((rule, itemIndex) => (itemIndex === index ? value : rule)));

  return <section className="rubric-editor-section">
    <div className="rubric-editor-section-heading">
      <h4>{title} ({rules.length})</h4>
      <button type="button" onClick={() => {
        const idx = rules.length;
        onChange([
          ...rules,
          {
            id: `${kind}_${idx + 1}`,
            name: `新${action}规则`,
            condition: "请填写明确、可观察的触发条件。",
            policy: "fixed",
            amount: 1,
            evidenceRequired: true,
          },
        ]);
        setCollapsedMap((prev) => ({ ...prev, [idx]: false }));
      }}>＋ 添加规则</button>
    </div>
    {rules.map((rule, index) => {
      const isCollapsed = Boolean(collapsedMap[index]);
      const anchorKey = `${prefix}${index}`;
      const pillText = rule.policy === "fixed"
        ? `固定${action} ${rule.amount} 分`
        : rule.policy === "per-occurrence"
          ? `${rule.unitAmount} 分/次 · 最多 ${rule.maxAmount} 分`
          : `最多${action} ${rule.maxAmount} 分 · 步长 ${rule.step}`;
      return <article className={`rubric-editor-card ${isCollapsed ? "is-collapsed" : ""} ${focusedKey === anchorKey ? "is-jump-focused" : ""}`} data-anchor-key={anchorKey} key={index}>
        <div className="rubric-editor-card-heading">
          <button
            type="button"
            className="rubric-collapse-trigger"
            aria-expanded={!isCollapsed}
            onClick={() => setCollapsedMap((prev) => ({ ...prev, [index]: !isCollapsed }))}
          >
            <span className="rubric-collapse-caret" aria-hidden="true">{isCollapsed ? "▸" : "▾"}</span>
            <strong>{rule.name || `规则 ${index + 1}`}</strong>
            <span className="rubric-card-meta-pill">{pillText}</span>
          </button>
          <div className="rubric-card-toolbar">
            <button type="button" className="rubric-mini-btn danger" onClick={() => onRemove(index)}>删除</button>
          </div>
        </div>
        {!isCollapsed && <div className="rubric-editor-card-body">
          <div className="rubric-editor-grid">
            <Field label="名称" value={rule.name} onChange={(name) => update(index, { ...rule, name })} />
            <label>{action}方式
              <select
                value={rule.policy}
                onChange={(event) => update(index, switchRulePolicy(rule, event.target.value as RulePolicy))}
              >
                <option value="fixed">固定一次{action}</option>
                <option value="per-occurrence">按次累计{action}</option>
                <option value="range">自由区间{action}</option>
              </select>
            </label>
            {rule.policy === "fixed" && (
              <NumberField label={`固定${action}`} value={rule.amount} step="0.01" onChange={(amount) => update(index, { ...rule, amount })} />
            )}
            {rule.policy === "per-occurrence" && <>
              <NumberField label={`每次${action}`} value={rule.unitAmount} step="0.01" onChange={(unitAmount) => update(index, { ...rule, unitAmount })} />
              <NumberField label={`${action}上限`} value={rule.maxAmount} step="0.01" onChange={(maxAmount) => update(index, { ...rule, maxAmount })} />
            </>}
            {rule.policy === "range" && <>
              <NumberField label={`最高${action}`} value={rule.maxAmount} step={String(rule.step)} onChange={(maxAmount) => update(index, { ...rule, maxAmount })} />
              <label>步长
                <select
                  value={rule.step}
                  onChange={(event) => update(index, { ...rule, step: Number(event.target.value) as ScoreStep })}
                >
                  {STEP_OPTIONS.map((step) => (
                    <option key={step} value={step}>{step} 分</option>
                  ))}
                </select>
              </label>
            </>}
          </div>
          <label>触发条件<textarea rows={2} value={rule.condition} onChange={(event) => update(index, { ...rule, condition: event.target.value })} /></label>
          <div className="rubric-rule-options">
            <Field label="重叠组（可选）" value={rule.overlapGroup ?? ""} onChange={(overlapGroup) => update(index, withOverlapGroup(rule, overlapGroup))} />
            <label className="rubric-checkbox"><input type="checkbox" checked={rule.evidenceRequired} onChange={(event) => update(index, { ...rule, evidenceRequired: event.target.checked })} />必须提供评分分析依据</label>
          </div>
          <details className="rubric-advanced-field"><summary>高级设置（技术标识：{rule.id}）</summary><Field label="技术标识（自动生成）" value={rule.id} onChange={(id) => update(index, { ...rule, id })} /></details>
        </div>}
      </article>;
    })}
  </section>;
}

function ScoreCapsEditor({
  caps,
  totalScore,
  focusTarget,
  focusedKey,
  onChange,
  onRemove,
}: {
  caps: NormalizedScoreCap[];
  totalScore: number;
  focusTarget?: RubricEditFocusTarget | undefined;
  focusedKey?: string | undefined;
  onChange: (caps: NormalizedScoreCap[]) => void;
  onRemove(index: number): void;
}) {
  const [collapsedMap, setCollapsedMap] = useState<Record<number, boolean>>({});

  useEffect(() => {
    if (!focusTarget?.key.startsWith("scoreCap:")) return;
    const idx = Number.parseInt(focusTarget.key.slice("scoreCap:".length), 10);
    if (Number.isInteger(idx) && idx >= 0 && idx < caps.length) {
      setCollapsedMap((prev) => ({ ...prev, [idx]: false }));
    }
  }, [focusTarget, caps.length]);

  const update = (index: number, value: NormalizedScoreCap) =>
    onChange(caps.map((cap, itemIndex) => (itemIndex === index ? value : cap)));

  return <section className="rubric-editor-section">
    <div className="rubric-editor-section-heading">
      <h4>条件总分封顶 ({caps.length})</h4>
      <button type="button" onClick={() => {
        const idx = caps.length;
        const defaultCap = Math.max(0, Number((totalScore * 0.5).toFixed(2)));
        onChange([
          ...caps,
          {
            id: `score_cap_${idx + 1}`,
            name: "严重缺陷总分封顶",
            condition: "请填写触发总分封顶的严重条件（如字数严重不足或仅有提纲）。",
            maxTotalScore: defaultCap,
            evidenceRequired: true,
          },
        ]);
        setCollapsedMap((prev) => ({ ...prev, [idx]: false }));
      }}>＋ 添加封顶规则</button>
    </div>
    {caps.map((cap, index) => {
      const isCollapsed = Boolean(collapsedMap[index]);
      const anchorKey = `scoreCap:${index}`;
      return <article className={`rubric-editor-card ${isCollapsed ? "is-collapsed" : ""} ${focusedKey === anchorKey ? "is-jump-focused" : ""}`} data-anchor-key={anchorKey} key={index}>
        <div className="rubric-editor-card-heading">
          <button
            type="button"
            className="rubric-collapse-trigger"
            aria-expanded={!isCollapsed}
            onClick={() => setCollapsedMap((prev) => ({ ...prev, [index]: !isCollapsed }))}
          >
            <span className="rubric-collapse-caret" aria-hidden="true">{isCollapsed ? "▸" : "▾"}</span>
            <strong>{cap.name || `封顶规则 ${index + 1}`}</strong>
            <span className="rubric-card-meta-pill">总分 ≤ {cap.maxTotalScore} 分</span>
          </button>
          <div className="rubric-card-toolbar">
            <button type="button" className="rubric-mini-btn danger" onClick={() => onRemove(index)}>删除</button>
          </div>
        </div>
        {!isCollapsed && <div className="rubric-editor-card-body">
          <div className="rubric-editor-grid">
            <Field label="名称" value={cap.name} onChange={(name) => update(index, { ...cap, name })} />
            <NumberField label="封顶总分" value={cap.maxTotalScore} step="0.01" onChange={(maxTotalScore) => update(index, { ...cap, maxTotalScore })} />
          </div>
          <label>触发条件<textarea rows={2} value={cap.condition} onChange={(event) => update(index, { ...cap, condition: event.target.value })} /></label>
          <label className="rubric-checkbox"><input type="checkbox" checked={cap.evidenceRequired} onChange={(event) => update(index, { ...cap, evidenceRequired: event.target.checked })} />必须提供评分分析依据</label>
          <details className="rubric-advanced-field"><summary>高级设置（技术标识：{cap.id}）</summary><Field label="技术标识（自动生成）" value={cap.id} onChange={(id) => update(index, { ...cap, id })} /></details>
        </div>}
      </article>;
    })}
  </section>;
}

function OverlapGroupsEditor({
  groups,
  focusedKey,
  onChange,
  onRemove,
}: {
  groups: OverlapGroup[];
  focusedKey?: string | undefined;
  onChange: (groups: OverlapGroup[]) => void;
  onRemove(index: number): void;
}) {
  return <section className="rubric-editor-section">
    <div className="rubric-editor-section-heading">
      <h4>重叠规则组</h4>
      <button type="button" onClick={() => onChange([...groups, { id: `group_${groups.length + 1}`, aggregation: "highest-only" }])}>＋ 添加组</button>
    </div>
    {groups.map((group, index) => {
      const anchorKey = `group:${index}`;
      return <div className={`rubric-overlap-row ${focusedKey === anchorKey ? "is-jump-focused" : ""}`} data-anchor-key={anchorKey} key={index}>
        <Field label="组 ID" value={group.id} onChange={(id) => onChange(groups.map((item, itemIndex) => itemIndex === index ? { ...item, id } : item))} />
        <label>聚合方式
          <select value={group.aggregation} onChange={(event) => onChange(groups.map((item, itemIndex) => itemIndex === index ? { ...item, aggregation: event.target.value as OverlapGroup["aggregation"] } : item))}>
            <option value="highest-only">仅取最高项</option>
            <option value="sum">累计</option>
          </select>
        </label>
        <button type="button" onClick={() => onRemove(index)}>删除</button>
      </div>;
    })}
  </section>;
}

function Field({ label, value, onChange, className }: { label: string; value: string; onChange: (value: string) => void; className?: string }) {
  return <label className={className}>{label}<input value={value} onChange={(event) => onChange(event.target.value)} /></label>;
}

function NumberField({ label, value, onChange, step = "0.01" }: { label: string; value: number; onChange: (value: number) => void; step?: string }) {
  return <label>{label}<input type="number" min="0" step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} /></label>;
}
