import { useRef, useState, type ReactNode } from "react";
import type { AnyRubricLike } from "../../../../src/schemas/rubric-engine.js";
import { GradingReviewChecklist } from "../GradingReviewChecklist.js";
import { DecisionCards } from "./DecisionPanels";
import {
  summarizeGradingResult,
  type EvidenceJumpPayload,
  type GradingResultSummaryInput,
} from "./grading-result-model.js";

export function GradingResultOverviewStrip({
  mode,
  sessionId,
  result,
  confirmed,
  confirmationMode,
  autoConfirmOverallThreshold,
  autoConfirmMinimumThreshold,
  extraActions,
}: {
  mode: "single" | "batch";
  sessionId: string;
  result: GradingResultSummaryInput;
  confirmed: boolean;
  confirmationMode?: "auto" | "manual" | undefined;
  autoConfirmOverallThreshold?: number | undefined;
  autoConfirmMinimumThreshold?: number | undefined;
  extraActions?: ReactNode;
}) {
  const summary = summarizeGradingResult(result, {
    mode,
    confirmed,
    ...(confirmationMode ? { confirmationMode } : {}),
    ...(autoConfirmOverallThreshold !== undefined ? { autoConfirmOverallThreshold } : {}),
  });
  const overallPercent = Math.round((autoConfirmOverallThreshold ?? 0.85) * 100);
  const minimumPercent = Math.round((autoConfirmMinimumThreshold ?? 0.7) * 100);
  const hint = confirmed
    ? confirmationMode === "auto"
      ? `整体置信度 ≥ ${overallPercent}%，已自动归档`
      : "教师已人工确认归档"
    : summary.requiresReview
      ? "需要教师复核，点击「进入复核」开启全屏双栏对照、修订或确认成绩"
      : "评分已就绪，点击「进入复核」在全屏双栏中核对依据并确认成绩";

  return (
    <section className={`grading-overview-strip is-${summary.statusTone}`} aria-label="评分概览">
      <div className="grading-overview-strip-main">
        <div className="grading-overview-strip-score">
          <span className="grading-overview-strip-label">程序计算总分</span>
          <strong>
            {summary.earned}/{summary.possible}
          </strong>
          <small>得分率 {summary.scorePercent}%</small>
        </div>
        <div className="grading-overview-meta">
          <span className={`grading-status-pill is-${summary.statusTone}${confirmed && confirmationMode === "auto" ? " is-auto-confirmed" : ""}`}>
            {summary.statusLabel}
          </span>
          <span
            className={`grading-confidence-pill${summary.lowConfidenceCount > 0 || summary.minimumConfidencePercent < minimumPercent ? " is-warn" : ""}`}
          >
            整体置信度 {summary.overallConfidencePercent}%
            {summary.attentionItemCount > 0 ? ` · ${summary.attentionItemCount} 项需关注` : ""}
          </span>
        </div>
      </div>
      <div className="grading-overview-strip-foot">
        <span className="grading-overview-strip-hint">{hint}</span>
        {confirmed && (
          <div className="grading-overview-strip-actions">
            <a href={`/api/grading/sessions/${encodeURIComponent(sessionId)}/export.json`} download>
              导出 JSON
            </a>
            <a href={`/api/grading/sessions/${encodeURIComponent(sessionId)}/export.md`} download>
              导出 Markdown
            </a>
            {extraActions}
          </div>
        )}
      </div>
    </section>
  );
}

export function GradingResultReviewShell({
  mode,
  sessionId,
  result,
  rubric,
  confirmed,
  confirmationMode,
  autoConfirmOverallThreshold,
  autoConfirmMinimumThreshold,
  editing,
  saving = false,
  acknowledgedReasons,
  onChangeAcknowledgedReasons,
  reviewActions,
  confirmedSection,
  editorSection,
  showHeader = true,
  externalExpandAll,
  externalExpandEpoch = 0,
  onToggleExternalExpandAll,
  annotationMode = false,
  activeEvidenceKey,
  onSelectEvidence,
  onEditItem,
}: {
  mode: "single" | "batch";
  sessionId: string;
  result: GradingResultSummaryInput;
  rubric?: AnyRubricLike;
  confirmed: boolean;
  confirmationMode?: "auto" | "manual" | undefined;
  autoConfirmOverallThreshold?: number | undefined;
  autoConfirmMinimumThreshold?: number | undefined;
  editing: boolean;
  saving?: boolean;
  acknowledgedReasons: string[];
  onChangeAcknowledgedReasons(value: string[]): void;
  reviewActions?: ReactNode;
  confirmedSection?: ReactNode;
  editorSection?: ReactNode;
  showHeader?: boolean;
  externalExpandAll?: boolean;
  externalExpandEpoch?: number;
  onToggleExternalExpandAll?(next: boolean): void;
  annotationMode?: boolean;
  activeEvidenceKey?: string | undefined;
  onSelectEvidence?: (target: EvidenceJumpPayload) => void;
  onEditItem?: (itemKey: string) => void;
}) {
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [localExpandAll, setLocalExpandAll] = useState(true);
  const [localExpandEpoch, setLocalExpandEpoch] = useState(0);
  const [focusAttentionEpoch, setFocusAttentionEpoch] = useState(0);
  const breakdownRef = useRef<HTMLDetailsElement>(null);

  const expandAll = externalExpandAll ?? localExpandAll;
  const setExpandAll = (next: boolean) => {
    if (onToggleExternalExpandAll) onToggleExternalExpandAll(next);
    else setLocalExpandAll(next);
    setLocalExpandEpoch((epoch) => epoch + 1);
    if (breakdownRef.current) breakdownRef.current.open = true;
  };

  const summary = summarizeGradingResult(result, {
    mode,
    confirmed,
    ...(confirmationMode ? { confirmationMode } : {}),
    ...(autoConfirmOverallThreshold !== undefined ? { autoConfirmOverallThreshold } : {}),
  });
  const minimumPercent = Math.round((autoConfirmMinimumThreshold ?? 0.7) * 100);
  const reasons = result.review.reasons ?? [];
  const notices = Array.isArray(result.decisions.warnings)
    ? (result.decisions.warnings as string[])
    : [];

  return (
    <div className="grading-review-shell">
      {showHeader && (
        <header className="grading-overview-header">
          <div className="grading-overview-score">
            <span>程序计算总分</span>
            <div className="grading-overview-score-row">
              <strong>
                {summary.earned}/{summary.possible}
              </strong>
              <small>得分率 {summary.scorePercent}%</small>
            </div>
          </div>
          <div className="grading-overview-meta">
            <span className={`grading-status-pill is-${summary.statusTone}${confirmed && confirmationMode === "auto" ? " is-auto-confirmed" : ""}`}>
              {summary.statusLabel}
            </span>
            <span
              className={`grading-confidence-pill${summary.lowConfidenceCount > 0 || summary.minimumConfidencePercent < minimumPercent ? " is-warn" : ""}`}
            >
              置信度 {summary.overallConfidencePercent}%
              {summary.attentionItemCount > 0 ? ` · ${summary.attentionItemCount} 项需关注` : ""}
            </span>
          </div>
        </header>
      )}

      {!confirmed && (
        <div className={`grading-next-step is-${summary.statusTone}`} role="status">
          <span>{summary.nextStep}</span>
          {!editing && summary.attentionItemCount > 0 && (
            <button
              type="button"
              className="text-button grading-focus-attention-btn"
              onClick={() => {
                setAttentionOnly(true);
                setFocusAttentionEpoch((epoch) => epoch + 1);
              }}
            >
              查看 {summary.attentionItemCount} 项需关注分项 →
            </button>
          )}
        </div>
      )}

      {confirmed ? confirmedSection : null}

      <GradingReviewChecklist
        confirmed={confirmed}
        reasons={reasons}
        notices={notices}
        acknowledgedReasons={acknowledgedReasons}
        onChange={onChangeAcknowledgedReasons}
      />

      {!confirmed && !editing ? reviewActions : null}

      {editing ? (
        <section className="grading-edit-section">
          <fieldset className="grading-edit-fields" disabled={saving}>{editorSection}</fieldset>
        </section>
      ) : (
        <div
          className={`grading-breakdown-disclosure-wrap${summary.attentionItemCount > 0 ? " has-attention" : ""}`}
        >
          <details
            ref={breakdownRef}
            key={`breakdown-${sessionId}-${externalExpandEpoch}-${focusAttentionEpoch}`}
            className="grading-breakdown-disclosure"
            open
          >
            <summary>
              <span>分项得分与判断详情（共 {summary.totalItems} 项）</span>
            </summary>
            <div className="grading-breakdown-content">
              {summary.attentionItemCount > 0 && (
                <div className="grading-breakdown-toolbar">
                  <div className="grading-breakdown-filter" role="group" aria-label="筛选分项判断">
                    <button
                      type="button"
                      className={!attentionOnly ? "active" : ""}
                      onClick={() => setAttentionOnly(false)}
                    >
                      全部 ({summary.totalItems})
                    </button>
                    <button
                      type="button"
                      className={attentionOnly ? "active" : ""}
                      onClick={() => setAttentionOnly(true)}
                    >
                      仅看需关注 ({summary.attentionItemCount})
                    </button>
                  </div>
                </div>
              )}
              <DecisionCards
                decisions={result.decisions}
                rubric={rubric}
                sessionId={sessionId}
                expandEvidence={expandAll}
                attentionOnly={attentionOnly}
                expandEpoch={localExpandEpoch + externalExpandEpoch}
                annotationMode={annotationMode}
                activeEvidenceKey={activeEvidenceKey}
                onSelectEvidence={onSelectEvidence}
                onEditItem={!confirmed ? onEditItem : undefined}
              />
            </div>
          </details>
          <span className="grading-breakdown-badges">
            {summary.attentionItemCount > 0 && (
              <small className="is-warn">{summary.attentionItemCount} 项需关注</small>
            )}
            <button
              type="button"
              className="grading-breakdown-toggle-btn"
              onClick={() => setExpandAll(!expandAll)}
            >
              {expandAll ? "一键折叠详细信息" : "一键展开详细信息"}
            </button>
          </span>
        </div>
      )}
    </div>
  );
}
