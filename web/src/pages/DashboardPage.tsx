import { useEffect, useRef, useState, type FormEvent } from "react";
import { ConfirmDialog, PromptDialog } from "../components/ConfirmDialog";
import { useToast } from "../components/ToastProvider";
import { withJsonHeaders, apiFetch, apiErrorFromResponse } from "../lib/api";
import {
  COURSE_CHANGED_EVENT,
  notifyCoursesUpdated,
  readCourseFromUrl,
  resolveActiveCourseId,
  selectActiveCourse,
  withCourseQuery,
} from "../lib/course-context";
import {
  activeDashboardCourses,
  courseStatusPresentation,
  dashboardSystemAlerts,
  systemReadinessSummary,
  type DashboardCourse,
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

type CourseAction = "rename" | "archive" | "restore" | "delete";

function DashboardCourseCard({ course, current, busy, onAction }: {
  course: DashboardCourse;
  current: boolean;
  busy: boolean;
  onAction(course: DashboardCourse, action: CourseAction): void;
}) {
  const status = courseStatusPresentation(course.knowledgeStatus);
  const [menuOpen, setMenuOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const active = !course.archived && !course.deletionPending;

  useEffect(() => {
    if (!menuOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      if (event.target instanceof Node && menu.current?.contains(event.target)) menu.current.querySelector("button")?.focus();
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [menuOpen]);

  const choose = (action: CourseAction) => {
    setMenuOpen(false);
    onAction(course, action);
  };

  return <article className={`dashboard-course-card ${current ? "is-active" : ""} ${active ? "" : "is-archived"}`}>
    <div className="dashboard-course-card-head">
      <div className="dashboard-course-title">
        <h3>{course.name}</h3>
        <div className="dashboard-course-badges">
          {current && <span className="status published">当前课程</span>}
          {course.deletionPending ? <span className="status unavailable">等待完成删除</span>
            : course.archived ? <span className="status unpublished" title={course.archivedAt ? dateTime(course.archivedAt) : undefined}>已归档</span>
              : <span className={`status ${status.tone}`} title={status.tooltip}>{status.label}</span>}
        </div>
      </div>
      {active && <div className="dashboard-course-menu" ref={menu}>
        <button type="button" className="dashboard-course-menu-trigger" aria-label={`管理「${course.name}」`} aria-expanded={menuOpen} disabled={busy} onClick={() => setMenuOpen(!menuOpen)}>···</button>
        {menuOpen && <div className="dashboard-course-menu-panel">
          <button type="button" onClick={() => choose("rename")}>重命名</button>
          <button type="button" onClick={() => choose("archive")}>归档课程</button>
          <button type="button" className="danger-text" onClick={() => choose("delete")}>永久删除</button>
        </div>}
      </div>}
    </div>
    <p className="dashboard-course-meta">
      <span>{course.documentCount} 份生效讲义</span>
      <span aria-hidden="true">·</span>
      <span>{course.qaSessionCount} 次答疑对话</span>
      <span aria-hidden="true">·</span>
      <span>{course.rubricCount ?? 0} 份评分标准</span>
      <span aria-hidden="true">·</span>
      <span>{course.gradingSessionCount ?? 0} 份批改</span>
      {active && (course.pendingReviewCount ?? 0) > 0 && <>
        <span aria-hidden="true">·</span>
        <a className="dashboard-course-pending-link" href={withCourseQuery("/grading/batches", course.id)}>待复核 {course.pendingReviewCount} 份</a>
      </>}
    </p>
    <div className="dashboard-course-actions">
      {active ? <>
        <button
          type="button"
          className={`dashboard-course-btn ${current ? "secondary" : "primary"}`}
          disabled={current || busy}
          onClick={() => selectActiveCourse(course.id, "/")}
        >{current ? "当前使用中" : "设为当前课程"}</button>
        {course.documentCount === 0 && <a className="dashboard-course-btn secondary" href={withCourseQuery("/knowledge", course.id)}>导入首份讲义 →</a>}
      </> : <>
        {!course.deletionPending && <button type="button" className="dashboard-course-btn secondary" disabled={busy} onClick={() => choose("restore")}>恢复课程</button>}
        <button type="button" className="dashboard-course-btn secondary danger-text" disabled={busy} onClick={() => choose("delete")}>
          {course.deletionPending ? "重试永久删除" : "永久删除"}
        </button>
      </>}
    </div>
  </article>;
}

export function DashboardPage() {
  const toast = useToast();
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>();
  const [runtime, setRuntime] = useState<DashboardRuntime>();
  const [errorMessage, setErrorMessage] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [activeCourseId, setActiveCourseId] = useState(() => readCourseFromUrl());
  const [newCourseName, setNewCourseName] = useState("");
  const [creatingCourse, setCreatingCourse] = useState(false);
  const [courseDialog, setCourseDialog] = useState<{ action: "rename" | "delete"; course: DashboardCourse }>();
  const [editedCourseName, setEditedCourseName] = useState("");
  const [courseChangeBusy, setCourseChangeBusy] = useState(false);
  const [courseChangeError, setCourseChangeError] = useState<string>();

  const closeCourseDialog = () => {
    setCourseDialog(undefined);
    setCourseChangeError(undefined);
  };

  const refresh = async (preferredCourseId?: string) => {
    setRefreshing(true);
    setErrorMessage(undefined);
    try {
      const [next, nextRuntime] = await Promise.all([
        api<DashboardSnapshot>("/api/dashboard"),
        api<DashboardRuntime>("/api/system/runtime"),
      ]);
      setSnapshot(next);
      setRuntime(nextRuntime);
      setActiveCourseId(resolveActiveCourseId(activeDashboardCourses(next.courses), preferredCourseId ?? readCourseFromUrl()));
      return next;
    } catch (error) {
      setErrorMessage((error as Error).message);
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    void refresh();
    const syncCourse = () => {
      setErrorMessage(undefined);
      setSnapshot((current) => {
        if (current) setActiveCourseId(resolveActiveCourseId(activeDashboardCourses(current.courses), readCourseFromUrl()));
        return current;
      });
    };
    window.addEventListener("popstate", syncCourse);
    window.addEventListener(COURSE_CHANGED_EVENT, syncCourse);
    return () => {
      window.removeEventListener("popstate", syncCourse);
      window.removeEventListener(COURSE_CHANGED_EVENT, syncCourse);
    };
  }, []);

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
      const created = (await response.json()) as { id: string; name: string };
      setNewCourseName("");
      await refresh(created.id);
      selectActiveCourse(created.id, "/");
      toast.success(`已创建课程「${created.name}」`);
    } catch (error) {
      setErrorMessage((error as Error).message);
    } finally {
      setCreatingCourse(false);
    }
  };

  const changeCourse = async (course: DashboardCourse, action: CourseAction) => {
    if (courseChangeBusy) return;
    setCourseChangeBusy(true);
    setCourseChangeError(undefined);
    try {
      const url = `/api/courses/${course.id}`;
      const response = await apiFetch(url, action === "delete" ? { method: "DELETE" } : withJsonHeaders({
        method: "PATCH",
        body: JSON.stringify(action === "rename" ? { name: editedCourseName.trim() } : { archived: action === "archive" }),
      }));
      if (!response.ok) throw await apiErrorFromResponse(response, "课程操作失败");
      const preferred = readCourseFromUrl() || activeCourseId;
      const next = await refresh();
      if (next && (action === "archive" || action === "delete") && preferred === course.id) {
        const nextCourses = activeDashboardCourses(next.courses);
        const index = snapshot?.courses.findIndex(({ id }) => id === course.id) ?? -1;
        const followingId = snapshot?.courses.slice(index + 1).find((item) => nextCourses.some(({ id }) => id === item.id))?.id;
        selectActiveCourse(followingId ?? nextCourses[0]?.id ?? "", "/");
      } else {
        notifyCoursesUpdated();
      }
      closeCourseDialog();
      const messages: Record<CourseAction, string> = { rename: "已重命名课程", archive: "已归档课程", restore: "已恢复课程", delete: "已永久删除课程" };
      toast.success(messages[action]);
    } catch (error) {
      if (action === "rename" || action === "delete")
        setCourseChangeError(error instanceof Error ? error.message : "课程操作失败");
      else
        toast.fromError(error);
      if (action === "delete") {
        const current = await refresh();
        if (current && !activeDashboardCourses(current.courses).some(({ id }) => id === readCourseFromUrl()))
          notifyCoursesUpdated();
      }
    } finally {
      setCourseChangeBusy(false);
    }
  };

  const openCourseAction = (course: DashboardCourse, action: CourseAction) => {
    if (action === "rename" || action === "delete") {
      setEditedCourseName(course.name);
      setCourseChangeError(undefined);
      setCourseDialog({ course, action });
    } else {
      void changeCourse(course, action);
    }
  };

  const alerts = snapshot ? dashboardSystemAlerts(snapshot.model, runtime) : [];
  const readiness = snapshot ? systemReadinessSummary(snapshot.model, runtime) : undefined;
  const activeCourses = activeDashboardCourses(snapshot?.courses ?? []);
  const archivedCourses = snapshot?.courses.filter((course) => course.archived && !course.deletionPending) ?? [];
  const deletingCourses = snapshot?.courses.filter((course) => course.deletionPending) ?? [];
  const activeCourse = activeCourses.find((course) => course.id === activeCourseId) ?? activeCourses[0];
  const dialogCourse = courseDialog?.course;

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

            {activeCourses.length > 0 ? (
              <div className="dashboard-course-grid">
                {activeCourses.map((course) => <DashboardCourseCard key={course.id} course={course} current={course.id === activeCourse?.id} onAction={openCourseAction} busy={courseChangeBusy} />)}
              </div>
            ) : (
              <p className="dashboard-empty-hint">{archivedCourses.length > 0 ? "恢复一门已归档课程或创建新课程，即可开始工作。" : "还没有课程，先在上方输入课程名称创建第一门课。"}</p>
            )}
            {deletingCourses.length > 0 && <div className="dashboard-course-grid dashboard-course-deleting">
              {deletingCourses.map((course) => <DashboardCourseCard key={course.id} course={course} current={false} onAction={openCourseAction} busy={courseChangeBusy} />)}
            </div>}
            {archivedCourses.length > 0 && <details className="dashboard-course-archives">
              <summary>已归档课程（{archivedCourses.length}）</summary>
              <div className="dashboard-course-grid">
                {archivedCourses.map((course) => <DashboardCourseCard key={course.id} course={course} current={false} onAction={openCourseAction} busy={courseChangeBusy} />)}
              </div>
            </details>}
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
        open={courseDialog?.action === "rename"}
        title="重命名课程"
        label="课程名称"
        value={editedCourseName}
        maxLength={100}
        busy={courseChangeBusy}
        {...(courseChangeError ? { error: courseChangeError } : {})}
        onChange={setEditedCourseName}
        onConfirm={() => { if (dialogCourse) void changeCourse(dialogCourse, "rename"); }}
        onCancel={closeCourseDialog}
      />
      <ConfirmDialog
        open={courseDialog?.action === "delete"}
        title="永久删除课程"
        description={`永久删除「${dialogCourse?.name ?? ""}」及其关联数据。删除后无法恢复。`}
        details={dialogCourse ? [
          `${dialogCourse.releaseCount} 个讲义版本`,
          `${dialogCourse.qaSessionCount} 个答疑会话`,
          `${dialogCourse.rubricCount ?? 0} 份评分标准`,
          `${dialogCourse.gradingSessionCount ?? 0} 份批改记录`,
        ] : []}
        confirmLabel="永久删除"
        tone="danger"
        busy={courseChangeBusy}
        {...(courseChangeError ? { error: courseChangeError } : {})}
        onConfirm={() => { if (dialogCourse) void changeCourse(dialogCourse, "delete"); }}
        onCancel={closeCourseDialog}
      />
    </div>
  );
}
