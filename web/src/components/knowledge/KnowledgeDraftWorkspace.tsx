import { useEffect, useMemo, useRef, useState } from "react";
import { KnowledgeMarkdown } from "./KnowledgeMarkdown.js";
import { previewRepeatsTitle, summarizeSlideImageDraft } from "../../pages/knowledge-library-model.js";
import { KnowledgeDocumentTree } from "./KnowledgeDocumentTree";
import type {
  Draft,
  DraftViewMode,
  ImportSummary,
  NumberedRelease,
  TreeEntry,
} from "./types";

interface KnowledgeDraftWorkspaceProps {
  courseId: string;
  draft: Draft;
  currentImport: ImportSummary;
  drafts: ImportSummary[];
  releases: NumberedRelease[];
  activeRelease?: NumberedRelease;
  draftPath: string;
  draftContent: string;
  dirty: boolean;
  busy: boolean;
  treeQuery: string;
  treeCollapsed: boolean;
  viewMode: DraftViewMode;
  onToggleTreeCollapse: () => void;
  onViewModeChange: (mode: DraftViewMode) => void;
  onTreeQueryChange: (value: string) => void;
  onSelectEntry: (path: string) => void;
  onDraftContentChange: (value: string) => void;
  onSaveDraft: () => void;
  onPublish: () => void;
  onViewCurrentRelease: () => void;
  onSwitchDraft: (draftId: string) => void;
  onAddFiles: () => void;
  onNewDocument: () => void;
  onRerun: () => void;
  onDeleteDraft: () => void;
  onRenameEntry: (entry: TreeEntry) => void;
  onMoveEntry: (entry: TreeEntry) => void;
  onDeleteEntry: (entry: TreeEntry) => void;
}

export function KnowledgeDraftWorkspace({
  courseId,
  draft,
  currentImport,
  drafts,
  releases,
  activeRelease,
  draftPath,
  draftContent,
  dirty,
  busy,
  treeQuery,
  treeCollapsed,
  viewMode,
  onToggleTreeCollapse,
  onViewModeChange,
  onTreeQueryChange,
  onSelectEntry,
  onDraftContentChange,
  onSaveDraft,
  onPublish,
  onViewCurrentRelease,
  onSwitchDraft,
  onAddFiles,
  onNewDocument,
  onRerun,
  onDeleteDraft,
  onRenameEntry,
  onMoveEntry,
  onDeleteEntry,
}: KnowledgeDraftWorkspaceProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);

  const baseReleaseLabel = currentImport.baseReleaseId
    ? releases.find((release) => release.id === currentImport.baseReleaseId)?.versionLabel ?? "历史版本"
    : undefined;
  const draftTitle = draft.tree.find((entry) => entry.path === draftPath)?.title;
  const slideImageNotice = useMemo(
    () => (draftPath ? summarizeSlideImageDraft(draftContent) : undefined),
    [draftPath, draftContent],
  );

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(event.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

  return (
    <section className="knowledge-workspace kl-workspace is-draft" aria-label="修订草稿工作区">
      <div className="kl-draft-bar">
        <div className="kl-draft-bar-left">
          <div className="kl-draft-stepper" aria-label="资料发布进度">
            <span className="kl-mini-step is-done">① 已准备 {draft.tree.length} 篇</span>
            <span className="kl-mini-sep" aria-hidden="true">›</span>
            <span className="kl-mini-step is-current">② 核对与微调</span>
            <span className="kl-mini-sep" aria-hidden="true">›</span>
            <span className="kl-mini-step">③ 发布生效</span>
          </div>
          <p className="kl-draft-meta">
            <span className="release-badge draft">待发布草稿</span>
            <span>
              {baseReleaseLabel ? `基于 ${baseReleaseLabel} 修订` : "首次导入资料"}
              {" · "}
              {activeRelease ? `修改不影响当前线上 ${activeRelease.versionLabel} 答疑` : "发布后即可用于课程答疑"}
            </span>
          </p>
        </div>

        <div className="kl-draft-bar-actions">
          {activeRelease && (
            <button
              type="button"
              className="kl-ghost-button"
              onClick={onViewCurrentRelease}
              disabled={busy}
            >
              查看线上版 ({activeRelease.versionLabel})
            </button>
          )}

          {drafts.length > 1 && (
            <select
              aria-label="切换修订草稿"
              className="kl-draft-select"
              value={currentImport.id}
              onChange={(event) => onSwitchDraft(event.target.value)}
            >
              {drafts.map((item, index) => (
                <option key={item.id} value={item.id}>
                  草稿 {drafts.length - index}
                  {item.baseReleaseId
                    ? ` · 基于 ${releases.find((release) => release.id === item.baseReleaseId)?.versionLabel ?? "历史版本"}`
                    : " · 新导入"}
                </option>
              ))}
            </select>
          )}

          <div className="kl-more-menu-wrap" ref={moreRef}>
            <button
              type="button"
              className="kl-ghost-button"
              aria-expanded={moreOpen}
              aria-haspopup="menu"
              onClick={() => setMoreOpen((open) => !open)}
              disabled={busy}
            >
              草稿选项 ▾
            </button>
            {moreOpen && (
              <div className="kl-dropdown-menu kl-dropdown-wide" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    setMoreOpen(false);
                    onRerun();
                  }}
                >
                  <strong>AI 重新整理目录</strong>
                  <small>基于当前已保存正文重新规划目录，会重置手动目录调整</small>
                </button>
                <div className="kl-dropdown-divider" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="danger"
                  disabled={busy}
                  onClick={() => {
                    setMoreOpen(false);
                    onDeleteDraft();
                  }}
                >
                  <strong>删除草稿</strong>
                  <small>放弃本次未发布的修改，不影响已发布版本</small>
                </button>
              </div>
            )}
          </div>

          <button
            className="primary-button"
            type="button"
            onClick={onPublish}
            disabled={busy}
          >
            发布并生效
          </button>
        </div>
      </div>

      <div className={`knowledge-browser draft-browser kl-browser${treeCollapsed ? " is-tree-collapsed" : ""}`}>
        <KnowledgeDocumentTree
          entries={draft.tree}
          selectedPath={draftPath}
          query={treeQuery}
          editable={true}
          busy={busy}
          collapsed={treeCollapsed}
          onToggleCollapse={onToggleTreeCollapse}
          onQueryChange={onTreeQueryChange}
          onSelect={onSelectEntry}
          onAddFiles={onAddFiles}
          onNewDocument={onNewDocument}
          onRename={onRenameEntry}
          onMove={onMoveEntry}
          onDelete={onDeleteEntry}
        />

        <div className="document-workspace kl-editor-pane">
          <div className="draft-file-toolbar kl-file-bar">
            <div className="kl-file-bar-title">
              <strong title={draftPath}>{draftPath || "选择左侧一篇资料"}</strong>
              <span className={dirty ? "save-state dirty" : "save-state"}>
                {dirty ? "有未保存修改" : "已保存"}
              </span>
            </div>

            <div className="kl-file-bar-controls">
              <div className="kl-segmented" role="group" aria-label="编辑与预览视图切换">
                <button
                  type="button"
                  className={viewMode === "split" ? "active" : ""}
                  aria-pressed={viewMode === "split"}
                  onClick={() => onViewModeChange("split")}
                >
                  对照
                </button>
                <button
                  type="button"
                  className={viewMode === "preview" ? "active" : ""}
                  aria-pressed={viewMode === "preview"}
                  onClick={() => onViewModeChange("preview")}
                >
                  仅预览
                </button>
                <button
                  type="button"
                  className={viewMode === "edit" ? "active" : ""}
                  aria-pressed={viewMode === "edit"}
                  onClick={() => onViewModeChange("edit")}
                >
                  仅源码
                </button>
              </div>

              <button
                type="button"
                onClick={onSaveDraft}
                disabled={!dirty || busy}
                title="保存当前文档修改（快捷键 Ctrl+S）"
              >
                保存修改
              </button>
            </div>
          </div>

          {draftPath && slideImageNotice && slideImageNotice.slideImageCount > 0 && (
            <p
              className={`kl-slide-draft-hint${slideImageNotice.lowText ? " is-warning" : ""}`}
              role="status"
            >
              {slideImageNotice.lowText
                ? `本篇含 ${slideImageNotice.slideImageCount} 张幻灯片附图且正文文字较少：课程答疑与学生端不读取图片内容，请将图中关键要点补写进正文后再发布。`
                : `本篇含 ${slideImageNotice.slideImageCount} 张幻灯片附图${viewMode === "edit" ? "" : "（点击预览图可放大）"}：图片仅供教师核对，答疑与学生端不传输图片字节，如需用于答疑请将图中要点写入正文。`}
            </p>
          )}

          {draftPath ? (
            <div className={`draft-editor-grid kl-editor-grid mode-${viewMode}`}>
              {viewMode !== "preview" && (
                <label className="kl-source-column">
                  <span className="kl-pane-label">Markdown 源文</span>
                  <textarea
                    value={draftContent}
                    onChange={(event) => onDraftContentChange(event.target.value)}
                    onKeyDown={(event) => {
                      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                        event.preventDefault();
                        if (dirty && !busy) onSaveDraft();
                      }
                    }}
                    spellCheck={false}
                    aria-label="Markdown 源文"
                  />
                </label>
              )}
              {viewMode !== "edit" && (
                <article className="document-preview kl-preview-column">
                  <div className="document-heading">
                    <div>
                      <span>实时预览</span>
                      {!previewRepeatsTitle(draftContent, draftTitle) && <h2>{draftTitle}</h2>}
                    </div>
                  </div>
                  <KnowledgeMarkdown courseId={courseId}>{draftContent}</KnowledgeMarkdown>
                </article>
              )}
            </div>
          ) : (
            <div className="knowledge-empty">
              <h3>选择左侧一篇讲义开始核对或编辑</h3>
              <p>核对无误后，点击右上角「发布并生效」即可启用。</p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
