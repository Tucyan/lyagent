import { useState } from "react";
import { DecisionEditor } from "./DecisionPanels.js";
import { GradingResultReviewShell } from "./GradingResultReviewShell.js";
import { QUICK_EDIT_NOTES, QUICK_REVIEW_NOTES, type EvidenceJumpPayload } from "./grading-result-model.js";
import { useUnsavedGuard } from "../../lib/use-unsaved-guard.js";
import type { SessionDetail } from "./session-types.js";

export function ResultPreview({
  detail,
  reviewNote,
  setReviewNote,
  acknowledgedReasons,
  setAcknowledgedReasons,
  manual,
  setManual,
  confirm,
  createRevision,
  save,
  operationBusy,
  annotationMode = false,
  activeEvidenceKey,
  onSelectEvidence,
}: {
  detail: SessionDetail;
  reviewNote: string;
  setReviewNote(value: string): void;
  acknowledgedReasons: string[];
  setAcknowledgedReasons(value: string[]): void;
  manual: boolean;
  setManual(value: boolean): void;
  confirm(): Promise<void>;
  createRevision(): Promise<void>;
  save(decisions: Record<string, unknown>, note: string): Promise<void>;
  operationBusy: { confirm: boolean; revision: boolean; save: boolean };
  annotationMode?: boolean;
  activeEvidenceKey?: string | undefined;
  onSelectEvidence?: ((target: EvidenceJumpPayload) => void) | undefined;
}) {
  const draft = detail.confirmed ?? detail.draft;
  const [focusItemKey, setFocusItemKey] = useState<string>();
  const [showOptionalNote, setShowOptionalNote] = useState(false);
  useUnsavedGuard(manual);
  const [edited, setEdited] = useState<Record<string, unknown>>({});
  const [editNote, setEditNote] = useState("");
  if (!draft)
    return (
      <div className="grading-empty">
        <h3>尚无评分草稿</h3>
        <p>开始批改后，逐项判断、证据和程序计算的总分会显示在这里。</p>
      </div>
    );
  const result = draft.result;
  const closeManual = () => {
    setManual(false);
    setFocusItemKey(undefined);
    setEdited({});
    setEditNote("");
  };
  const allAcknowledged = result.review.reasons.every((reason) =>
    acknowledgedReasons.includes(reason),
  );
  const requiresReview = result.review.requiresReview;
  const noteVisible = requiresReview || showOptionalNote || reviewNote.length > 0;

  return (
    <div className="grading-result">
      <GradingResultReviewShell
        mode="single"
        sessionId={detail.id}
        result={result}
        rubric={detail.rubric}
        confirmed={Boolean(detail.confirmed)}
        confirmationMode={detail.confirmed?.confirmationMode}
        autoConfirmOverallThreshold={detail.autoConfirmOverallThreshold}
        autoConfirmMinimumThreshold={detail.autoConfirmMinimumThreshold}
        editing={Boolean(manual && !detail.confirmed)}
        saving={operationBusy.save}
        acknowledgedReasons={acknowledgedReasons}
        onChangeAcknowledgedReasons={setAcknowledgedReasons}
        annotationMode={annotationMode}
        activeEvidenceKey={activeEvidenceKey}
        onSelectEvidence={onSelectEvidence}
        onEditItem={!detail.confirmed && !operationBusy.confirm ? (itemKey) => {
          setEdited(structuredClone(result.decisions));
          setFocusItemKey(itemKey);
          setManual(true);
        } : undefined}
        confirmedSection={detail.confirmed ? (
          <section className={`confirmed-badge${detail.confirmed.confirmationMode === "auto" ? " is-auto-confirmed" : ""}`}>
            <div className="confirmed-badge-row">
              <p title={`防篡改校验摘要：${detail.confirmed.resultHash}`}>
                {detail.confirmed.confirmationMode === "auto"
                  ? `成绩已自动确认并归档（整体置信度 ≥ ${Math.round((detail.autoConfirmOverallThreshold ?? 0.85) * 100)}%）`
                  : "成绩已人工确认并归档"}
              </p>
              <div className="preview-actions">
                <a href={`/api/grading/sessions/${detail.id}/export.json`} download>
                  导出 JSON
                </a>
                <a href={`/api/grading/sessions/${detail.id}/export.md`} download>
                  导出 Markdown
                </a>
                <button
                  type="button"
                  disabled={operationBusy.revision}
                  onClick={() => void createRevision()}
                >
                  {operationBusy.revision ? "正在创建…" : "创建副本重批"}
                </button>
              </div>
            </div>
          </section>
        ) : undefined}
        reviewActions={!detail.confirmed && !manual ? (
          <section className="confirm-panel">
            {noteVisible ? (
              <>
                <label>
                  复核备注{requiresReview ? "（必填）" : "（可选）"}
                  <textarea
                    value={reviewNote}
                    onChange={(event) => setReviewNote(event.target.value)}
                    placeholder={requiresReview ? "请说明核对结果与确认依据…" : "可选：补充复核说明"}
                  />
                </label>
                <div className="grading-quick-note-chips" aria-label="常用复核备注快捷填入">
                  {QUICK_REVIEW_NOTES.map((preset) => (
                    <button
                      type="button"
                      key={preset}
                      onClick={() => setReviewNote(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <button
                type="button"
                className="text-button grading-optional-note-toggle"
                onClick={() => setShowOptionalNote(true)}
              >
                + 添加复核备注（可选）
              </button>
            )}
            {requiresReview && (!reviewNote.trim() || !allAcknowledged) && (
              <small className="inline-requirement-hint">
                {!allAcknowledged && !reviewNote.trim()
                  ? "请先勾选上方全部复核原因，并填写复核备注后即可确认"
                  : !allAcknowledged
                    ? "请先勾选上方全部复核原因后即可确认"
                    : "请填写复核备注后即可确认"}
              </small>
            )}
            <div className="confirm-panel-actions">
              <button
                type="button"
                disabled={operationBusy.confirm}
                onClick={() => {
                  setEdited(structuredClone(result.decisions));
                  setManual(true);
                }}
              >
                人工修订评分项
              </button>
              <button
                type="button"
                className="primary-button"
                onClick={() => void confirm()}
                disabled={
                  operationBusy.confirm ||
                  (requiresReview && (!reviewNote.trim() || !allAcknowledged))
                }
              >
                {operationBusy.confirm ? "正在确认…" : "确认并发布正式结果"}
              </button>
            </div>
          </section>
        ) : undefined}
        editorSection={manual && !detail.confirmed ? (
          <>
            <DecisionEditor
              decisions={edited}
              rubric={detail.rubric}
              baselineScore={result.score.earned}
              focusItemKey={focusItemKey}
              onChange={setEdited}
            />
            <section className="confirm-panel">
              <label>
                人工修订备注
                <textarea
                  value={editNote}
                  onChange={(event) => setEditNote(event.target.value)}
                  placeholder="简述人工调整分数或理由的原因…"
                />
              </label>
              <div className="grading-quick-note-chips" aria-label="常用修订备注快捷填入">
                {QUICK_EDIT_NOTES.map((preset) => (
                  <button
                    type="button"
                    key={preset}
                    onClick={() => setEditNote(preset)}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <div>
                <button type="button" onClick={closeManual}>取消修订</button>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => void save(edited, editNote)}
                  disabled={operationBusy.save || !editNote.trim()}
                >
                  {operationBusy.save ? "正在保存…" : "保存结构化修订"}
                </button>
              </div>
            </section>
          </>
        ) : undefined}
      />
    </div>
  );
}
