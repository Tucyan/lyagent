import { useEffect, useRef, useState, type FormEvent } from "react";
import { withJsonHeaders, apiFetch, apiErrorFromResponse } from "../lib/api";
import { LatestRequestGate } from "../lib/async-state.js";
import { ConfirmDialog, PromptDialog } from "../components/ConfirmDialog";
import { useToast } from "../components/ToastProvider";
import {
  COURSE_CHANGED_EVENT,
  notifyCoursesUpdated,
  readCourseFromUrl,
  resolveActiveCourseId,
  selectActiveCourse,
  withCourseQuery,
} from "../lib/course-context";
import {
  courseStatusPresentation,
  dashboardSystemAlerts,
  systemReadinessSummary,
  type DashboardRuntime,
  type DashboardSnapshot,
} from "./dashboard-model";

async function api<T>(url: string): Promise<T> {
  const response = await apiFetch(url, withJsonHeaders());
  if (!response.ok) throw await apiErrorFromResponse(response, "请求失败");
  return response.json() as Promise<T>;
}

function dateTime(value: string): string {
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function KnowledgeFlowIcon() {
  return (
    <svg className="dashboard-flow-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="7" width="24" height="32" rx="4" />
      <path d="M16 15h10M16 22h10M16 29h6" />
      <path d="M33 14h4a3 3 0 0 1 3 3v22a3 3 0 0 1-3 3H17" />
    </svg>
  );
}

function QaFlowIcon() {
  return (
    <svg className="dashboard-flow-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 13a5 5 0 0 1 5-5h20a5 5 0 0 1 5 5v15a5 5 0 0 1-5 5H21l-8 7v-7h-0a4 4 0 0 1-4-4V13Z" />
      <path d="M18 18h12M18 24h8" />
    </svg>
  );
}

function RubricFlowIcon() {
  return (
    <svg className="dashboard-flow-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="10" y="8" width="28" height="33" rx="4" />
      <path d="M18 8V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2" />
      <path d="M16 19l2.5 2.5L23 17M27 19h5M16 28l2.5 2.5L23 26M27 28h5" />
    </svg>
  );
}

function SingleGradingFlowIcon() {
  return (
    <svg className="dashboard-flow-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 7h15l9 9v24a3 3 0 0 1-3 3H13a3 3 0 0 1-3-3V10a3 3 0 0 1 3-3Z" />
      <path d="M28 7v9h9" />
      <path d="M17 28l4 4 9-9" />
    </svg>
  );
}

function BatchGradingFlowIcon() {
  return (
    <svg className="dashboard-flow-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="8" y="14" width="26" height="27" rx="4" />
      <path d="M14 9h20a4 4 0 0 1 4 4v21" />
      <path d="M15 24h12M15 30h8" />
      <path d="M24 33l3 3 5-6" />
    </svg>
  );
}

function ExportFlowIcon() {
  return (
    <svg className="dashboard-flow-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="8" y="8" width="32" height="32" rx="4" />
      <path d="M8 18h32M18 18v22M28 24v10M24 30l4 4 4-4" />
    </svg>
  );
}

function FlowArrow() {
  return (
    <div className="dashboard-flow-arrow" aria-hidden="true">
      <svg viewBox="0 0 32 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 12h22M19 6l7 6-7 6" />
      </svg>
    </div>
  );
}

export function DashboardPage() {
  const toast = useToast();
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>();
  const [runtime, setRuntime] = useState<DashboardRuntime>();
  const [errorMessage, setErrorMessage] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const refreshGate = useRef(new LatestRequestGate());
  const [activeCourseId, setActiveCourseId] = useState(() => readCourseFromUrl());
  const [newCourseName, setNewCourseName] = useState("");
  const [creatingCourse, setCreatingCourse] = useState(false);
  const [openMenuCourseId, setOpenMenuCourseId] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [managingCourse, setManagingCourse] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ id: string; name: string; value: string; error?: string }>();
  const [confirmAction, setConfirmAction] = useState<{
    kind: "archive" | "unarchive" | "delete";
    courseId: string;
    courseName: string;
    error?: string;
  }>();

  const refresh = async () => {
    const lease = refreshGate.current.begin();
    setRefreshing(true);
    setErrorMessage(undefined);
    void api<DashboardRuntime>("/api/system/runtime").then(
      (nextRuntime) => { if (lease.isCurrent()) setRuntime(nextRuntime); },
      () => { if (lease.isCurrent()) setRuntime(undefined); },
    );
    try {
      const next = await api<DashboardSnapshot>("/api/dashboard");
      if (!lease.isCurrent()) return;
      setSnapshot(next);
      const activeList = next.courses.filter((course) => !course.archived);
      setActiveCourseId(resolveActiveCourseId(activeList, readCourseFromUrl()));
    } catch (error) {
      if (lease.isCurrent()) setErrorMessage((error as Error).message);
    } finally {
      if (lease.isCurrent()) setRefreshing(false);
    }
  };

  useEffect(() => {
    void refresh();
    const syncCourse = () => {
      setErrorMessage(undefined);
      setSnapshot((current) => {
        if (current) {
          const activeList = current.courses.filter((course) => !course.archived);
          setActiveCourseId(resolveActiveCourseId(activeList, readCourseFromUrl()));
        }
        return current;
      });
    };
    window.addEventListener("popstate", syncCourse);
    window.addEventListener(COURSE_CHANGED_EVENT, syncCourse);
    return () => {
      refreshGate.current.invalidate();
      window.removeEventListener("popstate", syncCourse);
      window.removeEventListener(COURSE_CHANGED_EVENT, syncCourse);
    };
  }, []);

  useEffect(() => {
    if (!openMenuCourseId) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest(".dashboard-course-menu-wrap")) setOpenMenuCourseId("");
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenuCourseId("");
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuCourseId]);

  const createCourse = async (event: FormEvent) => {
    event.preventDefault();
    const name = newCourseName.trim();
    if (!name || creatingCourse) return;
    setCreatingCourse(true);
    setErrorMessage(undefined);
    try {
      const response = await apiFetch(
        "/api/courses",
        withJsonHeaders({
          method: "POST",
          body: JSON.stringify({ name }),
        }),
      );
      if (!response.ok) throw await apiErrorFromResponse(response, "创建课程失败");
      const created = (await response.json()) as { id: string };
      setNewCourseName("");
      notifyCoursesUpdated(created.id);
      selectActiveCourse(created.id, "/");
      await refresh();
      toast.success(`已创建课程「${name}」`);
    } catch (error) {
      setErrorMessage((error as Error).message);
    } finally {
      setCreatingCourse(false);
    }
  };

  const submitRenameCourse = async () => {
    if (!renameTarget || managingCourse) return;
    const nextName = renameTarget.value.trim();
    if (!nextName) return;
    setManagingCourse(true);
    setRenameTarget((current) => current ? { ...current, error: undefined } : current);
    try {
      const response = await apiFetch(
        `/api/courses/${encodeURIComponent(renameTarget.id)}`,
        withJsonHeaders({
          method: "PATCH",
          body: JSON.stringify({ name: nextName }),
        }),
      );
      if (!response.ok) throw await apiErrorFromResponse(response, "重命名课程失败");
      const targetId = renameTarget.id;
      setRenameTarget(undefined);
      notifyCoursesUpdated(activeCourseId === targetId ? targetId : undefined);
      await refresh();
      toast.success(`已重命名为「${nextName}」`);
    } catch (error) {
      setRenameTarget((current) => current ? { ...current, error: (error as Error).message } : current);
    } finally {
      setManagingCourse(false);
    }
  };

  const submitConfirmCourseAction = async () => {
    if (!confirmAction || managingCourse) return;
    setManagingCourse(true);
    setConfirmAction((current) => current ? { ...current, error: undefined } : current);
    try {
      if (confirmAction.kind === "delete") {
        const response = await apiFetch(`/api/courses/${encodeURIComponent(confirmAction.courseId)}`, { method: "DELETE" });
        if (!response.ok) throw await apiErrorFromResponse(response, "删除课程失败");
      } else {
        const response = await apiFetch(
          `/api/courses/${encodeURIComponent(confirmAction.courseId)}`,
          withJsonHeaders({
            method: "PATCH",
            body: JSON.stringify({ archived: confirmAction.kind === "archive" }),
          }),
        );
        if (!response.ok) throw await apiErrorFromResponse(response, "更新课程状态失败");
      }
      const { kind, courseId, courseName } = confirmAction;
      setConfirmAction(undefined);
      const remainingActive = (snapshot?.courses ?? []).filter((course) => !course.archived && course.id !== courseId);
      const fallbackId = kind === "unarchive" ? courseId : (activeCourseId === courseId ? (remainingActive[0]?.id ?? "") : activeCourseId);
      if (kind === "unarchive" || activeCourseId === courseId) {
        selectActiveCourse(fallbackId, "/");
      }
      notifyCoursesUpdated(fallbackId);
      await refresh();
      if (kind === "delete") toast.success(`已删除课程「${courseName}」`);
      else if (kind === "archive") toast.info(`已归档课程「${courseName}」`);
      else toast.success(`已恢复课程「${courseName}」`);
    } catch (error) {
      setConfirmAction((current) => current ? { ...current, error: (error as Error).message } : current);
    } finally {
      setManagingCourse(false);
    }
  };

  const alerts = snapshot ? dashboardSystemAlerts(snapshot.model, runtime) : [];
  const readiness = snapshot ? systemReadinessSummary(snapshot.model, runtime) : undefined;
  const activeCourses = snapshot?.courses.filter((course) => !course.archived) ?? [];
  const archivedCourses = snapshot?.courses.filter((course) => course.archived) ?? [];
  const activeCourse = activeCourses.find((course) => course.id === activeCourseId) ?? activeCourses[0];
  const hasCourses = activeCourses.length > 0;

  return (
    <div className="dashboard-page">
      <header className="workspace-header dashboard-header">
        <div>
          <p className="eyebrow">教师工作台</p>
          <h1>课程总览</h1>
          <p>
            {errorMessage
              ? errorMessage
              : !snapshot
                ? "正在加载课程数据…"
                : activeCourse
                  ? `当前正在处理「${activeCourse.name}」，可按下方流程直接开始备课或批改。`
                  : "先创建一门课程，再按下方流程开始资料答疑或作业批改。"}
          </p>
        </div>
        <div className="dashboard-header-actions">
          {readiness && (
            <a
              className={`dashboard-readiness-pill ${readiness.tone}`}
              href={readiness.href}
              title={readiness.title}
            >
              <span className="dashboard-readiness-dot" aria-hidden="true" />
              {readiness.label}
            </a>
          )}
          <button
            className="dashboard-refresh-button"
            type="button"
            onClick={() => void refresh()}
            disabled={refreshing}
            title={snapshot ? `最近更新于 ${dateTime(snapshot.generatedAt)}` : "刷新课程数据"}
          >
            {refreshing ? "刷新中…" : "刷新"}
          </button>
        </div>
      </header>

      {snapshot && (
        <>
          {alerts.length > 0 && (
            <section className="dashboard-alerts" aria-label="系统提醒">
              {alerts.map((alert) => (
                <div key={alert.id} className={`dashboard-alert ${alert.tone}`} role="status">
                  <div>
                    <strong>{alert.title}</strong>
                    <p>{alert.detail}</p>
                  </div>
                  {alert.actionHref && alert.actionLabel && (
                    <a className="dashboard-alert-action" href={alert.actionHref}>
                      {alert.actionLabel}
                    </a>
                  )}
                </div>
              ))}
            </section>
          )}

          {/* 1. 课程管理 */}
          <section className="dashboard-card" aria-label="课程管理">
            <div className="section-heading">
              <div>
                <h2>课程管理</h2>
                <p>在这里统一新建或切换课程，各工作区会自动隔离显示当前课程的内容。</p>
              </div>
              <form className="dashboard-course-create" onSubmit={(event) => void createCourse(event)}>
                <input
                  aria-label="新课程名称"
                  value={newCourseName}
                  onChange={(event) => setNewCourseName(event.target.value)}
                  placeholder="输入新课程名称，例如：数据结构"
                  maxLength={100}
                />
                <button className="primary-button" type="submit" disabled={!newCourseName.trim() || creatingCourse}>
                  {creatingCourse ? "创建中…" : "新建课程"}
                </button>
              </form>
            </div>

            {hasCourses ? (
              <div className="dashboard-course-grid">
                {activeCourses.map((course) => {
                  const status = courseStatusPresentation(course.knowledgeStatus);
                  const isCurrent = course.id === activeCourse?.id;
                  const menuOpen = openMenuCourseId === course.id;
                  return (
                    <article key={course.id} className={`dashboard-course-card ${isCurrent ? "is-active" : ""} ${menuOpen ? "menu-open" : ""}`}>
                      <div className="dashboard-course-card-head">
                        <h3 title={course.name}>{course.name}</h3>
                        <div className="dashboard-course-menu-wrap">
                          <button
                            type="button"
                            className="dashboard-course-menu-trigger"
                            aria-label={`管理课程：${course.name}`}
                            aria-expanded={menuOpen}
                            aria-haspopup="menu"
                            onClick={() => setOpenMenuCourseId(menuOpen ? "" : course.id)}
                          >
                            ···
                          </button>
                          {menuOpen && (
                            <div className="dashboard-course-menu" role="menu">
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuCourseId("");
                                  setRenameTarget({ id: course.id, name: course.name, value: course.name });
                                }}
                              >
                                重命名
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuCourseId("");
                                  setConfirmAction({ kind: "archive", courseId: course.id, courseName: course.name });
                                }}
                              >
                                归档课程
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                className="danger"
                                onClick={() => {
                                  setOpenMenuCourseId("");
                                  setConfirmAction({ kind: "delete", courseId: course.id, courseName: course.name });
                                }}
                              >
                                删除课程
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="dashboard-course-badges">
                        {isCurrent && <span className="status published">当前课程</span>}
                        <span
                          className={`status ${status.tone}`}
                          title={status.tone === "published" ? "课程已发布资料，可用于智能答疑" : status.tone === "unavailable" ? "当前已发布资料校验异常，请前往资料库检查" : "尚未发布正式课程资料，发布后可开启答疑"}
                        >
                          {status.label}
                        </span>
                        {(course.pendingReviewCount ?? 0) > 0 && (
                          <a
                            className="dashboard-course-pending-link"
                            href={withCourseQuery("/grading/batches", course.id)}
                          >
                            待复核 {course.pendingReviewCount} 份
                          </a>
                        )}
                      </div>
                      <div className="dashboard-course-actions">
                        <button
                          type="button"
                          className={`dashboard-course-btn ${isCurrent ? "secondary" : "primary"}`}
                          disabled={isCurrent}
                          onClick={() => selectActiveCourse(course.id, "/")}
                        >
                          {isCurrent ? "当前使用中" : "设为当前课程"}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <p className="dashboard-empty-hint">{archivedCourses.length > 0 ? "当前没有活跃课程，可新建课程或从下方恢复已归档课程。" : "还没有课程，先在右上角输入课程名称创建第一门课吧。"}</p>
            )}
            {archivedCourses.length > 0 && (
              <div className="dashboard-archived-section">
                <button
                  type="button"
                  className="dashboard-archived-toggle"
                  aria-expanded={showArchived}
                  onClick={() => setShowArchived((value) => !value)}
                >
                  {showArchived ? "收起已归档课程" : `查看已归档课程（${archivedCourses.length}）`}
                </button>
                {showArchived && (
                  <div className="dashboard-archived-list">
                    {archivedCourses.map((course) => (
                      <div key={course.id} className="dashboard-archived-row">
                        <div>
                          <strong>{course.name}</strong>
                          <small>{course.archivedAt ? `归档于 ${dateTime(course.archivedAt)}` : "已归档课程"}</small>
                        </div>
                        <div className="dashboard-archived-actions">
                          <button
                            type="button"
                            className="dashboard-course-btn secondary"
                            onClick={() => setConfirmAction({ kind: "unarchive", courseId: course.id, courseName: course.name })}
                          >
                            恢复课程
                          </button>
                          <button
                            type="button"
                            className="dashboard-course-btn danger"
                            onClick={() => setConfirmAction({ kind: "delete", courseId: course.id, courseName: course.name })}
                          >
                            删除课程
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* 2. 课程与知识：资料 → 答疑 */}
          <section className="dashboard-card" aria-label="课程与知识">
            <div className="section-heading">
              <div>
                <h2>课程与知识</h2>
                <p>准备好课程讲义后，助教就能依据你的资料为学生答疑解惑。</p>
              </div>
            </div>
            <div className="dashboard-flow-row two-steps">
              <a className="dashboard-flow-card" href={withCourseQuery("/knowledge", activeCourse?.id ?? "")}>
                <KnowledgeFlowIcon />
                <div className="dashboard-flow-body">
                  <strong>1. 课程资料库</strong>
                  <p>导入并发布 Markdown 讲义，作为助教回答问题的知识依据。</p>
                </div>
              </a>
              <FlowArrow />
              <a className="dashboard-flow-card" href={withCourseQuery("/qa", activeCourse?.id ?? "")}>
                <QaFlowIcon />
                <div className="dashboard-flow-body">
                  <strong>2. 课程答疑</strong>
                  <p>基于已发布的课程资料提问，回答会附上可核查的原文引用。</p>
                </div>
              </a>
            </div>
          </section>

          {/* 3. 评分与批改：定标准 → 单份 / 批量批改 → 成绩导出 */}
          <section className="dashboard-card" aria-label="评分与批改">
            <div className="section-heading">
              <div>
                <h2>评分与批改</h2>
                <p>先与 AI 一起定好评分标准，再进行单份精批、批量复核或导出成绩。</p>
              </div>
            </div>
            <div className="dashboard-flow-row grading-steps">
              <a className="dashboard-flow-card" href={withCourseQuery("/rubrics", activeCourse?.id ?? "")}>
                <RubricFlowIcon />
                <div className="dashboard-flow-body">
                  <strong>1. 制定评分标准</strong>
                  <p>说明作业要求或导入草稿，由 AI 协助梳理细则并定稿。</p>
                </div>
              </a>
              <FlowArrow />
              <div className="dashboard-grading-pair">
                <a className="dashboard-flow-card" href={withCourseQuery("/grading", activeCourse?.id ?? "")}>
                  <SingleGradingFlowIcon />
                  <div className="dashboard-flow-body">
                    <strong>2A. 单份批改</strong>
                    <p>逐项生成得分与评语并对话微调。</p>
                  </div>
                </a>
                <a className="dashboard-flow-card" href={withCourseQuery("/grading/batches", activeCourse?.id ?? "")}>
                  <BatchGradingFlowIcon />
                  <div className="dashboard-flow-body">
                    <strong>2B. 批量批改</strong>
                    <p>整班自动批改并集中复核确认。</p>
                  </div>
                </a>
              </div>
              <FlowArrow />
              <a className="dashboard-flow-card" href={withCourseQuery("/grading/exports", activeCourse?.id ?? "")}>
                <ExportFlowIcon />
                <div className="dashboard-flow-body">
                  <strong>3. 成绩导出</strong>
                  <p>按批次、评分标准或学生筛选预览并导出 CSV 成绩表。</p>
                </div>
              </a>
            </div>
          </section>
        </>
      )}
      <PromptDialog
        open={Boolean(renameTarget)}
        title="重命名课程"
        label="新课程名称"
        description={`将修改课程「${renameTarget?.name ?? ""}」的显示名称。`}
        value={renameTarget?.value ?? ""}
        placeholder="输入课程名称"
        maxLength={100}
        busy={managingCourse}
        error={renameTarget?.error}
        onChange={(value) => setRenameTarget((current) => current ? { ...current, value } : current)}
        onConfirm={() => void submitRenameCourse()}
        onCancel={() => setRenameTarget(undefined)}
      />
      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={
          confirmAction?.kind === "delete"
            ? `永久删除课程「${confirmAction.courseName}」？`
            : confirmAction?.kind === "archive"
              ? `归档课程「${confirmAction.courseName}」？`
              : `恢复课程「${confirmAction?.courseName ?? ""}」？`
        }
        description={
          confirmAction?.kind === "delete"
            ? "删除后无法撤销，将清理该课程在工作区内的全部资料、答疑、评分标准与批改记录。"
            : confirmAction?.kind === "archive"
              ? "归档后课程将从侧边栏和活跃列表中隐藏，但所有历史资料与成绩记录均会完整保留，随时可恢复。"
              : "恢复后课程将重新出现在活跃课程列表和侧边栏切换器中。"
        }
        details={
          confirmAction?.kind === "delete"
            ? [
                "已发布与草稿课程资料及导入源",
                "课程答疑历史会话",
                "评分标准、单份批改、批量批改与导出记录",
              ]
            : undefined
        }
        confirmLabel={
          confirmAction?.kind === "delete"
            ? "永久删除"
            : confirmAction?.kind === "archive"
              ? "确认归档"
              : "确认恢复"
        }
        tone={confirmAction?.kind === "delete" ? "danger" : "default"}
        busy={managingCourse}
        error={confirmAction?.error}
        onConfirm={() => void submitConfirmCourseAction()}
        onCancel={() => setConfirmAction(undefined)}
      />
    </div>
  );
}
