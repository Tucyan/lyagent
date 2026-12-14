import type { Dispatch, PointerEvent as ReactPointerEvent, RefObject, SetStateAction } from "react";
import { readCourseFromUrl, withCourseQuery } from "../../lib/course-context.js";
import { canRetryBatchJob } from "../../pages/grading-batch-page-model.js";
import { clampBatchReviewReportPercent } from "../../pages/grading-batch-review-page-model.js";
import { AnnotatedSubmissionViewer } from "./AnnotatedSubmissionViewer.js";
import { DecisionEditor } from "./DecisionPanels.js";
import { GradingResultOverviewStrip, GradingResultReviewShell } from "./GradingResultReviewShell.js";
import { OriginalDocumentPreview, supportsOriginalPreview } from "./OriginalDocumentPreview.js";
import { SubmissionMarkdown } from "./SubmissionMarkdown.js";
import {
  QUICK_EDIT_NOTES,
  QUICK_REVIEW_NOTES,
  type EvidenceJumpPayload,
  type EvidenceJumpTarget,
} from "./grading-result-model.js";
import type { BatchJob, BatchReviewDraft, BatchReviewSessionDetail } from "./batch-types.js";

export function BatchReviewWorkspacePane({
  fullscreen,
  splitRef,
  reportPercent,
  setReportPercent,
  startResize,
  resize,
  rubricVersion,
  selectedJob,
  currentDetail,
  loadingSessionDetail,
  result,
  submissionView,
  setSubmissionView,
  annotationMode,
  setAnnotationMode,
  allEvidenceTargets,
  activeEvidence,
  setActiveEvidence,
  editing,
  edited,
  setEdited,
  editNote,
  setEditNote,
  reviewNote,
  setReviewNote,
  acknowledgedReasons,
  setAcknowledgedReasons,
  requiresReview,
  noteVisible,
  setShowOptionalNote,
  focusItemKey,
  busy,
  busyAction,
  confirmDisabled,
  confirmBlockHint,
  openEdit,
  closeEdit,
  saveEdit,
  retry,
  confirm,
}: {
  fullscreen: boolean;
  splitRef: RefObject<HTMLDivElement | null>;
  reportPercent: number;
  setReportPercent: Dispatch<SetStateAction<number>>;
  startResize(event: ReactPointerEvent<HTMLDivElement>): void;
  resize(event: ReactPointerEvent<HTMLDivElement>): void;
  rubricVersion: number | undefined;
  selectedJob: BatchJob;
  currentDetail: BatchReviewSessionDetail | undefined;
  loadingSessionDetail: boolean;
  result: BatchReviewDraft | undefined;
  submissionView: "markdown" | "original";
  setSubmissionView(view: "markdown" | "original"): void;
  annotationMode: boolean;
  setAnnotationMode: Dispatch<SetStateAction<boolean>>;
  allEvidenceTargets: EvidenceJumpPayload[];
  activeEvidence: EvidenceJumpTarget | undefined;
  setActiveEvidence: Dispatch<SetStateAction<EvidenceJumpTarget | undefined>>;
  editing: boolean;
  edited: Record<string, unknown>;
  setEdited(next: Record<string, unknown>): void;
  editNote: string;
  setEditNote(value: string): void;
  reviewNote: string;
  setReviewNote(value: string): void;
  acknowledgedReasons: string[];
  setAcknowledgedReasons(next: string[]): void;
  requiresReview: boolean;
  noteVisible: boolean;
  setShowOptionalNote(value: boolean): void;
  focusItemKey: string | undefined;
  busy: boolean;
  busyAction: "save" | "retry" | "confirm" | undefined;
  confirmDisabled: boolean;
  confirmBlockHint: string | undefined;
  openEdit(itemKey?: string): void;
  closeEdit(): void;
  saveEdit(): Promise<void>;
  retry(): Promise<void>;
  confirm(advanceNext: boolean): Promise<void>;
}) {
  if (!fullscreen) {
    return (
      <div className="batch-review-overview">
        {loadingSessionDetail ? (
          <section className="grading-overview-strip is-loading" aria-label="评分概览">
            <span className="muted">正在加载学生评分详情…</span>
          </section>
        ) : !result ? (
          <section className="grading-overview-strip is-empty" aria-label="评分概览">
            <div className="grading-overview-strip-main">
              <span className="muted">尚无评分结果，可重试任务或在批改完成后进入复核。</span>
              {canRetryBatchJob(selectedJob) && (
                <button type="button" disabled={busy} onClick={() => void retry()}>
                  {busyAction === "retry" ? "重试中…" : "重试批改"}
                </button>
              )}
            </div>
          </section>
        ) : (
          <GradingResultOverviewStrip
            mode="batch"
            sessionId={currentDetail?.id ?? selectedJob.sessionId}
            result={result.result}
            confirmed={Boolean(currentDetail?.confirmed)}
            confirmationMode={currentDetail?.confirmed?.confirmationMode}
            autoConfirmOverallThreshold={currentDetail?.autoConfirmOverallThreshold}
            autoConfirmMinimumThreshold={currentDetail?.autoConfirmMinimumThreshold}
            extraActions={
              currentDetail?.confirmed ? (
                <a href={withCourseQuery(`/grading?session=${currentDetail.id}`, readCourseFromUrl())}>
                  前往单份页面修订
                </a>
              ) : undefined
            }
          />
        )}
        <section className="batch-review-report is-overview">
          <header className="batch-review-report-header">
            <div className="batch-review-pane-heading">
              <h3>{submissionView === "original" ? "学生报告（原件预览）" : "学生报告"}</h3>
              {currentDetail?.submission && (
                <span className="batch-review-pane-meta">提交版本 {currentDetail.submissionVersion ?? 1}</span>
              )}
            </div>
            <div className="batch-review-report-actions">
              {currentDetail?.submission && supportsOriginalPreview(currentDetail.originalExtension) && (
                <div className="submission-view-tabs" role="tablist" aria-label="报告展示方式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={submissionView === "markdown"}
                    className={submissionView === "markdown" ? "active" : ""}
                    onClick={() => setSubmissionView("markdown")}
                  >
                    文本预览
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={submissionView === "original"}
                    className={submissionView === "original" ? "active" : ""}
                    onClick={() => setSubmissionView("original")}
                  >
                    原件预览
                  </button>
                </div>
              )}
              {currentDetail?.submission && (
                <a
                  className="button-link"
                  href={`/api/grading/sessions/${encodeURIComponent(currentDetail.id)}/original`}
                  download
                >
                  下载原始文件
                </a>
              )}
            </div>
          </header>
          <div className="batch-review-report-body">
            {currentDetail?.submission ? (
              submissionView === "original" && supportsOriginalPreview(currentDetail.originalExtension) ? (
                <OriginalDocumentPreview
                  sessionId={currentDetail.id}
                  originalFilename={currentDetail.originalFilename}
                  originalExtension={currentDetail.originalExtension}
                />
              ) : (
                <SubmissionMarkdown sessionId={currentDetail.id}>
                  {currentDetail.submission.markdown}
                </SubmissionMarkdown>
              )
            ) : (
              <p className="muted">正在加载报告或报告尚未准备完成…</p>
            )}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div
      className="batch-review-split"
      ref={splitRef}
      style={{ gridTemplateColumns: `${reportPercent}fr 8px ${100 - reportPercent}fr` }}
    >
      <section className="batch-review-report">
        <header className="batch-review-report-header">
          <div className="batch-review-pane-heading">
            <h3>
              {submissionView === "original"
                ? "学生报告（原件预览）"
                : annotationMode
                  ? "学生报告（批注视图）"
                  : "学生报告"}
            </h3>
            {currentDetail?.submission && (
              <span className="batch-review-pane-meta">提交版本 {currentDetail.submissionVersion ?? 1}</span>
            )}
          </div>
          <div className="batch-review-report-actions">
            {currentDetail?.submission && supportsOriginalPreview(currentDetail.originalExtension) && (
              <div className="submission-view-tabs" role="tablist" aria-label="报告展示方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={submissionView === "markdown"}
                  className={submissionView === "markdown" ? "active" : ""}
                  onClick={() => setSubmissionView("markdown")}
                >
                  批注对照
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={submissionView === "original"}
                  className={submissionView === "original" ? "active" : ""}
                  onClick={() => setSubmissionView("original")}
                >
                  原件预览
                </button>
              </div>
            )}
            {currentDetail?.submission && (
              <a
                className="button-link"
                href={`/api/grading/sessions/${encodeURIComponent(currentDetail.id)}/original`}
                download
              >
                下载原始文件
              </a>
            )}
            {submissionView !== "original" && (
              <button
                type="button"
                className={annotationMode ? "active" : ""}
                onClick={() => {
                  setAnnotationMode((value) => {
                    if (value) setActiveEvidence(undefined);
                    return !value;
                  });
                }}
              >
                {annotationMode ? "退出批注" : "批注模式"}
              </button>
            )}
          </div>
        </header>
        <div className="batch-review-report-body">
          {currentDetail?.submission ? (
            submissionView === "original" && supportsOriginalPreview(currentDetail.originalExtension) ? (
              <OriginalDocumentPreview
                sessionId={currentDetail.id}
                originalFilename={currentDetail.originalFilename}
                originalExtension={currentDetail.originalExtension}
              />
            ) : annotationMode ? (
              <AnnotatedSubmissionViewer
                sessionId={currentDetail.id}
                markdown={currentDetail.submission.markdown}
                decisions={result?.result.decisions}
                allTargets={allEvidenceTargets}
                activeTarget={activeEvidence}
                onSelectTarget={(payload) => {
                  setActiveEvidence((prev) => ({ ...payload, nonce: (prev?.nonce ?? 0) + 1 }));
                }}
                onClearTarget={() => setActiveEvidence(undefined)}
              />
            ) : (
              <SubmissionMarkdown sessionId={currentDetail.id}>
                {currentDetail.submission.markdown}
              </SubmissionMarkdown>
            )
          ) : (
            <p className="muted">正在加载报告或报告尚未准备完成…</p>
          )}
        </div>
      </section>
      <div
        className="batch-review-resizer"
        role="separator"
        aria-label="调整报告与评分结果宽度"
        aria-orientation="vertical"
        aria-valuemin={25}
        aria-valuemax={75}
        aria-valuenow={Math.round(reportPercent)}
        tabIndex={0}
        onPointerDown={startResize}
        onPointerMove={resize}
        onKeyDown={(event) => {
          if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
            event.preventDefault();
            setReportPercent((value) =>
              clampBatchReviewReportPercent(value + (event.key === "ArrowLeft" ? -2 : 2)),
            );
          }
        }}
      />
      <section className="batch-review-result">
        <header>
          <div className="batch-review-pane-heading">
            <h3>评分结果与复核</h3>
            {rubricVersion !== undefined && (
              <span className="batch-review-pane-meta">评分标准 v{rubricVersion}</span>
            )}
          </div>
        </header>
        <div className="batch-review-result-body">
          {loadingSessionDetail ? (
            <p className="muted">正在加载学生评分详情…</p>
          ) : !result ? (
            <p className="muted">尚无评分结果。</p>
          ) : (
            <GradingResultReviewShell
              key={currentDetail?.id ?? selectedJob.sessionId}
              mode="batch"
              sessionId={currentDetail?.id ?? selectedJob.sessionId}
              result={result.result}
              rubric={currentDetail?.rubric}
              confirmed={Boolean(currentDetail?.confirmed)}
              confirmationMode={currentDetail?.confirmed?.confirmationMode}
              autoConfirmOverallThreshold={currentDetail?.autoConfirmOverallThreshold}
              autoConfirmMinimumThreshold={currentDetail?.autoConfirmMinimumThreshold}
              editing={Boolean(editing && currentDetail?.draft)}
              saving={busyAction === "save"}
              acknowledgedReasons={acknowledgedReasons}
              onChangeAcknowledgedReasons={setAcknowledgedReasons}
              showHeader={true}
              annotationMode={annotationMode}
              activeEvidenceKey={activeEvidence?.key}
              onSelectEvidence={(payload) => {
                setSubmissionView("markdown");
                setAnnotationMode(true);
                setActiveEvidence((prev) => ({ ...payload, nonce: (prev?.nonce ?? 0) + 1 }));
              }}
              onEditItem={
                currentDetail?.draft && !currentDetail.confirmed && !busy
                  ? (itemKey) => {
                      openEdit(itemKey);
                    }
                  : undefined
              }
              confirmedSection={
                currentDetail?.confirmed ? (
                  <section
                    className={`confirmed-badge${currentDetail.confirmed.confirmationMode === "auto" ? " is-auto-confirmed" : ""}`}
                  >
                    <div className="confirmed-badge-row">
                      <p title={`防篡改校验摘要：${currentDetail.confirmed.resultHash}`}>
                        {currentDetail.confirmed.confirmationMode === "auto"
                          ? `成绩已自动确认（整体置信度 ≥ ${Math.round((currentDetail.autoConfirmOverallThreshold ?? 0.85) * 100)}%）`
                          : "成绩已人工确认，复核记录已保存"}
                      </p>
                      <div className="preview-actions">
                        <a
                          href={`/api/grading/sessions/${encodeURIComponent(currentDetail.id)}/export.json`}
                          download
                        >
                          导出 JSON
                        </a>
                        <a
                          href={`/api/grading/sessions/${encodeURIComponent(currentDetail.id)}/export.md`}
                          download
                        >
                          导出 Markdown
                        </a>
                        <a href={withCourseQuery(`/grading?session=${currentDetail.id}`, readCourseFromUrl())}>
                          前往单份页面修订
                        </a>
                      </div>
                    </div>
                  </section>
                ) : undefined
              }
              reviewActions={
                currentDetail?.draft && !currentDetail.confirmed ? (
                  <div className="batch-review-top-actions">
                    {noteVisible ? (
                      <>
                        <label className="batch-review-note">
                          复核备注{requiresReview ? "（必填）" : "（可选）"}
                          <textarea
                            value={reviewNote}
                            onChange={(event) => setReviewNote(event.target.value)}
                            placeholder={requiresReview ? "请说明核对结果与确认依据…" : "可选：补充复核说明"}
                          />
                        </label>
                        <div className="grading-quick-note-chips" aria-label="常用复核备注快捷填入">
                          {QUICK_REVIEW_NOTES.map((preset) => (
                            <button type="button" key={preset} onClick={() => setReviewNote(preset)}>
                              {preset}
                            </button>
                          ))}
                        </div>
                      </>
                    ) : null}
                    <div className="batch-review-top-buttons">
                      <button type="button" disabled={busy} onClick={() => openEdit()}>
                        修改评分结果
                      </button>
                      {!noteVisible && (
                        <button
                          type="button"
                          className="text-button grading-optional-note-toggle"
                          onClick={() => setShowOptionalNote(true)}
                        >
                          + 添加复核备注（可选）
                        </button>
                      )}
                    </div>
                  </div>
                ) : undefined
              }
              editorSection={
                editing && currentDetail?.draft ? (
                  <>
                    <DecisionEditor
                      decisions={edited}
                      rubric={currentDetail.rubric}
                      baselineScore={result.result.score.earned}
                      focusItemKey={focusItemKey}
                      onChange={setEdited}
                    />
                    <section className="batch-review-edit-actions">
                      <label>
                        修改备注（必填）
                        <textarea
                          value={editNote}
                          onChange={(event) => setEditNote(event.target.value)}
                          placeholder="简述人工调整分数的原因…"
                        />
                      </label>
                      <div className="grading-quick-note-chips" aria-label="常用修订备注快捷填入">
                        {QUICK_EDIT_NOTES.map((preset) => (
                          <button type="button" key={preset} onClick={() => setEditNote(preset)}>
                            {preset}
                          </button>
                        ))}
                      </div>
                      <div>
                        <button type="button" onClick={closeEdit}>
                          取消修改
                        </button>
                        <button
                          className="primary-button"
                          type="button"
                          disabled={busy || !editNote.trim()}
                          onClick={() => void saveEdit()}
                        >
                          {busyAction === "save" ? "保存中…" : "保存修改"}
                        </button>
                      </div>
                    </section>
                  </>
                ) : undefined
              }
            />
          )}
        </div>
        {!currentDetail?.confirmed && !loadingSessionDetail && !editing && (
          <footer>
            {confirmBlockHint && <span className="inline-requirement-hint">{confirmBlockHint}</span>}
            <div className="batch-review-footer-buttons">
              <button
                type="button"
                disabled={busy || !selectedJob || !canRetryBatchJob(selectedJob)}
                onClick={() => void retry()}
              >
                {busyAction === "retry" ? "重试中…" : "重试"}
              </button>
              <button type="button" disabled={confirmDisabled} onClick={() => void confirm(false)}>
                {busyAction === "confirm" ? "确认中…" : "确认"}
              </button>
              <button
                className="primary-button"
                type="button"
                disabled={confirmDisabled}
                onClick={() => void confirm(true)}
              >
                {busyAction === "confirm" ? "确认中…" : "确认并继续下一份"}
              </button>
            </div>
          </footer>
        )}
      </section>
    </div>
  );
}
