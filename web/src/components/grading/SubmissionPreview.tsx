import { SubmissionMarkdown } from "./SubmissionMarkdown.js";
import { OriginalDocumentPreview, supportsOriginalPreview } from "./OriginalDocumentPreview.js";
import { conversionPresentation } from "../../pages/grading-page-model.js";
import type { SessionDetail } from "./session-types.js";

export function SubmissionPreview({
  detail,
  editing,
  markdown,
  setMarkdown,
  setEditing,
  save,
  retry,
  reupload,
  createRevision,
  submissionView,
  onChangeSubmissionView,
  operationBusy,
}: {
  detail: SessionDetail;
  editing: boolean;
  markdown: string;
  setMarkdown(value: string): void;
  setEditing(value: boolean): void;
  save(): Promise<void>;
  retry(): Promise<void>;
  reupload(): void;
  createRevision(): Promise<void>;
  submissionView: "markdown" | "original";
  onChangeSubmissionView(view: "markdown" | "original"): void;
  operationBusy: {
    conversion: boolean;
    revision: boolean;
    save: boolean;
  };
}) {
  if (!detail.submission) {
    const presentation = conversionPresentation(detail)!;
    return (
      <div className={`grading-empty conversion-state ${presentation.tone}`}>
        <h3>{presentation.title}</h3>
        <p>{presentation.message}</p>
        <p>原始作业已保存在受控工作区；转换完成前不会开始评分或作业命名。</p>
        {detail.conversionAttemptCount > 0 && (
          <p>已尝试 {detail.conversionAttemptCount} 次</p>
        )}
        <div className="conversion-actions">
          {presentation.canRetry && (
            <button
              type="button"
              disabled={operationBusy.conversion}
              onClick={() => void retry()}
            >
              {operationBusy.conversion ? "正在重试…" : "立即重试"}
            </button>
          )}
          {presentation.canReupload && (
            <button type="button" className="secondary" onClick={reupload}>
              重新上传文件
            </button>
          )}
        </div>
        {presentation.canReupload && (
          <small>重新上传会创建新会话，不会覆盖本会话的原始文件。</small>
        )}
      </div>
    );
  }
  const canPreviewOriginal = supportsOriginalPreview(detail.originalExtension);
  const showingOriginal = canPreviewOriginal && submissionView === "original" && !editing;
  return (
    <div className="submission-document">
      <div className="preview-actions">
        <span>提交版本 {detail.submissionVersion}</span>
        {canPreviewOriginal && !editing && (
          <div className="submission-view-tabs" role="tablist" aria-label="作业展示方式">
            <button
              type="button"
              role="tab"
              aria-selected={!showingOriginal}
              className={!showingOriginal ? "active" : ""}
              onClick={() => onChangeSubmissionView("markdown")}
            >
              批注对照
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={showingOriginal}
              className={showingOriginal ? "active" : ""}
              onClick={() => onChangeSubmissionView("original")}
            >
              原件预览
            </button>
          </div>
        )}
        <a
          className="button-link"
          href={`/api/grading/sessions/${encodeURIComponent(detail.id)}/original`}
          download
        >
          下载原始文件
        </a>
        {detail.submission.locked ? (
          <button
            type="button"
            disabled={operationBusy.revision}
            onClick={() => void createRevision()}
          >
            {operationBusy.revision ? "正在创建…" : "创建副本以编辑"}
          </button>
        ) : editing ? (
          <>
            <button onClick={() => setEditing(false)}>取消</button>
            <button
              disabled={operationBusy.save}
              onClick={() => void save()}
            >
              {operationBusy.save ? "正在保存…" : "保存修订"}
            </button>
          </>
        ) : (
          <button onClick={() => { onChangeSubmissionView("markdown"); setEditing(true); }}>编辑 Markdown</button>
        )}
      </div>
      {editing ? (
        <textarea
          value={markdown}
          onChange={(event) => setMarkdown(event.target.value)}
        />
      ) : showingOriginal ? (
        <OriginalDocumentPreview
          sessionId={detail.id}
          originalFilename={detail.originalFilename}
          originalExtension={detail.originalExtension}
        />
      ) : (
        <SubmissionMarkdown sessionId={detail.id}>
          {detail.submission.markdown}
        </SubmissionMarkdown>
      )}
    </div>
  );
}
