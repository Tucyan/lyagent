import { useState } from "react";
import { AnnotatedSubmissionViewer } from "./AnnotatedSubmissionViewer.js";
import { OriginalDocumentPreview, supportsOriginalPreview } from "./OriginalDocumentPreview.js";
import { GradingResultOverviewStrip } from "./GradingResultReviewShell.js";
import { collectAllEvidenceTargets, type EvidenceJumpTarget } from "./grading-result-model.js";
import type { SessionDetail } from "./session-types.js";
import { ResultPreview } from "./ResultPreview.js";
import { SubmissionPreview } from "./SubmissionPreview.js";

export function useGradingPreview() {
  const [fullscreen, setFullscreen] = useState(false),
    [annotationMode, setAnnotationMode] = useState(false),
    [submissionView, setSubmissionView] = useState<"markdown" | "original">("markdown"),
    [activeEvidence, setActiveEvidence] = useState<EvidenceJumpTarget>(),
    [manualEditing, setManualEditing] = useState(false),
    [pendingExitFullscreen, setPendingExitFullscreen] = useState(false),
    [editing, setEditing] = useState(false);
  const [markdown, setMarkdown] = useState("");
  const [reviewNote, setReviewNote] = useState<{ sessionId: string; text: string }>(),
    [acknowledgedReasons, setAcknowledgedReasons] = useState<string[]>([]);
  return {
    fullscreen,
    setFullscreen,
    annotationMode,
    setAnnotationMode,
    submissionView,
    setSubmissionView,
    activeEvidence,
    setActiveEvidence,
    manualEditing,
    setManualEditing,
    pendingExitFullscreen,
    setPendingExitFullscreen,
    editing,
    setEditing,
    markdown,
    setMarkdown,
    reviewNote,
    setReviewNote,
    acknowledgedReasons,
    setAcknowledgedReasons,
  };
}

export function GradingPreview({
  preview,
  detail,
  creating,
  dualPaneFullscreen,
  reviewBusy,
  onReupload,
  requestCloseFullscreen,
  isSessionOperationBusy,
  createRevision,
  retryConversion,
  saveSubmission,
  confirm,
  saveManualReview,
}: {
  preview: ReturnType<typeof useGradingPreview>;
  detail: SessionDetail | undefined;
  creating: boolean;
  dualPaneFullscreen: boolean;
  reviewBusy: boolean;
  onReupload(): void;
  requestCloseFullscreen(): void;
  isSessionOperationBusy(key: string): boolean;
  createRevision(): Promise<void>;
  retryConversion(): Promise<void>;
  saveSubmission(): Promise<void>;
  confirm(): Promise<void>;
  saveManualReview(decisions: Record<string, unknown>, note: string): Promise<void>;
}) {
  const {
    setFullscreen,
    annotationMode,
    setAnnotationMode,
    submissionView,
    setSubmissionView,
    activeEvidence,
    setActiveEvidence,
    manualEditing,
    setManualEditing,
    pendingExitFullscreen,
    editing,
    setEditing,
    markdown,
    setMarkdown,
    reviewNote,
    setReviewNote,
    acknowledgedReasons,
    setAcknowledgedReasons,
  } = preview;
  const submissionPreview = detail ? (
    <SubmissionPreview
      detail={detail}
      editing={editing}
      markdown={markdown}
      setMarkdown={setMarkdown}
      setEditing={setEditing}
      save={saveSubmission}
      retry={retryConversion}
      reupload={onReupload}
      createRevision={createRevision}
      submissionView={submissionView}
      onChangeSubmissionView={setSubmissionView}
      operationBusy={{
        conversion: isSessionOperationBusy("conversion"),
        revision: isSessionOperationBusy("revision"),
        save: isSessionOperationBusy("save"),
      }}
    />
  ) : null;
  return (
    <aside className={`grading-preview ${dualPaneFullscreen ? "fullscreen" : ""}`} inert={pendingExitFullscreen}>
      <div className="grading-preview-toolbar">
        {dualPaneFullscreen && detail ? (
          <div className="grading-fullscreen-title">
            <span className="grading-fullscreen-mode">{annotationMode ? "批注模式" : "双栏复核"}</span>
            <strong className="grading-fullscreen-student">
              {detail.studentName}（{detail.studentNumber}）
            </strong>
            <span className="grading-fullscreen-assignment" title={detail.submissionTitle ?? detail.title}>
              {detail.submissionTitle ?? detail.title}
            </span>
          </div>
        ) : (
          <div className="grading-preview-pane-title">
            <strong>学生作业</strong>
            {detail && <span>提交版本 {detail.submissionVersion ?? 1}</span>}
          </div>
        )}
        <div className="grading-preview-toolbar-actions">
          {dualPaneFullscreen ? (
            <>
              <button
                type="button"
                className={!annotationMode ? "active" : ""}
                onClick={() => {
                  setAnnotationMode(false);
                  setActiveEvidence(undefined);
                }}
              >
                双栏对照
              </button>
              <button
                type="button"
                className={annotationMode ? "active" : ""}
                onClick={() => setAnnotationMode(true)}
              >
                批注模式
              </button>
              <button type="button" onClick={requestCloseFullscreen} disabled={reviewBusy}>
                退出全屏
              </button>
            </>
          ) : (
            <button
              type="button"
              className={detail && (detail.draft || detail.confirmed) ? "primary-button" : undefined}
              disabled={creating || !detail || (!detail.draft && !detail.confirmed)}
              title={
                !detail
                  ? "请先选择批改会话"
                  : !detail.draft && !detail.confirmed
                    ? "完成批改生成评分结果后即可进入复核"
                    : "打开全屏双栏复核工作台"
              }
              onClick={() => {
                setFullscreen(true);
                setAnnotationMode(false);
              }}
            >
              进入复核
            </button>
          )}
        </div>
      </div>
      <div className="grading-preview-body">
        {creating ? (
          <div className="grading-empty">
            <h3>正在新建会话</h3>
            <p>请完成左侧表单。创建成功后，这里会显示新报告；当前尚无新会话的成绩。</p>
          </div>
        ) : !detail ? (
          <p>选择会话后在此预览。</p>
        ) : dualPaneFullscreen ? (
          <div className="grading-fullscreen-split">
            <section className="grading-fullscreen-pane is-submission">
              <header className="grading-fullscreen-pane-header">
                <h3>
                  {submissionView === "original"
                    ? "学生作业（原件预览）"
                    : annotationMode
                      ? "学生作业（批注视图）"
                      : "学生作业"}
                </h3>
                <div className="submission-view-tabs" role="tablist" aria-label="作业展示方式">
                  <span>提交版本 {detail.submissionVersion ?? 1}</span>
                  {supportsOriginalPreview(detail.originalExtension) && (
                    <>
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
                    </>
                  )}
                </div>
              </header>
              {submissionView === "original" && supportsOriginalPreview(detail.originalExtension) ? (
                <OriginalDocumentPreview
                  sessionId={detail.id}
                  originalFilename={detail.originalFilename}
                  originalExtension={detail.originalExtension}
                />
              ) : annotationMode && !editing && detail.submission ? (
                <AnnotatedSubmissionViewer
                  sessionId={detail.id}
                  markdown={detail.submission.markdown}
                  decisions={(detail.confirmed ?? detail.draft)?.result.decisions}
                  allTargets={
                    (detail.confirmed ?? detail.draft)?.result.decisions
                      ? collectAllEvidenceTargets(
                          (detail.confirmed ?? detail.draft)!.result.decisions,
                          detail.rubric,
                        )
                      : []
                  }
                  activeTarget={activeEvidence}
                  onSelectTarget={(payload) => {
                    setActiveEvidence((prev) => ({ ...payload, nonce: (prev?.nonce ?? 0) + 1 }));
                  }}
                  onClearTarget={() => setActiveEvidence(undefined)}
                />
              ) : (
                submissionPreview
              )}
            </section>
            <section className="grading-fullscreen-pane is-result">
              <header className="grading-fullscreen-pane-header">
                <h3>评分结果与复核</h3>
                <span>评分标准 v{detail.rubricVersion}</span>
              </header>
              <ResultPreview
                key={`${detail.id}:${detail.confirmed ? "confirmed" : "draft"}:${(detail.confirmed ?? detail.draft)?.version ?? ""}`}
                detail={detail}
                reviewNote={reviewNote?.sessionId === detail.id ? reviewNote.text : ""}
                setReviewNote={(text) => setReviewNote({ sessionId: detail.id, text })}
                acknowledgedReasons={acknowledgedReasons}
                setAcknowledgedReasons={setAcknowledgedReasons}
                manual={manualEditing}
                setManual={setManualEditing}
                confirm={confirm}
                createRevision={createRevision}
                save={saveManualReview}
                operationBusy={{
                  confirm: isSessionOperationBusy("confirm"),
                  revision: isSessionOperationBusy("revision"),
                  save: isSessionOperationBusy("save-review"),
                }}
                annotationMode={annotationMode}
                activeEvidenceKey={activeEvidence?.key}
                onSelectEvidence={(payload) => {
                  setSubmissionView("markdown");
                  setAnnotationMode(true);
                  setActiveEvidence((prev) => ({ ...payload, nonce: (prev?.nonce ?? 0) + 1 }));
                }}
              />
            </section>
          </div>
        ) : (
          <div className="grading-single-pane-stack">
            {(detail.confirmed || detail.draft) && (
              <GradingResultOverviewStrip
                mode="single"
                sessionId={detail.id}
                result={(detail.confirmed ?? detail.draft)!.result}
                confirmed={Boolean(detail.confirmed)}
                confirmationMode={detail.confirmed?.confirmationMode}
                autoConfirmOverallThreshold={detail.autoConfirmOverallThreshold}
                autoConfirmMinimumThreshold={detail.autoConfirmMinimumThreshold}
                extraActions={
                  detail.confirmed ? (
                    <button
                      type="button"
                      disabled={isSessionOperationBusy("revision")}
                      onClick={() => void createRevision()}
                    >
                      {isSessionOperationBusy("revision") ? "正在创建…" : "创建副本重批"}
                    </button>
                  ) : undefined
                }
              />
            )}
            {submissionPreview}
          </div>
        )}
      </div>
    </aside>
  );
}
