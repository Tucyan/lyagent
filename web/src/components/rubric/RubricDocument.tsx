import { useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { isRubricToggleRowStuck, rubricPreviewSections } from "../../pages/rubric-page-model.js";
import { type RubricValue, modeLabel } from "./editor-model.js";

function findScrollContainer(origin: HTMLElement | null, allowUnoverflowed = false): HTMLElement | null {
  let node: HTMLElement | null = origin?.parentElement ?? null;
  while (node) {
    const style = window.getComputedStyle(node);
    const overflowY = style.overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && (allowUnoverflowed || node.scrollHeight > node.clientHeight + 2)) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

export interface RubricDocumentHandle {
  toggleAllLevels: () => void;
}

export function RubricDocument({
  rubric,
  activeTargetKey,
  onSelectTarget,
  docRef,
  onLevelToggleStateChange,
}: {
  rubric: RubricValue;
  activeTargetKey?: string;
  onSelectTarget?: (targetKey: string) => void;
  docRef?: React.RefObject<RubricDocumentHandle | null>;
  onLevelToggleStateChange?: (state: { total: number; allExpanded: boolean }) => void;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const sections = rubricPreviewSections(rubric);
  const levelRowKeys = useMemo(
    () =>
      sections.flatMap((section, sIdx) =>
        section.rows
          .map((row, rIdx) => (row.levels && row.levels.length > 0 ? row.targetKey ?? `${sIdx}:${rIdx}` : null))
          .filter((key): key is string => Boolean(key)),
      ),
    [sections],
  );
  const [expandedLevels, setExpandedLevels] = useState<Record<string, boolean>>({});
  const [stuckKeys, setStuckKeys] = useState<Record<string, boolean>>({});

  const hasExpandedLevels = Object.values(expandedLevels).some(Boolean);

  useEffect(() => {
    if (!hasExpandedLevels) {
      setStuckKeys((current) => (Object.keys(current).length > 0 ? {} : current));
      return;
    }
    const scrollContainer = findScrollContainer(rootRef.current, true);
    if (!scrollContainer) return;

    let rafId: number | undefined;
    const syncStuckHeads = () => {
      rafId = undefined;
      const rootEl = rootRef.current;
      if (!rootEl) return;
      const containerTop = scrollContainer.getBoundingClientRect().top;
      const next: Record<string, boolean> = {};
      const stickyHeads = rootEl.querySelectorAll<HTMLElement>(".rubric-scorecard-head.is-sticky-open");
      for (const cardHead of stickyHeads) {
        const articleEl = cardHead.parentElement;
        const rowKey = articleEl?.dataset.anchorKey;
        if (!rowKey || !articleEl) continue;
        const articleRect = articleEl.getBoundingClientRect();
        if (
          isRubricToggleRowStuck({
            containerTop,
            anchorBottom: articleRect.top,
            articleBottom: articleRect.bottom,
            toggleHeight: cardHead.offsetHeight,
          })
        ) {
          next[rowKey] = true;
        }
      }
      setStuckKeys((current) => {
        const currentKeys = Object.keys(current);
        const nextKeys = Object.keys(next);
        if (
          currentKeys.length === nextKeys.length &&
          nextKeys.every((key) => current[key] === next[key])
        ) {
          return current;
        }
        return next;
      });
    };

    const scheduleSync = () => {
      if (rafId !== undefined) return;
      rafId = window.requestAnimationFrame(syncStuckHeads);
    };

    syncStuckHeads();
    scrollContainer.addEventListener("scroll", scheduleSync, { passive: true });
    scrollContainer.addEventListener("transitionend", scheduleSync);
    window.addEventListener("resize", scheduleSync);
    return () => {
      if (rafId !== undefined) window.cancelAnimationFrame(rafId);
      scrollContainer.removeEventListener("scroll", scheduleSync);
      scrollContainer.removeEventListener("transitionend", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
    };
  }, [hasExpandedLevels, expandedLevels, rubric]);

  const allLevelsExpanded =
    levelRowKeys.length > 0 && levelRowKeys.every((key) => Boolean(expandedLevels[key]));

  const toggleAllLevels = () => {
    const nextOpen = !allLevelsExpanded;
    const nextMap: Record<string, boolean> = {};
    for (const key of levelRowKeys) nextMap[key] = nextOpen;
    setExpandedLevels(nextMap);
  };

  useImperativeHandle(docRef, () => ({ toggleAllLevels }));

  useEffect(() => {
    onLevelToggleStateChange?.({ total: levelRowKeys.length, allExpanded: allLevelsExpanded });
  }, [allLevelsExpanded, levelRowKeys.length, onLevelToggleStateChange]);

  const showLegacyPartialRow =
    rubric.schemaVersion === "1.0" &&
    (rubric.mode === "additive" || rubric.mode === "hybrid") &&
    rubric.partialCreditAllowed !== undefined;
  const showInlineExpandAll = !onLevelToggleStateChange && levelRowKeys.length > 0;

  return <article className="rubric-document" ref={rootRef}>
    <header><div><span>{modeLabel[rubric.mode]}</span><h3>评分量表</h3></div><strong>{rubric.totalScore} 分</strong></header>
    {(showLegacyPartialRow || showInlineExpandAll) && (
      <div className="rubric-document-bar">
        {showLegacyPartialRow ? (
          <p className="rubric-document-policy">{rubric.partialCreditAllowed ? "允许部分得分" : "不允许部分得分"}</p>
        ) : <span />}
        {showInlineExpandAll && (
          <button
            type="button"
            className="rubric-expand-all-btn"
            onClick={toggleAllLevels}
          >
            {allLevelsExpanded ? "收起全部细则" : `展开全部细则 (${levelRowKeys.length})`}
          </button>
        )}
      </div>
    )}
    {sections.map((section, sIdx) => <section className="rubric-document-section" key={section.title}>
      <h4>{section.title}</h4>
      <div className="rubric-scorecard">{section.rows.map((row, index) => {
        const rowKey = row.targetKey ?? `${sIdx}:${index}`;
        const isLevelsOpen = Boolean(expandedLevels[rowKey]);
        const isStuck = isLevelsOpen && Boolean(stuckKeys[rowKey]);
        const isSelected = Boolean(activeTargetKey && row.targetKey && activeTargetKey === row.targetKey);
        return <article
          key={`${section.title}-${index}`}
          data-anchor-key={rowKey}
          className={`${onSelectTarget && row.targetKey ? "is-selectable" : ""} ${isSelected ? "is-selected-target" : ""}`}
        >
          <div className={`rubric-scorecard-head${isLevelsOpen ? " is-sticky-open" : ""}${isStuck ? " is-stuck" : ""}`}>
            <strong>{row.title}</strong>
            <div className="rubric-scorecard-head-right">
              <span className="rubric-criterion-score">{row.score}</span>
              {onSelectTarget && row.targetKey && (
                <button
                  type="button"
                  className="rubric-jump-edit-btn"
                  title="在左侧定位并编辑此项"
                  onClick={() => onSelectTarget(row.targetKey!)}
                >
                  ✎ 编辑
                </button>
              )}
              {row.levels && (
                <button
                  type="button"
                  className={`rubric-levels-toggle${isLevelsOpen ? " is-open" : ""}`}
                  aria-expanded={isLevelsOpen}
                  aria-label={isLevelsOpen ? "收起评分细则" : `展开评分细则（${row.levels.length} 档）`}
                  title={isLevelsOpen ? "收起评分细则" : `展开评分细则（${row.levels.length} 档）`}
                  onClick={() => setExpandedLevels((prev) => ({ ...prev, [rowKey]: !isLevelsOpen }))}
                >
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
                    <path
                      d="M4 6l4 4 4-4"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              )}
            </div>
          </div>
          <small className="rubric-scorecard-meta">{row.detail}</small>
          {row.description.trim() && (
            <p className="rubric-description-body">{row.description}</p>
          )}
          {row.levels && (
            <div className="rubric-preview-levels" hidden={!isLevelsOpen}>
              {row.levels.map((level) => (
                <div className={`rubric-level-card ${level.tone}`} data-level-id={level.id} title={level.id} key={level.id}>
                  <span className="rubric-level-badge">{level.label}</span>
                  <span className="rubric-level-score">{level.score}</span>
                  <p>{level.condition}</p>
                </div>
              ))}
            </div>
          )}
        </article>;
      })}</div>
    </section>)}
  </article>;
}
