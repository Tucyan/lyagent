import { useEffect, useState } from "react";
import {
  buildSingleGradingExportHref,
  countGradingSessionsByStatus,
  formatGradingSessionDisplayTitle,
  gradingSessionCompactStatus,
  gradingSessionWorkflowSummary,
  filterGradingSessions,
  type GradingSessionFilterStatus,
  rubricSelectionKey,
} from "../../pages/grading-page-model.js";
import type { FrozenRubric, SessionDetail, GradingSession } from "./session-types.js";

export function GradingHeader({
  dualPaneFullscreen,
  sidebarCollapsed,
  onExpand,
  detail,
  notice,
  selectedRubric,
  rubrics,
  selectedRubricKey,
  chooseRubric,
  activeCourseId,
  locationSearch,
}: {
  dualPaneFullscreen: boolean;
  sidebarCollapsed: boolean;
  onExpand(): void;
  detail: SessionDetail | undefined;
  notice: string;
  selectedRubric: FrozenRubric | undefined;
  rubrics: FrozenRubric[];
  selectedRubricKey: string;
  chooseRubric(key: string): void;
  activeCourseId: string;
  locationSearch: string;
}) {
  const [rubricPickerOpen, setRubricPickerOpen] = useState(false),
    [rubricSearch, setRubricSearch] = useState("");
  useEffect(() => setRubricPickerOpen(false), [locationSearch]);
  useEffect(() => {
    if (!rubricPickerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setRubricPickerOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest(".rubric-picker")) setRubricPickerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [rubricPickerOpen]);
  return (
    <header className="grading-header" inert={dualPaneFullscreen}>
      {sidebarCollapsed && (
        <button className="rubric-session-toggle" type="button" onClick={onExpand}>
          展开会话
        </button>
      )}
      <div className="grading-header-title">
        <h1 title={detail ? detail.title : "单份作业批改"}>{detail ? detail.title : "单份作业批改"}</h1>
        {notice && <span className="grading-header-notice">{notice}</span>}
      </div>
      <div className="grading-header-tools">
        <div className="grading-header-rubric">
          <span className="grading-header-rubric-label">评分标准</span>
          <div className="rubric-picker">
            <button
              type="button"
              className="rubric-picker-trigger"
              aria-haspopup="listbox"
              aria-expanded={rubricPickerOpen}
              onClick={() => {
                setRubricPickerOpen((open) => !open);
                setRubricSearch("");
              }}
            >
              <span
                className="rubric-picker-value"
                title={selectedRubric ? `${selectedRubric.title} · v${selectedRubric.version}` : undefined}
              >
                {selectedRubric
                  ? selectedRubric.title
                  : rubrics.length === 0
                    ? "当前课程暂无评分标准"
                    : "选择评分标准"}
              </span>
              {selectedRubric && <span className="rubric-picker-version-badge">v{selectedRubric.version}</span>}
              <span className="rubric-picker-caret" aria-hidden="true">
                ▾
              </span>
            </button>
            {rubricPickerOpen && (
              <div className="rubric-picker-popover" role="listbox" aria-label="选择评分标准">
                <input
                  type="search"
                  className="rubric-picker-search"
                  aria-label="搜索评分标准"
                  value={rubricSearch}
                  onChange={(event) => setRubricSearch(event.target.value)}
                  placeholder="搜索评分标准…"
                  autoFocus
                />
                <div className="rubric-picker-list">
                  {(() => {
                    const q = rubricSearch.trim().toLowerCase();
                    const matched = rubrics.filter(
                      (rubric) => !q || `${rubric.title} v${rubric.version}`.toLowerCase().includes(q),
                    );
                    if (matched.length === 0) {
                      return <p className="rubric-picker-empty">没有匹配的评分标准</p>;
                    }
                    return matched.map((rubric) => {
                      const key = rubricSelectionKey(rubric);
                      const active = key === selectedRubricKey;
                      const sessionCount = rubric.sessionCount ?? 0;
                      const confirmedCount = rubric.confirmedCount ?? 0;
                      return (
                        <button
                          key={key}
                          type="button"
                          role="option"
                          aria-selected={active}
                          title={`${rubric.title} · v${rubric.version}`}
                          className={`rubric-picker-option ${active ? "active" : ""}`}
                          onClick={() => {
                            setRubricPickerOpen(false);
                            setRubricSearch("");
                            chooseRubric(key);
                          }}
                        >
                          <strong>{rubric.title}</strong>
                          <span className="rubric-picker-option-meta">
                            {typeof rubric.sessionCount === "number" && (
                              <span className="rubric-picker-count">
                                {confirmedCount}/{sessionCount} 份
                              </span>
                            )}
                            <span className="rubric-picker-version-badge">v{rubric.version}</span>
                          </span>
                        </button>
                      );
                    });
                  })()}
                </div>
              </div>
            )}
          </div>
        </div>
        <a
          className="grading-export-header-button"
          href={buildSingleGradingExportHref({
            courseId: activeCourseId,
            rubricKey: selectedRubricKey,
            sessionId: detail?.id,
            studentNumber: detail?.studentNumber,
          })}
        >
          导出成绩
        </a>
      </div>
    </header>
  );
}

export function GradingSessionSidebar({
  dualPaneFullscreen,
  detail,
  sessions,
  selectedId,
  onCollapse,
  onCreate,
  onSelect,
  onRename,
  onDelete,
}: {
  dualPaneFullscreen: boolean;
  detail: SessionDetail | undefined;
  sessions: GradingSession[];
  selectedId: string | undefined;
  onCollapse(): void;
  onCreate(): void;
  onSelect(id: string): void;
  onRename(session: GradingSession): void;
  onDelete(session: GradingSession): void;
}) {
  const [sessionSearch, setSessionSearch] = useState(""),
    [sessionStatusFilter, setSessionStatusFilter] = useState<GradingSessionFilterStatus>("all"),
    [hideBatchSessions, setHideBatchSessions] = useState(
      () => localStorage.getItem("grading-hide-batch-sessions") === "true",
    );
  const displayedSessions = detail
    ? sessions.map((session) =>
        session.id === detail.id ? { ...session, conversionStatus: detail.conversionStatus } : session,
      )
    : sessions;
  const visibleSessions = hideBatchSessions
    ? displayedSessions.filter((session) => !session.owningBatchId)
    : displayedSessions;
  const statusCounts = countGradingSessionsByStatus(visibleSessions);
  const filteredSessions = filterGradingSessions(visibleSessions, sessionStatusFilter, sessionSearch);
  const isFiltered = Boolean(sessionSearch.trim()) || sessionStatusFilter !== "all" || hideBatchSessions;
  const filterItems: Array<[GradingSessionFilterStatus, string, number]> = [
    ["all", "全部", statusCounts.all],
    ["pending", "待确认", statusCounts.pending],
    ["confirmed", "已确认", statusCounts.confirmed],
    ...(statusCounts.attention > 0 || sessionStatusFilter === "attention"
      ? ([["attention", "异常", statusCounts.attention]] as Array<[GradingSessionFilterStatus, string, number]>)
      : []),
  ];
  return (
    <aside className="grading-sessions" inert={dualPaneFullscreen}>
      <div className="grading-sessions-header">
        <div className="grading-sidebar-heading">
          <div>
            <strong>批改会话</strong>
            <span>{visibleSessions.length}</span>
          </div>
          <button
            className="rubric-pane-collapse"
            type="button"
            onClick={onCollapse}
            aria-label="收起批改会话列表"
            title="收起会话列表"
          >
            «
          </button>
        </div>
        <button type="button" className="grading-upload-trigger" onClick={onCreate}>
          ＋ 上传作业
        </button>
        {sessions.length > 0 && (
          <div className="grading-session-filter-box">
            <input
              type="search"
              className="grading-session-search"
              aria-label="搜索批改会话"
              value={sessionSearch}
              onChange={(event) => setSessionSearch(event.target.value)}
              placeholder="搜索姓名、学号或作业…"
            />
            <div className="grading-session-filters" role="tablist" aria-label="按批改状态筛选">
              {filterItems.map(([statusKey, label, count]) => (
                <button
                  key={statusKey}
                  type="button"
                  className={sessionStatusFilter === statusKey ? "active" : ""}
                  onClick={() => setSessionStatusFilter(statusKey)}
                >
                  <span>{label}</span>
                  <em>{count}</em>
                </button>
              ))}
            </div>
            <label className="grading-hide-batch-toggle">
              <input
                type="checkbox"
                aria-label="隐藏批量批改会话"
                checked={hideBatchSessions}
                onChange={(event) => {
                  const next = event.target.checked;
                  setHideBatchSessions(next);
                  localStorage.setItem("grading-hide-batch-sessions", String(next));
                }}
              />
              <span>隐藏批量批改会话</span>
            </label>
          </div>
        )}
      </div>
      <nav className="grading-sessions-list">
        {sessions.length > 0 && filteredSessions.length === 0 ? (
          <div className="sidebar-empty-hint">
            <p className="muted">没有符合筛选条件的作业</p>
            <button
              type="button"
              className="sidebar-clear-filter"
              onClick={() => {
                setSessionSearch("");
                setSessionStatusFilter("all");
                if (hideBatchSessions) {
                  setHideBatchSessions(false);
                  localStorage.setItem("grading-hide-batch-sessions", "false");
                }
              }}
            >
              清除筛选
            </button>
          </div>
        ) : (
          filteredSessions.map((session) => {
            const displayTitle = formatGradingSessionDisplayTitle(session);
            const compactStatus = gradingSessionCompactStatus(session);
            const fullWorkflow = gradingSessionWorkflowSummary(session);
            const subtitle =
              displayTitle &&
              displayTitle !== session.studentName &&
              displayTitle !== `${session.studentName} · ${session.studentNumber}`
                ? displayTitle
                : session.title;
            return (
              <article className={session.id === selectedId ? "active" : ""} key={session.id}>
                <a
                  href={`/grading?session=${session.id}`}
                  title={`${session.studentName}（${session.studentNumber}）· ${session.title} · ${fullWorkflow}`}
                  onClick={(event) => {
                    event.preventDefault();
                    onSelect(session.id);
                  }}
                >
                  <div className="grading-session-row-top">
                    <div className="grading-session-identity">
                      <strong className="grading-session-student-name">{session.studentName}</strong>
                      <span className="grading-session-student-no">{session.studentNumber}</span>
                    </div>
                  </div>
                  <div className="grading-session-row-bottom">
                    <span className="grading-session-card-subtitle">{subtitle}</span>
                    <span className={`grading-compact-status is-${compactStatus.tone}`} title={fullWorkflow}>
                      <i className="grading-status-dot" aria-hidden="true" />
                      {compactStatus.label}
                    </span>
                  </div>
                </a>
                <div className="grading-session-actions">
                  <button
                    type="button"
                    aria-label="重命名"
                    title="重命名"
                    onClick={() => {
                      onRename(session);
                    }}
                  >
                    <svg
                      width="13"
                      height="13"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M11.5 2.5a1.5 1.5 0 0 1 2.12 2.12L5.5 12.74l-3 .76.76-3 8.24-8Z" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="is-danger"
                    aria-label="删除"
                    title="删除"
                    onClick={() => {
                      onDelete(session);
                    }}
                  >
                    <svg
                      width="13"
                      height="13"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5m2 0-.6 8.1a1.5 1.5 0 0 1-1.5 1.4H6.1a1.5 1.5 0 0 1-1.5-1.4L4 4.5" />
                    </svg>
                  </button>
                </div>
              </article>
            );
          })
        )}
      </nav>
      {(isFiltered || sessions.length > 10) && (
        <div className="grading-sessions-footer">
          <span>
            {isFiltered
              ? `已筛选 ${filteredSessions.length} / ${sessions.length} 份`
              : `共 ${sessions.length} 份作业`}
          </span>
          {isFiltered && (
            <button
              type="button"
              onClick={() => {
                setSessionSearch("");
                setSessionStatusFilter("all");
              }}
            >
              重置
            </button>
          )}
        </div>
      )}
    </aside>
  );
}
