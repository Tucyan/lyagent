import type { RefObject } from "react";
import {
  batchJobStatusLabel,
  formatBatchConfidence,
  formatBatchScore,
  type BatchReviewSort,
} from "../../pages/grading-batch-page-model.js";
import type { BatchJob, ReviewFilter } from "./batch-types.js";

export function BatchReviewSidebar({
  inert,
  totalCount,
  filteredJobs,
  selectedSessionId,
  sortBy,
  onChangeSort,
  onCollapse,
  searchQuery,
  onChangeSearch,
  filter,
  onChangeFilter,
  needsReviewCount,
  confirmedCount,
  unconfirmedCount,
  attentionCount,
  busy,
  activeJobRef,
  onSelectSession,
}: {
  inert: boolean;
  totalCount: number;
  filteredJobs: BatchJob[];
  selectedSessionId: string | undefined;
  sortBy: BatchReviewSort;
  onChangeSort(sort: BatchReviewSort): void;
  onCollapse(): void;
  searchQuery: string;
  onChangeSearch(value: string): void;
  filter: ReviewFilter;
  onChangeFilter(filter: ReviewFilter): void;
  needsReviewCount: number;
  confirmedCount: number;
  unconfirmedCount: number;
  attentionCount: number;
  busy: boolean;
  activeJobRef: RefObject<HTMLButtonElement | null>;
  onSelectSession(sessionId: string): void;
}) {
  return (
    <aside className="batch-review-sidebar" inert={inert}>
      <div className="batch-review-sidebar-tools">
        <div className="batch-review-sidebar-head">
          <h2>
            本批次会话（{filteredJobs.length}/{totalCount}）
          </h2>
          <div className="batch-review-sidebar-head-actions">
            <select
              className="batch-review-sort-select"
              aria-label="队列排序"
              value={sortBy}
              onChange={(event) => onChangeSort(event.target.value as BatchReviewSort)}
            >
              <option value="default">默认顺序</option>
              <option value="confidence_asc">低置信度优先</option>
              <option value="score_asc">低得分率优先</option>
            </select>
            <button
              className="rubric-pane-collapse"
              type="button"
              onClick={onCollapse}
              aria-label="收起本批次会话列表"
              title="收起会话列表"
            >
              «
            </button>
          </div>
        </div>
        <input
          type="search"
          value={searchQuery}
          onChange={(event) => onChangeSearch(event.target.value)}
          placeholder="搜索姓名或学号…"
          aria-label="搜索学生"
        />
        <div className="batch-review-filters" role="tablist" aria-label="筛选会话状态">
          <button type="button" className={filter === "all" ? "active" : ""} onClick={() => onChangeFilter("all")}>
            全部 ({totalCount})
          </button>
          <button
            type="button"
            className={filter === "needs_review" ? "active" : ""}
            onClick={() => onChangeFilter("needs_review")}
          >
            待复核 {needsReviewCount > 0 ? `(${needsReviewCount})` : ""}
          </button>
          <button
            type="button"
            className={filter === "confirmed" ? "active" : ""}
            onClick={() => onChangeFilter("confirmed")}
          >
            已确认 ({confirmedCount})
          </button>
          {unconfirmedCount !== needsReviewCount && (
            <button
              type="button"
              className={filter === "unconfirmed" ? "active" : ""}
              onClick={() => onChangeFilter("unconfirmed")}
            >
              未确认 ({unconfirmedCount})
            </button>
          )}
          {attentionCount > 0 && (
            <button
              type="button"
              className={filter === "attention" ? "active" : ""}
              onClick={() => onChangeFilter("attention")}
            >
              异常 ({attentionCount})
            </button>
          )}
        </div>
      </div>
      <nav>
        {filteredJobs.length === 0 ? (
          <div className="sidebar-empty-hint">
            <p className="muted">当前筛选条件下没有匹配的作业</p>
            {(filter !== "all" || searchQuery.trim()) && (
              <button
                type="button"
                className="sidebar-clear-filter"
                onClick={() => {
                  onChangeFilter("all");
                  onChangeSearch("");
                }}
              >
                清除筛选
              </button>
            )}
          </div>
        ) : (
          filteredJobs.map((job) => {
            const isActive = job.sessionId === selectedSessionId;
            const isLowConfidence = typeof job.confidence?.overall === "number" && job.confidence.overall < 0.75;
            return (
              <button
                ref={isActive ? activeJobRef : undefined}
                className={`${isActive ? "active" : ""} ${isLowConfidence ? "is-low-confidence" : ""}`.trim()}
                key={job.id}
                type="button"
                disabled={busy}
                onClick={() => onSelectSession(job.sessionId)}
              >
                <div className="batch-review-row-top">
                  <strong>{job.studentName}</strong>
                  <small>{job.studentNumber}</small>
                  <span
                    className={`batch-review-mini-badge ${
                      job.reviewStatus === "confirmed"
                        ? job.confirmationMode === "auto"
                          ? "is-confirmed is-auto-confirmed"
                          : "is-confirmed"
                        : isLowConfidence
                          ? "is-warn"
                          : ""
                    }`}
                  >
                    {batchJobStatusLabel(job)}
                  </span>
                </div>
                <div className="batch-review-row-sub">
                  <span>得分 {formatBatchScore(job)}</span>
                  <span className={isLowConfidence ? "is-low-confidence-text" : ""}>
                    置信度 {formatBatchConfidence(job)}
                  </span>
                </div>
              </button>
            );
          })
        )}
      </nav>
    </aside>
  );
}
