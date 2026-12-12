import { useKnowledgeWorkspace } from "../components/knowledge/useKnowledgeWorkspace.js";
import { knowledgeRequest as api } from "../components/knowledge/knowledge-requests.js";
import { useEffect, useMemo, useState } from "react";
import { ConfirmDialog, PromptDialog } from "../components/ConfirmDialog.js";
import { RichMarkdown } from "../components/RichMarkdown.js";
import { useToast } from "../components/ToastProvider.js";
import { KnowledgeDocumentTree } from "../components/knowledge/KnowledgeDocumentTree.js";
import { KnowledgeDraftWorkspace } from "../components/knowledge/KnowledgeDraftWorkspace.js";
import { KnowledgeHeader } from "../components/knowledge/KnowledgeHeader.js";
import { KnowledgeOnboarding } from "../components/knowledge/KnowledgeOnboarding.js";
import { MaterialAddModal, type MaterialAddTab } from "../components/knowledge/MaterialAddModal.js";
import { StudentSyncModal } from "../components/knowledge/StudentSyncModal.js";
import { VersionHistoryDrawer } from "../components/knowledge/VersionHistoryDrawer.js";
import { formatKnowledgeDate, type ConverterStatus, type DraftViewMode, type TreeEntry } from "../components/knowledge/types.js";
import { apiFetch } from "../lib/api.js";
import { withCourseQuery } from "../lib/course-context.js";
import { previewRepeatsTitle, type ImportStrategyMode } from "./knowledge-library-model.js";

const DRAFT_VIEW_MODE_KEY = "knowledge-draft-view-mode";
const TREE_COLLAPSED_KEY = "knowledge-tree-collapsed";

function readSavedDraftViewMode(): DraftViewMode {
  try {
    const saved = window.localStorage.getItem(DRAFT_VIEW_MODE_KEY);
    if (saved === "split" || saved === "preview" || saved === "edit") return saved;
  } catch {
    // ignore storage failures
  }
  return "split";
}

function readSavedTreeCollapsed(): boolean {
  try {
    return window.localStorage.getItem(TREE_COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

export function KnowledgeLibraryPage() {
  const toast = useToast();
  const {
    courseId, currentCourse, view, setView, busy, setBusy,
    bannerMessage, bannerKind, clearBanner, showError,
    treeQuery, setTreeQuery, confirmState, setConfirmState, promptState, setPromptState,
    directoryInput, appendInput, upload,
    drafts, currentImport, draft, draftPath, draftContent, setDraftContent, dirty,
    handleSelectDraftEntry, handleSwitchDraft, saveDraft, performDeleteCurrentDraft,
    editTree, performEditTree, rerun, publish, justPublished, setJustPublished,
    historyOpen, setHistoryOpen, releases, selectedReleaseId, selectedRelease,
    activeReleaseId, activeRelease, releaseTree, releasePath, releaseContent, releaseTitle,
    createRevision, openRelease, activate, handleSelectReleaseEntry,
  } = useKnowledgeWorkspace();
  const [draftViewMode, setDraftViewMode] = useState<DraftViewMode>(readSavedDraftViewMode);
  const [treeCollapsed, setTreeCollapsed] = useState<boolean>(readSavedTreeCollapsed);

  const [converterStatus, setConverterStatus] = useState<ConverterStatus>("unknown");

  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addModalTab, setAddModalTab] = useState<MaterialAddTab>("files");
  const [newDocName, setNewDocName] = useState("");
  const [newDocContent, setNewDocContent] = useState("");
  const [dragOver, setDragOver] = useState(false);

  const [syncDialogOpen, setSyncDialogOpen] = useState(false);
  const [syncConfigured, setSyncConfigured] = useState(false);
  const [syncServerUrl, setSyncServerUrl] = useState("");
  const [syncTokenInput, setSyncTokenInput] = useState("");
  const [syncCsrfToken, setSyncCsrfToken] = useState("");

  const hasDraft = Boolean(draft && currentImport);
  const isOnboarding = Boolean(courseId && !selectedRelease && !hasDraft);
  const isViewingHistory = Boolean(selectedRelease && activeReleaseId && selectedRelease.id !== activeReleaseId);

  const draftDirectories = useMemo(() => {
    const dirs = new Set<string>();
    for (const entry of draft?.tree ?? []) {
      const dir = entry.path.split("/").slice(0, -1).join("/");
      if (dir) dirs.add(dir);
    }
    return [...dirs].sort();
  }, [draft]);

  const existingPathsForAppend = useMemo(() => {
    if (draft?.tree) return draft.tree.map((entry) => entry.path);
    if (activeRelease && selectedReleaseId === activeRelease.id) return releaseTree.map((entry) => entry.path);
    return [];
  }, [draft, activeRelease, selectedReleaseId, releaseTree]);

  const updateDraftViewMode = (mode: DraftViewMode) => {
    setDraftViewMode(mode);
    try {
      window.localStorage.setItem(DRAFT_VIEW_MODE_KEY, mode);
    } catch {
      // ignore storage errors
    }
  };

  const toggleTreeCollapsed = () => {
    setTreeCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(TREE_COLLAPSED_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const refreshStudentSync = async () => {
    try {
      const res = await apiFetch("/api/system/student-sync", { cache: "no-store" });
      const csrf = res.headers.get("x-csrf-token") ?? "";
      if (csrf) setSyncCsrfToken(csrf);
      if (res.ok) {
        const data = (await res.json()) as { configured: boolean; serverUrl?: string };
        setSyncConfigured(data.configured);
        if (data.serverUrl) setSyncServerUrl(data.serverUrl);
      }
    } catch {
      // ignore when sync endpoint is not active
    }
  };

  useEffect(() => {
    void refreshStudentSync();
    let cancelled = false;
    void apiFetch("/api/system/runtime", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { converter?: { status?: string } } | null) => {
        if (cancelled || !data?.converter?.status) return;
        setConverterStatus(data.converter.status === "ready" ? "ready" : "unavailable");
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const saveStudentSyncSettings = async () => {
    try {
      setBusy(true);
      let csrf = syncCsrfToken;
      if (!csrf) {
        const res = await apiFetch("/api/system/student-sync", { cache: "no-store" });
        csrf = res.headers.get("x-csrf-token") ?? "";
      }
      await api("/api/system/student-sync", {
        method: "PUT",
        headers: csrf ? { "x-csrf-token": csrf } : {},
        body: JSON.stringify({
          serverUrl: syncServerUrl.trim(),
          ...(syncTokenInput.trim() ? { syncToken: syncTokenInput.trim() } : {}),
        }),
      });
      setSyncTokenInput("");
      setSyncConfigured(true);
      setSyncDialogOpen(false);
      clearBanner();
      toast.success("学生端同步配置已保存");
    } catch (error) {
      showError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const pushToStudentServer = async () => {
    if (!courseId || !activeReleaseId) return;
    if (!syncConfigured) {
      setSyncDialogOpen(true);
      return;
    }
    try {
      setBusy(true);
      const res = await api<{ deduplicated: boolean }>(`/api/courses/${encodeURIComponent(courseId)}/sync-to-student`, {
        method: "POST",
      });
      clearBanner();
      toast.success(res.deduplicated ? "学生端已是当前最新资料版本" : "已成功同步当前课程资料到学生端服务器");
    } catch (error) {
      showError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const openAddModal = (tab: MaterialAddTab = "files") => {
    setAddModalTab(tab);
    setAddModalOpen(true);
  };

  const submitNewDoc = async (strategy: ImportStrategyMode): Promise<boolean> => {
    if (!courseId || busy) return false;
    const rawName = newDocName.trim();
    if (!rawName) return false;
    const filename = /\.(?:md|markdown)$/i.test(rawName) ? rawName : `${rawName}.md`;
    const body = newDocContent.trim() ? newDocContent : `# ${rawName.replace(/\.(?:md|markdown)$/i, "")}\n\n`;
    const imported = await upload([new File([body], filename, { type: "text/markdown" })], strategy);
    if (imported) {
      setNewDocName("");
      setNewDocContent("");
      return true;
    }
    return false;
  };

  return (
    <div
      className={`knowledge-page kl-page${dragOver ? " is-drag-over" : ""}`}
      onDragOver={(event) => {
        if (!courseId || busy) return;
        if (event.dataTransfer?.types.includes("Files")) {
          event.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target || !event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={(event) => {
        setDragOver(false);
        if (!courseId || busy) return;
        if (event.dataTransfer?.files?.length) {
          event.preventDefault();
          void upload(event.dataTransfer.files, "auto");
        }
      }}
    >
      <KnowledgeHeader
        course={currentCourse}
        courseId={courseId}
        activeRelease={activeRelease}
        releaseDocCount={releaseTree.length}
        releaseCount={releases.length}
        draftCount={drafts.length}
        hasDraft={hasDraft}
        view={view}
        isOnboarding={isOnboarding}
        busy={busy}
        syncConfigured={syncConfigured}
        onOpenAddModal={openAddModal}
        onStartRevision={() => void createRevision(activeReleaseId)}
        onSwitchToDraft={() => {
          setTreeQuery("");
          setView("draft");
        }}
        onOpenHistory={() => setHistoryOpen(true)}
        onPushToStudent={() => void pushToStudentServer()}
        onOpenSyncSettings={() => {
          void refreshStudentSync();
          setSyncDialogOpen(true);
        }}
      />

      <input
        ref={directoryInput}
        className="visually-hidden"
        type="file"
        multiple
        accept=".md,.markdown,.txt,.docx,.pdf,text/markdown,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => void upload(event.target.files, "auto")}
      />
      <input
        ref={appendInput}
        className="visually-hidden"
        type="file"
        multiple
        accept=".md,.markdown,.txt,.docx,.pdf,text/markdown,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => void upload(event.target.files, "append-draft")}
      />

      {bannerMessage && (
        <div
          className={`knowledge-notice kl-banner ${bannerKind}`}
          role={bannerKind === "error" ? "alert" : "status"}
        >
          {busy && bannerKind === "info" && <span className="busy-dot" aria-hidden="true" />}
          <span>{bannerMessage}</span>
          {!busy && (
            <button type="button" className="kl-banner-close" aria-label="关闭提示" onClick={clearBanner}>×</button>
          )}
        </div>
      )}

      {justPublished && view === "current" && !isViewingHistory && (
        <div className="kl-post-publish-banner" role="status">
          <div className="kl-post-publish-text">
            <strong>✓ 已发布并生效 {justPublished.versionLabel}（共 {justPublished.docCount} 篇讲义）</strong>
            <span>新建的课程答疑将立即基于这套资料作答。</span>
          </div>
          <div className="kl-post-publish-actions">
            <a className="primary-button kl-link-button" href={withCourseQuery("/qa", courseId)}>
              前往课程答疑测试 →
            </a>
            <button type="button" onClick={() => void pushToStudentServer()} disabled={busy}>
              {syncConfigured ? "同步到学生端" : "配置学生端同步"}
            </button>
            <button
              type="button"
              className="kl-banner-close"
              aria-label="关闭发布提示"
              onClick={() => setJustPublished(undefined)}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {!courseId ? (
        <section className="knowledge-workspace kl-workspace">
          <div className="knowledge-empty prominent">
            <h2>还没有课程</h2>
            <p>请先在课程总览创建课程，再回到这里导入资料并发布。</p>
            <a className="primary-button kl-link-button" href="/">前往课程总览创建课程</a>
          </div>
        </section>
      ) : isOnboarding ? (
        <KnowledgeOnboarding
          courseName={currentCourse?.name}
          busy={busy}
          converterStatus={converterStatus}
          onPickFiles={() => directoryInput.current?.click()}
          onOpenNewDoc={() => openAddModal("create")}
        />
      ) : view === "draft" && draft && currentImport ? (
        <KnowledgeDraftWorkspace
          draft={draft}
          currentImport={currentImport}
          drafts={drafts}
          releases={releases}
          activeRelease={activeRelease}
          draftPath={draftPath}
          draftContent={draftContent}
          dirty={dirty}
          busy={busy}
          treeQuery={treeQuery}
          treeCollapsed={treeCollapsed}
          viewMode={draftViewMode}
          onToggleTreeCollapse={toggleTreeCollapsed}
          onViewModeChange={updateDraftViewMode}
          onTreeQueryChange={setTreeQuery}
          onSelectEntry={handleSelectDraftEntry}
          onDraftContentChange={setDraftContent}
          onSaveDraft={() => void saveDraft()}
          onPublish={publish}
          onViewCurrentRelease={() => {
            setTreeQuery("");
            setView("current");
          }}
          onSwitchDraft={handleSwitchDraft}
          onAddFiles={() => appendInput.current?.click()}
          onNewDocument={() => openAddModal("create")}
          onRerun={rerun}
          onDeleteDraft={() =>
            setConfirmState({
              title: "删除当前修订草稿？",
              description: `确定要放弃并删除当前草稿（共 ${draft.tree.length} 篇资料）吗？此操作不可撤销，但不会影响已发布的正式版本。`,
              confirmLabel: "删除草稿",
              tone: "danger",
              onConfirm: performDeleteCurrentDraft,
            })
          }
          onRenameEntry={(entry: TreeEntry) =>
            setPromptState({
              title: "重命名文件",
              label: "新文件名",
              description: "文件名必须以 .md 结尾。",
              value: entry.path.split("/").at(-1) ?? "",
              placeholder: "例如：lecture-01.md",
              onConfirm: (name) => editTree({ type: "rename", path: entry.path, name: name.trim() }),
            })
          }
          onMoveEntry={(entry: TreeEntry) =>
            setPromptState({
              title: "移动文件到其他目录",
              label: "目标目录",
              description: "可从已有目录中选择，或输入新的相对目录路径；留空则移回根目录。",
              value: entry.path.split("/").slice(0, -1).join("/"),
              placeholder: "例如：chapters/week1",
              suggestions: draftDirectories,
              onConfirm: (directory) => editTree({ type: "move", path: entry.path, directory: directory.trim() }),
            })
          }
          onDeleteEntry={(entry: TreeEntry) =>
            setConfirmState({
              title: "从草稿中删除文件？",
              description: `确定要从当前修订草稿移除“${entry.title}”（${entry.path}）吗？此操作仅影响当前草稿。${dirty && entry.path === draftPath ? "此文件未保存的修改也会丢失。" : ""}`,
              confirmLabel: "删除文件",
              tone: "danger",
              onConfirm: () => void performEditTree({ type: "delete", path: entry.path }),
            })
          }
        />
      ) : (
        <section className="knowledge-workspace kl-workspace" aria-label="生效资料浏览区">
          {selectedRelease && isViewingHistory && (
            <div className="kl-history-banner" role="status">
              <div>
                <span className="release-badge history">历史版本 · 只读</span>
                <strong>正在查看 {selectedRelease.versionLabel}</strong>
                <span>（发布于 {formatKnowledgeDate(selectedRelease.createdAt)}）</span>
              </div>
              <div className="kl-history-banner-actions">
                <button
                  type="button"
                  onClick={() => void openRelease(activeReleaseId)}
                  disabled={busy}
                >
                  返回当前生效版
                </button>
                <button
                  type="button"
                  onClick={() => void createRevision(selectedRelease.id)}
                  disabled={busy}
                >
                  基于此版修订
                </button>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => activate(selectedRelease.id)}
                  disabled={busy}
                >
                  恢复为当前版本
                </button>
              </div>
            </div>
          )}

          {selectedRelease ? (
            <div className={`knowledge-browser kl-browser${treeCollapsed ? " is-tree-collapsed" : ""}`}>
              <KnowledgeDocumentTree
                entries={releaseTree}
                selectedPath={releasePath}
                query={treeQuery}
                editable={false}
                busy={busy}
                collapsed={treeCollapsed}
                onToggleCollapse={toggleTreeCollapsed}
                onQueryChange={setTreeQuery}
                  onSelect={handleSelectReleaseEntry}
              />
              <article className="document-preview kl-reader-pane">
                <div className="document-heading">
                  <div>
                    <span>{isViewingHistory ? `历史快照 · ${selectedRelease.versionLabel}` : `生效讲义 · ${selectedRelease.versionLabel}`}</span>
                    {!previewRepeatsTitle(releaseContent, releaseTitle) && (
                      <h2>{releaseTitle ?? "选择一篇资料"}</h2>
                    )}
                  </div>
                  <code title={releasePath}>{releasePath}</code>
                </div>
                {releaseContent ? (
                  <RichMarkdown>{releaseContent}</RichMarkdown>
                ) : (
                  <div className="knowledge-empty">
                    <h3>选择左侧资料开始预览</h3>
                    <p>已发布版本为不可变快照。如需增补或修改，点击右上角「+ 添加资料」或「编辑现有资料」。</p>
                  </div>
                )}
              </article>
            </div>
          ) : (
            <KnowledgeOnboarding
              courseName={currentCourse?.name}
              busy={busy}
              converterStatus={converterStatus}
              onPickFiles={() => directoryInput.current?.click()}
              onOpenNewDoc={() => openAddModal("create")}
            />
          )}
        </section>
      )}

      <VersionHistoryDrawer
        open={historyOpen}
        releases={releases}
        activeReleaseId={activeReleaseId}
        selectedReleaseId={selectedReleaseId}
        busy={busy}
        onPreview={(releaseId) => void openRelease(releaseId)}
        onActivate={activate}
        onCreateRevision={(releaseId) => void createRevision(releaseId)}
        onClose={() => setHistoryOpen(false)}
      />

      <MaterialAddModal
        open={addModalOpen}
        initialTab={addModalTab}
        busy={busy}
        hasActiveRelease={Boolean(activeRelease)}
        hasDraft={hasDraft}
        activeVersionLabel={activeRelease?.versionLabel}
        draftVersion={draft?.version}
        existingPathsForAppend={existingPathsForAppend}
        converterStatus={converterStatus}
        newDocName={newDocName}
        newDocContent={newDocContent}
        onNewDocNameChange={setNewDocName}
        onNewDocContentChange={setNewDocContent}
        onSubmitFiles={async (files, strategy) => Boolean(await upload(files, strategy))}
        onSubmitNewDoc={submitNewDoc}
        onClose={() => setAddModalOpen(false)}
      />

      <StudentSyncModal
        open={syncDialogOpen}
        busy={busy}
        configured={syncConfigured}
        serverUrl={syncServerUrl}
        tokenInput={syncTokenInput}
        onServerUrlChange={setSyncServerUrl}
        onTokenInputChange={setSyncTokenInput}
        onSave={() => void saveStudentSyncSettings()}
        onClose={() => setSyncDialogOpen(false)}
      />

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title ?? ""}
        description={confirmState?.description ?? ""}
        details={confirmState?.details}
        confirmLabel={confirmState?.confirmLabel}
        tone={confirmState?.tone}
        busy={busy}
        onConfirm={() => {
          const action = confirmState?.onConfirm;
          setConfirmState(undefined);
          if (action) void action();
        }}
        onCancel={() => setConfirmState(undefined)}
      />

      <PromptDialog
        open={Boolean(promptState)}
        title={promptState?.title ?? ""}
        label={promptState?.label ?? ""}
        description={promptState?.description}
        value={promptState?.value ?? ""}
        placeholder={promptState?.placeholder}
        suggestions={promptState?.suggestions}
        busy={busy}
        error={promptState?.error}
        onChange={(value) => setPromptState((current) => (current ? { ...current, value, error: undefined } : current))}
        onConfirm={() => {
          const action = promptState?.onConfirm;
          const val = promptState?.value ?? "";
          if (!action) {
            setPromptState(undefined);
            return;
          }
          void Promise.resolve(action(val)).then((shouldClose) => {
            if (shouldClose !== false) setPromptState(undefined);
          });
        }}
        onCancel={() => setPromptState(undefined)}
      />
    </div>
  );
}
