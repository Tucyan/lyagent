import { useRubricDesigner } from "../components/rubric/useRubricDesigner.js";
import { RubricDesignPanel } from "../components/rubric/RubricDesignPanel.js";
import { RubricPreviewPanel } from "../components/rubric/RubricPreviewPanel.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { withCourseQuery } from "../lib/course-context.js";
import { rubricDeleteWarning } from "./rubric-page-model.js";

export function RubricPage() {
  const {
    design,
    preview,
    page: {
      notice,
      sidebarCollapsed,
      setSidebarCollapsed,
      workspaceStyle,
      narrowRubricWorkspace,
      assignments,
      courseId,
      startFreshStepOne,
      sessionQuery,
      setSessionQuery,
      selectedAssignmentId,
      submitting,
      deleting,
      setAssignmentToDelete,
      setDeleteError,
      assignment,
      splitRef,
      dragging,
      setDragging,
      assignmentToDelete,
      deleteError,
      deleteAssignment,
    },
  } = useRubricDesigner();
  return (
    <div className="rubric-page">
      <header className="rubric-page-header">
        <div className="rubric-header-title">
          <h1>评分量表设计</h1>
          <span className="rubric-header-notice">{notice}</span>
        </div>
        {sidebarCollapsed && (
          <button
            className="rubric-session-toggle"
            type="button"
            onClick={() => setSidebarCollapsed(false)}
            aria-controls="rubric-session-list"
            aria-expanded={false}
          >
            展开会话
          </button>
        )}
      </header>
      <section
        className={`rubric-workspace ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}
        style={workspaceStyle}
      >
        <aside
          id="rubric-session-list"
          className="rubric-session-list"
          aria-label="评分会话列表"
          inert={sidebarCollapsed}
          onClick={(event) => {
            if (
              event.target instanceof Element &&
              event.target.closest("a[href]") &&
              window.matchMedia(narrowRubricWorkspace).matches
            )
              setSidebarCollapsed(true);
          }}
        >
          <div className="rubric-pane-heading">
            <div>
              <h2>评分会话</h2>
              <span>{assignments.length}</span>
            </div>
            <button
              className="rubric-pane-collapse"
              type="button"
              onClick={() => setSidebarCollapsed(true)}
              aria-label="收起评分会话列表"
              title="收起会话列表"
            >
              «
            </button>
          </div>
          <a
            className="rubric-new-session"
            href={withCourseQuery("/rubrics", courseId)}
            onClick={() => startFreshStepOne()}
          >
            ＋ 新建评分表
          </a>
          {assignments.length > 0 && (
            <input
              type="search"
              className="grading-session-search"
              aria-label="搜索评分会话"
              value={sessionQuery}
              onChange={(event) => setSessionQuery(event.target.value)}
              placeholder="搜索评分标准名称…"
            />
          )}
          {assignments.length === 0 ? (
            <p className="rubric-empty">当前课程尚未创建评分会话。</p>
          ) : (
            (() => {
              const q = sessionQuery.trim().toLowerCase();
              const filtered = assignments.filter((item) => !q || item.title.toLowerCase().includes(q));
              return filtered.length === 0 ? (
                <div className="sidebar-empty-hint">
                  <p className="muted">没有匹配的评分会话</p>
                  <button type="button" className="sidebar-clear-filter" onClick={() => setSessionQuery("")}>
                    清除搜索
                  </button>
                </div>
              ) : (
                <nav>
                  {filtered.map((item) => (
                    <div
                      className={`rubric-session-row ${item.id === selectedAssignmentId ? "active" : ""}`}
                      key={item.id}
                    >
                      <a
                        href={withCourseQuery(`/rubrics?assignment=${encodeURIComponent(item.id)}`, courseId)}
                        title={`${item.title}${item.latestFrozenVersion ? ` · 已定稿 v${item.latestFrozenVersion}` : ""} · ${item.totalScore} 分`}
                      >
                        <strong>{item.title}</strong>
                        <span className="rubric-session-row-meta">
                          {item.latestFrozenVersion ? (
                            <span className="rubric-session-version-pill">v{item.latestFrozenVersion}</span>
                          ) : null}
                          <small>
                            {item.totalScore} 分 · {item.sources.length} 份参考资料
                          </small>
                        </span>
                      </a>
                      <button
                        type="button"
                        aria-label={`删除评分会话：${item.title}`}
                        title="删除评分会话"
                        disabled={submitting || deleting}
                        onClick={() => {
                          setAssignmentToDelete(item);
                          setDeleteError("");
                        }}
                      >
                        删除
                      </button>
                    </div>
                  ))}
                </nav>
              );
            })()
          )}
        </aside>
        <section className={`rubric-design-split ${!assignment ? "is-creating" : ""}`} ref={splitRef}>
          <section className="rubric-start-panel">
            <RubricDesignPanel {...design} />
          </section>
          {assignment && (
            <button
              className={`rubric-resizer ${dragging ? "dragging" : ""}`}
              type="button"
              aria-label="拖动调整会话与预览宽度"
              onPointerDown={(event) => {
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                setDragging(true);
              }}
            />
          )}
          {assignment && <RubricPreviewPanel {...preview} />}
        </section>
      </section>
      <ConfirmDialog
        open={Boolean(assignmentToDelete)}
        title="删除评分会话？"
        description={assignmentToDelete ? rubricDeleteWarning(assignmentToDelete.title) : ""}
        confirmLabel={deleting ? "正在删除…" : "永久删除"}
        tone="danger"
        busy={deleting}
        error={deleteError}
        onConfirm={() => void deleteAssignment()}
        onCancel={() => {
          setAssignmentToDelete(undefined);
          setDeleteError("");
        }}
      />
    </div>
  );
}
