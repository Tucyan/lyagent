import { userErrorMessage } from "../../lib/api.js";
import { withCourseQuery } from "../../lib/course-context.js";
import {
  batchActions,
  batchExportHref,
  batchJobStatusLabel,
  batchJobStatusTone,
  batchProgress,
  batchReviewHref,
  batchStatusLabel,
  canConfirmFromBatchList,
  canRetryBatchJob,
  countBatchDetailJobsByFilter,
  filterBatchDetailJobs,
  formatBatchConfidence,
  formatBatchScore,
  type BatchDetailJobFilter,
} from "../../pages/grading-batch-page-model.js";
import type { BatchJob, BatchRecord } from "./batch-types.js";

export function BatchExecutionPanel({
  detail,
  activeCourseId,
  busy,
  bulkConfirming,
  busyJobIds,
  retryingJobId,
  jobFilter,
  onChangeJobFilter,
  jobSearch,
  onChangeJobSearch,
  selectedJobVersions,
  onChangeSelectedJobVersions,
  onUpdateJobSelection,
  answers,
  onChangeAnswer,
  onCommand,
  onJobCommand,
  onConfirmJob,
  onConfirmSelectedJobs,
}: {
  detail: BatchRecord & { concurrency: number; totalJobs: number };
  activeCourseId: string;
  busy: boolean;
  bulkConfirming: boolean;
  busyJobIds: string[];
  retryingJobId: string | undefined;
  jobFilter: BatchDetailJobFilter;
  onChangeJobFilter(filter: BatchDetailJobFilter): void;
  jobSearch: string;
  onChangeJobSearch(query: string): void;
  selectedJobVersions: Record<string, number>;
  onChangeSelectedJobVersions(next: Record<string, number>): void;
  onUpdateJobSelection(job: BatchJob, selected: boolean): void;
  answers: Record<string, string>;
  onChangeAnswer(jobId: string, value: string): void;
  onCommand(action: "start" | "pause" | "resume"): void;
  onJobCommand(job: BatchJob, action: "retry" | "answer"): void;
  onConfirmJob(job: BatchJob): void;
  onConfirmSelectedJobs(batchId: string, jobs: Array<{ jobId: string; expectedVersion: number }>): void;
}) {
  const progress = batchProgress(detail);
  const actions = batchActions(detail);
  const firstReviewJob =
    detail.jobs?.find(({ reviewStatus }) => reviewStatus === "needs_review") ??
    detail.jobs?.find(({ resultVersion }) => resultVersion !== undefined) ??
    detail.jobs?.[0];

  const allJobs = detail.jobs ?? [];
  const visibleJobs = filterBatchDetailJobs(allJobs, jobFilter, jobSearch);
  const filterCounts = countBatchDetailJobsByFilter(allJobs);
  const hasJobFilter = jobFilter !== "all" || Boolean(jobSearch.trim());
  const confirmableVisibleJobs = visibleJobs.filter(canConfirmFromBatchList);
  const selectedJobs = confirmableVisibleJobs
    .filter((job) => selectedJobVersions[job.id] === job.resultVersion)
    .map((job) => ({ jobId: job.id, expectedVersion: job.resultVersion }));
  const visibleVersions = Object.fromEntries(confirmableVisibleJobs.map((job) => [job.id, job.resultVersion]));
  const allConfirmableSelected =
    confirmableVisibleJobs.length > 0 && selectedJobs.length === confirmableVisibleJobs.length;
  const filterTabs: Array<[BatchDetailJobFilter, string]> = [
    ["all", `全部 (${filterCounts.all})`],
    ["needs_review", `待复核 (${filterCounts.needs_review})`],
    ["waiting_for_teacher", `待回答 (${filterCounts.waiting_for_teacher})`],
    ["failed", `失败 (${filterCounts.failed})`],
    ["confirmed", `已确认 (${filterCounts.confirmed})`],
  ];

  return (
    <section className="batch-detail">
      <header>
        <div>
          <p className="eyebrow">{batchStatusLabel(detail.status)}</p>
          <h2>{detail.title}</h2>
          <p>
            并发 {detail.concurrency}
            {detail.autoConfirmHighConfidence
              ? ` · 已开启高置信度自动确认（≥ ${Math.round((detail.autoConfirmOverallThreshold ?? 0.85) * 100)}%）`
              : ""}{" "}
            · {progress.settled}/{detail.totalJobs} 已结束本轮处理
          </p>
        </div>
        <strong>{progress.percent}%</strong>
      </header>
      <div className="batch-progress">
        <i style={{ width: `${progress.percent}%` }} />
      </div>
      <div className="batch-controls">
        {actions.canStart && (
          <button className="primary-button" disabled={busy} onClick={() => onCommand("start")}>
            启动批改
          </button>
        )}
        {actions.canPause && (
          <button disabled={busy} onClick={() => onCommand("pause")}>
            暂停领取
          </button>
        )}
        {actions.canResume && (
          <button className="primary-button" disabled={busy} onClick={() => onCommand("resume")}>
            恢复批改
          </button>
        )}
        {actions.canExport && (
          <a
            className="button-link"
            href={withCourseQuery(
              batchExportHref(detail.id, `${detail.assignmentId}:${detail.rubricVersion}`),
              activeCourseId,
            )}
          >
            导出成绩
          </a>
        )}
        {detail.status !== "draft" && (
          <a
            className="button-link primary-link"
            href={withCourseQuery(batchReviewHref(detail.id, firstReviewJob?.sessionId), activeCourseId)}
          >
            进入复核
          </a>
        )}
      </div>
      <div className="batch-counts">
        {Object.entries(detail.counts)
          .filter(([, count]) => count > 0)
          .map(([status, count]) => (
            <span key={status}>
              {status === "completed" ? "已确认" : batchStatusLabel(status)} <strong>{count}</strong>
            </span>
          ))}
      </div>
      {detail.status === "completed" && (
        <p className="batch-review-hint">本轮自动处理已结束；待复核成绩仍需进入复核工作台核对并正式确认。</p>
      )}
      <div className="batch-detail-filters" aria-label="筛选批次作业">
        <input
          type="search"
          aria-label="搜索批次作业"
          value={jobSearch}
          onChange={(event) => onChangeJobSearch(event.target.value)}
          placeholder="搜索学生姓名、学号或作业…"
        />
        <div className="batch-detail-filter-tabs" role="tablist">
          {filterTabs.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={jobFilter === key ? "active" : ""}
              onClick={() => onChangeJobFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="batch-detail-filter-count">
          显示 {visibleJobs.length}/{allJobs.length}
        </span>
        {hasJobFilter && (
          <button
            type="button"
            className="sidebar-clear-filter"
            onClick={() => {
              onChangeJobFilter("all");
              onChangeJobSearch("");
            }}
          >
            重置筛选
          </button>
        )}
      </div>
      {confirmableVisibleJobs.length > 0 && (
        <div className="batch-bulk-confirm-bar">
          <button
            type="button"
            onClick={() => onChangeSelectedJobVersions(allConfirmableSelected ? {} : visibleVersions)}
            disabled={busy || bulkConfirming}
          >
            {allConfirmableSelected ? "取消全选可确认项" : `全选可确认项 (${confirmableVisibleJobs.length})`}
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={busy || bulkConfirming || selectedJobs.length === 0}
            onClick={() => onConfirmSelectedJobs(detail.id, selectedJobs)}
          >
            {bulkConfirming ? "正在批量确认…" : `批量确认所选 (${selectedJobs.length})`}
          </button>
        </div>
      )}
      <div className="batch-job-table">
        <table>
          <thead>
            <tr>
              <th className="batch-select-col">
                <input
                  type="checkbox"
                  aria-label="全选当前可确认作业"
                  checked={allConfirmableSelected}
                  disabled={confirmableVisibleJobs.length === 0 || busy || bulkConfirming}
                  onChange={(event) => onChangeSelectedJobVersions(event.target.checked ? visibleVersions : {})}
                />
              </th>
              <th>学生</th>
              <th>作业</th>
              <th>状态</th>
              <th>分数</th>
              <th>置信度</th>
              <th>尝试</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {visibleJobs.length === 0 ? (
              <tr>
                <td colSpan={8} className="muted">
                  当前筛选条件下没有匹配的作业
                </td>
              </tr>
            ) : (
              visibleJobs.map((job) => {
                const jobBusy = busy || bulkConfirming || busyJobIds.includes(job.id);
                const canBulkSelect = canConfirmFromBatchList(job);
                const checked = canBulkSelect && selectedJobVersions[job.id] === job.resultVersion;
                return (
                  <tr key={job.id}>
                    <td className="batch-select-col">
                      <input
                        type="checkbox"
                        aria-label={`选择 ${job.studentName}`}
                        checked={checked}
                        disabled={!canBulkSelect || jobBusy}
                        onChange={(event) => onUpdateJobSelection(job, event.target.checked)}
                      />
                    </td>
                    <td>
                      {job.studentName}
                      <small>{job.studentNumber}</small>
                    </td>
                    <td>
                      <a href={withCourseQuery(batchReviewHref(detail.id, job.sessionId), activeCourseId)}>
                        {job.submissionTitle}
                      </a>
                    </td>
                    <td>
                      <span className={`batch-status ${batchJobStatusTone(job)}`}>{batchJobStatusLabel(job)}</span>
                      {job.lastErrorCode && <small>{userErrorMessage(job.lastErrorCode)}</small>}
                    </td>
                    <td>{formatBatchScore(job)}</td>
                    <td>{formatBatchConfidence(job)}</td>
                    <td>
                      {job.attemptCount}/{job.maxAttempts}
                    </td>
                    <td>
                      <div className="batch-row-actions">
                        {canRetryBatchJob(job) && (
                          <button disabled={jobBusy} onClick={() => onJobCommand(job, "retry")}>
                            {retryingJobId === job.id ? "重试中…" : "重试"}
                          </button>
                        )}
                        {canConfirmFromBatchList(job) && (
                          <button className="primary-button" disabled={jobBusy} onClick={() => onConfirmJob(job)}>
                            {busyJobIds.includes(job.id) ? "确认中…" : "确认"}
                          </button>
                        )}
                        {job.status === "waiting_for_teacher" && (
                          <div className="batch-answer">
                            <span>{job.question}</span>
                            <input
                              aria-label={`回答 ${job.studentName}`}
                              value={answers[job.id] ?? ""}
                              onChange={(event) => onChangeAnswer(job.id, event.target.value)}
                            />
                            <button
                              disabled={jobBusy || !(answers[job.id] ?? "").trim()}
                              onClick={() => onJobCommand(job, "answer")}
                            >
                              回答
                            </button>
                          </div>
                        )}
                        {!canRetryBatchJob(job) &&
                          !canConfirmFromBatchList(job) &&
                          job.status !== "waiting_for_teacher" &&
                          "—"}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
